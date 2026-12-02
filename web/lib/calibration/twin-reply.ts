/**
 * Asks the twin one question in the chat service, as a calibration visit's session. The conversation id gives each
 * question its own history, so the twin starts fresh on it; nothing sends "session-start", so there is no greeting.
 */

/** Below the claim's lifetime (answers.ts), so a claim is never taken over while its call can still reply. */
const REPLY_TIMEOUT_MS = 60_000;

/** The reply in the chat service's OpenAI-style stream. Throws on an error chunk, a cut-off stream or no text. */
export function replyFromStream(body: string): string {
  let reply = "";
  let done = false;
  for (const line of body.split("\n")) {
    const data = line.startsWith("data:") ? line.slice(5).trim() : null;
    if (!data) continue;
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    const chunk = JSON.parse(data) as { error?: unknown; choices?: { delta?: { content?: unknown } }[] };
    if (chunk.error) throw new Error("The twin's reply failed");
    const content = chunk.choices?.[0]?.delta?.content;
    if (typeof content === "string") reply += content;
  }
  if (!done) throw new Error("The twin's reply was cut off");
  if (!reply.trim()) throw new Error("The twin sent an empty reply");
  return reply.trim();
}

/** One line's text, or null (not text, or not parseable yet: replyFromStream judges the whole stream). */
function textOf(line: string): string | null {
  const data = line.startsWith("data:") ? line.slice(5).trim() : null;
  if (!data || data === "[DONE]") return null;
  try {
    const content = (JSON.parse(data) as { choices?: { delta?: { content?: unknown } }[] }).choices?.[0]?.delta?.content;
    return typeof content === "string" && content ? content : null;
  } catch {
    return null;
  }
}

/** Asks the twin; `onText` gets the reply's text as it arrives. The returned reply is the whole stream, checked. */
export async function askTwin(
  input: { orgId: string; sessionId: string; agentSlug: string; conversationId: string; question: string },
  onText?: (text: string) => void,
) {
  const secret = process.env.COPILOT_SERVICE_SECRET;
  if (!secret) throw new Error("COPILOT_SERVICE_SECRET is not configured");
  const response = await fetch(new URL("/v1/chat/completions", process.env.CHAT_URL ?? "http://localhost:2000"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`${input.orgId}:${secret}`).toString("base64")}`,
      "x-trainertwin-session-id": input.sessionId,
      "x-trainertwin-conversation-id": input.conversationId,
      "x-trainertwin-agent-slug": input.agentSlug,
      "x-trainertwin-mode": "chat",
    },
    body: JSON.stringify({ model: "trainertwin-brain", stream: true, messages: [{ role: "user", content: input.question }] }),
    signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The twin's reply failed (${response.status})`);
  // An older chat service ignores the id and would answer in the visit's shared history: keep nothing from it.
  if (response.headers.get("x-trainertwin-conversation-id") !== input.conversationId) {
    await response.body?.cancel();
    throw new Error("The chat service doesn't support calibration conversations yet");
  }
  if (!onText || !response.body) return replyFromStream(await response.text());
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let body = "";
  let partial = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    body += value;
    const lines = (partial + value).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      const text = textOf(line);
      if (text) onText(text);
    }
  }
  return replyFromStream(body);
}
