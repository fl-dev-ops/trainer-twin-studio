import { timingSafeEqual } from "node:crypto";
import { defineChannel, POST } from "eve/channels";
import type { Delivery } from "eve/sessions";
import { createLegacyStream, type LegacyEvent } from "../lib/legacy-stream";
import { fetchUpload, UPLOAD_POLICY, withAttachments } from "../lib/uploads";
import { SPEAKING_MODEL, SPEAKING_ROUTE } from "../lib/models";
import { studioPrincipal } from "../lib/auth";
import { summarizeToolInput, summarizeToolOutput, withoutImageBytes } from "../lib/tool-trace";
import { thinkingBudgetSchema } from "../lib/thinking-budget";
import { CALIBRATION_FEEDBACK_EVENT, USER_INACTIVE_EVENT } from "../lib/session-mode";
import { sessionModeFor } from "../lib/session-mode-lookup";
import { authorizeRuntimeSession, studioFetch } from "../lib/studio";

/** Lookups shown in "Why this answer" (the web describes and resolves them; UI tools are left out). */
const EVIDENCE_TOOLS = new Set(["scenario_examples", "search_knowledge", "read_knowledge_document", "read_document", "eve__skill"]);
/** What "Heard" says for replies that don't answer a learner's words (the rest show the words themselves). */
const EVIDENCE_HEARD: Record<string, string> = {
  opening: "",
  calibration_feedback: "Feels off (you marked the last reply)",
  inactivity_nudge: "Silence: the twin checked in",
  tool_result: "A result from the call screen",
};

/**
 * OpenAI-compatible chat completions bridge. This endpoint allows LiveKit
 * (or any standard OpenAI client) to use the Eve agent as the conversational brain.
 *
 * - LiveKit acts purely as transport: STT/TTS + room RPC tool execution.
 * - Eve owns persona fidelity, scenario grounding, move decisions, and retrieval.
 * - Streams standard SSE `chat.completion.chunk` events (content deltas, tool_calls, usage).
 * - On HTTP abort (learner barge-in), triggers cooperative session cancellation.
 */

/**
 * SPIKE, approach A (one voice agent): the call's current agent has changed. From this message on, the call's turns go
 * to its linked debrief session, which is a conversation of its own in eve.
 * shortcut: kept in memory; the real one is saved on the call in web, so a restart or a second instance knows it too.
 */
const HANDOVER_SIGNAL = "__TRAINERTWIN_HANDOVER__";
const onStage = new Map<string, string>();

function routeToStage(request: Request, body: ChatCompletionBody | null): Request {
  const id = request.headers.get("x-trainertwin-session-id")?.trim();
  if (!id) return request;
  const last = [...(body?.messages ?? [])].reverse().find((m) => m.role === "user");
  if (last && contentToText(last.content).trim() === HANDOVER_SIGNAL) onStage.set(id, `${id}-debrief`);
  const stage = onStage.get(id);
  if (!stage) return request;
  const headers = new Headers(request.headers);
  headers.set("x-trainertwin-session-id", stage);
  headers.delete("x-trainertwin-agent-slug");
  return new Request(request.url, { headers, signal: request.signal });
}

const USER_INACTIVE_SIGNAL = "__TRAINERTWIN_USER_INACTIVE__";
/** Calibration: the trainer pressed "Feels off" on the twin's reply (the page sends it as their message). */
const isFeelsOff = (text: string) => /^feels? off$/.test(text.toLowerCase().replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim());

/** Pure side-effect tools that do not require conversational follow-up speech. */
const PURE_SIDE_EFFECT_TOOLS = new Set([
  "surface",
  "finish_session",
  "end_call",
  "clear_canvas",
  "highlight_code",
  "highlight_whiteboard",
  "highlight_canvas_element",
]);

/** Spoken when the role-play client hangs up (end_call) without a goodbye, so the call never cuts off mid-sentence. */
const END_CALL_FALLBACK_GOODBYE: Record<string, string> = {
  agreed: "Okay, speak then. Bye for now.",
  declined: "Sorry, I have to go. Bye.",
  guard_ran_out: "Sorry, I have to go. Bye.",
  // An authored practice that reached its ending: no verdict either way (the skill's own close follows when given).
  completed: "Thank you, that's all for today.",
};

/** A spoken close. "buyer" does not match. Used when the model says goodbye and forgets end_call. */
function saidGoodbye(text: string): boolean {
  const spoken = text.trim().toLowerCase();
  return /\b(?:bye|goodbye)\b[.!?]?\s*$/.test(spoken) || /\bi(?:'ve| have) got to go\b/.test(spoken);
}

type ChatMessage = {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content?: unknown;
  tool_call_id?: string;
  name?: string;
};

type ToolDeclaration = {
  type?: string;
  name?: string;
  function?: { name?: string };
};

type ChatCompletionBody = {
  messages?: ChatMessage[];
  stream?: boolean;
  model?: string;
  tools?: ToolDeclaration[];
};

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
      .join("");
  }
  return "";
}

function isPureSideEffectToolResult(message: ChatMessage | undefined): boolean {
  if (!message || message.role !== "tool") return false;
  if (message.name && PURE_SIDE_EFFECT_TOOLS.has(message.name)) return true;
  const text = contentToText(message.content);
  // Match {"status": "ok"...}, {'status': 'ok'...}, {"status":"completed"}, etc.
  if (/['"]status['"]\s*:\s*['"](ok|completed)['"]/i.test(text) || /['"]ok['"]\s*:\s*true/i.test(text)) {
    return true;
  }
  return false;
}

/**
 * Maps incoming chat-completions messages to ONE Eve turn input: only the
 * latest relevant message matters because the Eve session maintains the
 * durable history.
 */
function mapLatestMessage(messages: ChatMessage[]): string | null {
  // LiveKit's generate_reply(instructions="session-start") arrives as a SYSTEM
  // instructions message in chat ctx (not a user turn), so "session-start" is
  // matched on content regardless of role. The last relevant message wins.
  let latestIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (
      candidate.role === "user" ||
      candidate.role === "tool" ||
      contentToText(candidate.content).trim() === "session-start" ||
      contentToText(candidate.content).trim() === USER_INACTIVE_SIGNAL
    ) {
      latestIndex = index;
      break;
    }
  }
  const latest = messages[latestIndex];
  if (!latest) return null;
  if (latest.role === "tool") {
    return `[TOOL RESULT] ${latest.tool_call_id ?? ""} ${latest.name ?? ""}\n${contentToText(latest.content)}`;
  }
  const text = contentToText(latest.content).trim();
  if (!text) return null;
  // LiveKit transport control messages become explicit internal events for Eve.
  if (text === "session-start" || text === HANDOVER_SIGNAL) return "[OPENING] Generate the session opening.";
  if (text === USER_INACTIVE_SIGNAL) return USER_INACTIVE_EVENT;

  let previousTurnIndex = -1;
  for (let index = latestIndex - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user" || messages[index].role === "tool") {
      previousTurnIndex = index;
      break;
    }
  }
  const observerNotes = messages
    .slice(previousTurnIndex + 1, latestIndex)
    .filter((message) => message.role === "developer")
    .map((message) => contentToText(message.content).trim())
    .filter((note) => note.startsWith("[SCREEN OBSERVER NOTE]"));
  if (!observerNotes.length) return text;
  return `[SCREEN OBSERVER CONTEXT]\n${observerNotes.join("\n")}\n[CANDIDATE]\n${text}`;
}

function serviceAuthorized(request: Request) {
  const expected = process.env.COPILOT_SERVICE_SECRET;
  const actual = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!expected || !actual) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export default defineChannel({
  // Files attached mid-call ([ATTACHED <id>] in the learner's message) reach the model as files (lib/uploads.ts).
  fetchFile: fetchUpload,
  uploadPolicy: UPLOAD_POLICY,
  routes: [
    POST("/internal/sessions", async (request, { resolveSession }) => {
      if (!serviceAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const orgId = request.headers.get("x-trainertwin-org-id")?.trim();
      const body = await request.json().catch(() => null) as { sessionId?: unknown; mode?: unknown } | null;
      const sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
      if (!orgId || !sessionId || !["chat", "voice"].includes(String(body?.mode))) {
        return Response.json({ error: "orgId, sessionId, and mode are required" }, { status: 400 });
      }
      return Response.json({ ready: true, sessionId, existing: Boolean(await resolveSession(sessionId)) });
    }),
    POST("/v1/chat/completions", async (incoming, { from, waitUntil }) => {
      const body = (await incoming.json().catch(() => null)) as ChatCompletionBody | null;
      const request = routeToStage(incoming, body);
      // Only callers holding the service secret (the voice agent, the studio: Basic orgId:secret). The org comes from
      // that, never from a header anyone could send (it ran the model for any org without a secret).
      const principal = studioPrincipal(request);
      if (!principal) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const orgId = principal.principalId;
      const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();

      const thinkingBudgetHeader = request.headers.get("x-thinking-budget")?.trim();
      if (thinkingBudgetHeader !== undefined && !thinkingBudgetSchema.safeParse(thinkingBudgetHeader).success) {
        return Response.json({ error: "x-thinking-budget must be -1 or a non-negative safe integer" }, { status: 400 });
      }

      const runtimeSessionId = request.headers.get("x-trainertwin-session-id")?.trim();
      const runtimeToken = request.headers.get("x-trainertwin-runtime-token")?.trim();
      let anonymous = false;
      if (runtimeToken && !runtimeSessionId) return Response.json({ error: "Runtime session required" }, { status: 403 });
      if (runtimeSessionId) {
        try {
          anonymous = await authorizeRuntimeSession(orgId, runtimeSessionId, runtimeToken, request.signal);
        } catch {
          return Response.json({ error: "Runtime session unauthorized" }, { status: 403 });
        }
      }
      if (anonymous && request.headers.get("x-trainertwin-mode")?.trim() === "chat") {
        return Response.json({ error: "Public sessions are voice only" }, { status: 403 });
      }
      if (anonymous && body?.messages?.some((m) =>
        (m.role === "developer" && contentToText(m.content).includes("[SCREEN OBSERVER")) ||
        (Array.isArray(m.content) && m.content.some((part) => !part || typeof part !== "object" || !("type" in part) || part.type !== "text"))
      )) return Response.json({ error: "Public sessions accept voice input only" }, { status: 403 });
      // A calibration card asks in a conversation of its own, so the twin starts fresh on it; what the twin knows still
      // comes from the visit's session. Only the studio's own text calibrations may (web/lib/calibration/twin-reply.ts).
      const conversation = request.headers.get("x-trainertwin-conversation-id")?.trim();
      if (conversation !== undefined) {
        const allowed = runtimeSessionId && !anonymous && /^[A-Za-z0-9_-]{1,80}$/.test(conversation)
          && request.headers.get("x-trainertwin-mode")?.trim() === "chat"
          && (await sessionModeFor({ orgId, sessionId: runtimeSessionId, agentSlug: request.headers.get("x-trainertwin-agent-slug")?.trim() || undefined })) === "twin-calibration";
        if (!allowed) return Response.json({ error: "A conversation id is only for a text calibration" }, { status: 403 });
      }
      const latestRaw = [...(body?.messages ?? [])].reverse().find(
        (m) => m.role === "user" || m.role === "tool" || contentToText(m.content).trim() === "session-start"
      );

      // "trainertwin-brain" / "trainertwin-runtime" are magic model names meaning
      // "use the Eve agent's own default model" — anything else is a model override.
      const MAGIC_MODELS = new Set(["trainertwin-brain", "trainertwin-runtime"]);
      const requestedModel =
        request.headers.get("x-trainertwin-model")?.trim() ||
        (body?.model && !MAGIC_MODELS.has(body.model) ? body.model : undefined);

      // If this is a tool execution result for a pure side-effect tool (e.g. surface open_pdf,
      // highlight_whiteboard), complete immediately without invoking the model to speak more.
      if (isPureSideEffectToolResult(latestRaw)) {
        const completionId = `chatcmpl-${crypto.randomUUID()}`;
        const created = Math.floor(Date.now() / 1000);
        const model = requestedModel ?? body?.model ?? "trainertwin-runtime";
        const encoder = new TextEncoder();
        const chunk = {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        };
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`));
            controller.close();
          },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "close",
          },
        });
      }

      let message = mapLatestMessage(body?.messages ?? []);
      // Twin calibration: "Feels off" becomes its runtime event (lib/session-mode.ts).
      const sessionRef = {
        orgId,
        sessionId: request.headers.get("x-trainertwin-session-id")?.trim() || undefined,
        agentSlug: request.headers.get("x-trainertwin-agent-slug")?.trim() || undefined,
      };
      if (!anonymous && message && sessionRef.sessionId && isFeelsOff(message) && (await sessionModeFor(sessionRef)) === "twin-calibration") {
        message = CALIBRATION_FEEDBACK_EVENT;
      }
      // One line per transport request (before any early return) so dropped/rejected turns are visible.
      console.info("[openai-compat] request " + JSON.stringify({
        sessionId: request.headers.get("x-trainertwin-session-id")?.trim() ?? null,
        at_ms: Date.now(),
        roles: (body?.messages ?? []).map((m) => m.role),
        accepted: Boolean(message),
      }));
      if (!message) return Response.json({ error: "No user or tool message to process" }, { status: 400 });

      // Determine advertised tools from client request
      const advertisedTools = new Set<string>();
      if (Array.isArray(body?.tools)) {
        for (const t of body.tools) {
          const name = t.function?.name ?? t.name;
          if (name) advertisedTools.add(name);
        }
      }

      // Address = durable conversation cursor
      const sessionIdHeader = request.headers.get("x-trainertwin-session-id")?.trim();
      const address = conversation !== undefined
        ? `calibration:${orgId}:${sessionIdHeader}:${conversation}`
        : sessionIdHeader || (bearer ? `token:${bearer}` : `sess:${crypto.randomUUID()}`);
      const sessionId = sessionIdHeader || (bearer ? bearer : address);

      const modeHeader = request.headers.get("x-trainertwin-mode")?.trim();
      const mode = modeHeader === "chat" ? "chat" : "voice";

      const attributes: Record<string, string> = {
        orgId,
        sessionId,
        mode,
        clientTools: [...advertisedTools].sort().join(","),
        ...(requestedModel ? { model: requestedModel } : {}),
        ...(anonymous ? { anonymous: "1", runtimeToken: runtimeToken! } : {}),
      };
      // What this turn delivers: turn.started instruction resolvers see history without it (agent/instructions/twin-lines.ts).
      attributes.turnText = message.slice(0, 1000);
      // Turn evidence is kept only for real sessions (the session header); the same gate as recordTurnEvidence below.
      if (sessionIdHeader) attributes.recordEvidence = "1";
      const agentSlug = request.headers.get("x-trainertwin-agent-slug")?.trim();
      const personaSlug = request.headers.get("x-trainertwin-persona-slug")?.trim();
      if (agentSlug) attributes.agentSlug = agentSlug;
      if (personaSlug) attributes.personaSlug = personaSlug;

      const asymmetricHeader = request.headers.get("x-asymmetric-thinking")?.trim();
      if (thinkingBudgetHeader !== undefined) attributes.thinkingBudget = thinkingBudgetHeader;
      if (asymmetricHeader) attributes.asymmetricThinking = asymmetricHeader;

      const auth = {
        attributes,
        authenticator: principal?.authenticator ?? "openai-compat",
        principalId: orgId,
        principalType: "organization",
      };

      const inputKind = message.startsWith("[OPENING]")
        ? "opening"
        : message.startsWith("[TOOL RESULT]")
          ? "tool_result"
          : message.startsWith("[USER INACTIVE]")
            ? "inactivity_nudge"
            : message.startsWith("[CALIBRATION FEEDBACK]")
              ? "calibration_feedback"
              : "learner";
      const t_start = Date.now();
      const source = from(address);
      // eve 0.91: a delivery streams from its own admission, so there is no session lookup or tail index to read first.
      const t_resolved = Date.now();
      const t_tail = t_resolved;
      let delivery: Delivery;
      try {
        delivery = await source.send(inputKind === "learner" && !anonymous ? withAttachments(message) : message, { auth, turnPolicy: "steer" });
      } catch (sendErr) {
        console.error("[EVE SEND ERROR]", sendErr);
        return Response.json({ error: String(sendErr) }, { status: 400 });
      }
      const t_sent = Date.now();

      // Hook up client abort to cooperative turn cancellation (barge-in support)
      request.signal.addEventListener("abort", () => {
        void source.cancel().catch(() => {});
      });

      const completionId = `chatcmpl-${crypto.randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      const model = requestedModel ?? body?.model ?? "trainertwin-brain";

      const readAbort = new AbortController();
      const facts = delivery.stream({ signal: readAbort.signal })[Symbol.asyncIterator]();
      const legacy = createLegacyStream(delivery.deliveryId);
      const t_stream = Date.now();

      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const encoder = new TextEncoder();
      const writeChunk = (payload: unknown) => writer.write(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));

      void (async () => {
        let sawActivity = false;
        /** Leading blank lines (Qwen opens replies with "\n\n") are dropped so bubbles don't start with empty space. */
        let textStarted = false;
        /** end_call came before any words: speak a fallback goodbye at the end of the step only if none follows. */
        let pendingGoodbye: string | null = null;
        /** A successful end_call, and the step it happened in. A later step is not the tool reply. */
        let hungUp = false;
        let hangupStep = 0;
        let sawTurnStarted = false;
        let ttftMs: number | null = null;
        let tFirstEvent = 0;
        let tPass1Decision: number | null = null;
        let tFirstTextDelta: number | null = null;
        let stepCount = 0;
        let currentStepStart: number | null = null;
        // decision_ms = LLM-only time until it requested tools; tools_ms = remainder of the step
        // (Eve runs the requested tools inside the same step before step.completed).
        const llmSteps: Array<{
          stepIndex: number;
          runId?: string;
          start_ms: number;
          end_ms?: number;
          duration_ms?: number;
          ttft_ms?: number;
          decision_ms?: number;
          tools_ms?: number;
          tools?: string[];
          input_tokens?: number;
          output_tokens?: number;
          cached_input_tokens?: number;
          spoke?: boolean;
        }> = [];
        const totals = { inputTokens: 0, outputTokens: 0 };
        const markSpoken = () => {
          if (ttftMs === null) {
            ttftMs = Date.now() - t_start;
            tFirstTextDelta = Date.now();
          }
          const currentStep = currentStepStart !== null ? llmSteps[llmSteps.length - 1] : undefined;
          if (currentStep && currentStep.ttft_ms === undefined) currentStep.ttft_ms = Date.now() - currentStepStart!;
          if (currentStep) currentStep.spoke = true;
        };
        const writeText = (content: string) => writeChunk({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { content }, finish_reason: null }],
        });
        let usage: { inputTokens?: number; outputTokens?: number } | null = null;
        const allToolsCalled: { name: string; callId: string; input: unknown }[] = [];
        const toolExecutionTimes: Record<string, { start: number; end?: number; duration_ms?: number }> = {};
        const executedToolTimings: {
          name: string;
          callId: string;
          duration_ms: number;
          step?: number;
          input?: Record<string, unknown>;
          output?: Record<string, unknown>;
        }[] = [];
        const retrievalTraces: { callId: string; input: unknown; output: unknown }[] = [];
        // "Why this answer" (twin sessions): the reply and each lookup's input and output, posted after the turn.
        let replyText = "";
        const evidenceCalls: { tool: string; input: unknown; output: unknown }[] = [];
        let settled = false;
        const writeTurnFailure = () => writeChunk({ error: { code: "chat_turn_failed", message: "The reply could not be completed. Please try again." } });

        try {
          let streamDone = false;
          turnLoop: while (true) {
            // The v27 facts of this delivery, read as the v26 events this loop was written for (lib/legacy-stream.ts).
            let batch: LegacyEvent[];
            if (streamDone) break;
            const next = await facts.next();
            if (next.done) {
              streamDone = true;
              batch = legacy.flush();
              if (!batch.length) break;
            } else {
              batch = legacy.push(next.value);
            }
            for (const ev of batch) {
            if (!tFirstEvent) tFirstEvent = Date.now() - t_start;

            if (ev.type === "turn.started") {
              sawTurnStarted = true;
            }

            if (ev.type === "step.started") {
              stepCount += 1;
              currentStepStart = Date.now();
              llmSteps.push({
                stepIndex: stepCount,
                runId: ev.runId,
                start_ms: currentStepStart - t_start,
              });
            }

            // Text deltas
            if (ev.type === "message.appended" && typeof ev.data.messageDelta === "string") {
              if (hungUp && stepCount > hangupStep) continue;
              sawActivity = true;
              let content: string = ev.data.messageDelta;
              if (!textStarted) {
                content = content.trimStart();
                if (!content) continue;
                textStarted = true;
              }
              markSpoken();
              replyText += content;
              await writeText(content);
              continue;
            }

            if (ev.type === "actions.requested" && Array.isArray(ev.data.actions)) {
              if (tPass1Decision === null) {
                tPass1Decision = Date.now();
              }
              const requestingStep = currentStepStart !== null ? llmSteps[llmSteps.length - 1] : undefined;
              if (requestingStep && requestingStep.decision_ms === undefined) {
                requestingStep.decision_ms = Date.now() - currentStepStart!;
              }
              for (const action of ev.data.actions) {
                if (requestingStep && action.kind === "tool-call") (requestingStep.tools ??= []).push(action.toolName);
                if (action.kind === "tool-call") {
                  allToolsCalled.push({ name: action.toolName, callId: action.callId, input: action.input });
                  toolExecutionTimes[action.callId] = { start: Date.now() };
                }
              }
              continue;
            }

            if (ev.type === "action.result") {
              const result = ev.data.result;
              if (result?.kind === "tool-result") {
                if (result.toolName === "end_call" && !result.isError) {
                  const close = result.output as { status?: string; outcome?: string } | undefined;
                  if (close?.status === "ended") {
                    hungUp = true;
                    hangupStep = stepCount;
                    if (!textStarted) pendingGoodbye = close.outcome ?? "";
                  }
                }
                const callId = result.callId ?? "";
                const timing = toolExecutionTimes[callId];
                if (timing) {
                  timing.end = Date.now();
                  timing.duration_ms = timing.end - timing.start;
                  const toolName = result.toolName ?? "unknown";
                  const requested = allToolsCalled.find((call) => call.callId === callId);
                  executedToolTimings.push({
                    name: toolName,
                    callId,
                    duration_ms: timing.duration_ms,
                    step: llmSteps.length,
                    input: summarizeToolInput(toolName, requested?.input),
                    output: summarizeToolOutput(toolName, result.output, result.isError),
                  });
                }
                if (result.toolName && EVIDENCE_TOOLS.has(result.toolName) && !result.isError && evidenceCalls.length < 12) {
                  evidenceCalls.push({ tool: result.toolName, input: allToolsCalled.find((call) => call.callId === callId)?.input ?? {}, output: withoutImageBytes(result.output) });
                }
                if (result.toolName === "search_knowledge" && !result.isError) {
                  retrievalTraces.push({
                    callId: result.callId ?? "",
                    input: allToolsCalled.find((call) => call.callId === result.callId)?.input ?? {},
                    output: result.output,
                  });
                }
              }
              // A skill load reports load-skill-result, not tool-result; kept small (the skill body itself is not evidence).
              if (result?.kind === "load-skill-result" && !result.isError && evidenceCalls.length < 12) {
                evidenceCalls.push({ tool: "eve__skill", input: { name: result.name }, output: { loaded: true } });
              }
              continue;
            }

            if (ev.type === "step.completed") {
              if (currentStepStart !== null) {
                const currentStep = llmSteps[llmSteps.length - 1];
                if (currentStep) {
                  currentStep.end_ms = Date.now() - t_start;
                  currentStep.duration_ms = Date.now() - currentStepStart;
                  if (currentStep.decision_ms !== undefined) {
                    currentStep.tools_ms = currentStep.duration_ms - currentStep.decision_ms;
                  }
                }
                currentStepStart = null;
              }
              continue;
            }

            // eve 0.91 reports a step's usage as its own fact, keyed by the model run.
            if (ev.type === "usage") {
              const step = llmSteps.find((s) => s.runId !== undefined && s.runId === ev.runId) ?? llmSteps[llmSteps.length - 1];
              if (step) {
                step.input_tokens = (step.input_tokens ?? 0) + (ev.usage.inputTokens ?? 0);
                step.output_tokens = (step.output_tokens ?? 0) + (ev.usage.outputTokens ?? 0);
                step.cached_input_tokens = (step.cached_input_tokens ?? 0) + (ev.usage.cacheReadTokens ?? 0);
              }
              usage = ev.usage;
              totals.inputTokens += ev.usage.inputTokens ?? 0;
              totals.outputTokens += ev.usage.outputTokens ?? 0;
              continue;
            }

            const terminal = ev.type === "terminal";
            if (terminal && (ev.status.endsWith(".failed") || ev.status === "delivery.refused")) {
              await writeTurnFailure();
              settled = true;
              break turnLoop;
            }
            // The model hung up and never spoke in this turn (its goodbye may come in a later step): goodbye now.
            if (terminal && pendingGoodbye !== null && !textStarted) {
              console.warn("[openai-compat] end_call without goodbye; speaking fallback", { sessionId, mode, outcome: pendingGoodbye });
              sawActivity = true;
              textStarted = true;
              markSpoken();
              const fallback = END_CALL_FALLBACK_GOODBYE[pendingGoodbye] ?? END_CALL_FALLBACK_GOODBYE.declined;
              replyText += fallback;
              await writeText(fallback);
            }
            if (terminal && !hungUp && sessionIdHeader && saidGoodbye(replyText)) {
              hungUp = true;
              await studioFetch(orgId, { action: "finishSession", sessionId: sessionIdHeader, speak: true }, undefined, anonymous ? { sessionId: sessionIdHeader, token: runtimeToken!, anonymous: true } : undefined).catch((error) => console.error("[openai-compat] goodbye without end_call", error));
            }

            if (terminal && (sawActivity || sawTurnStarted) && (textStarted || allToolsCalled.length > 0 || ev.status === "turn.cancelled")) {
              settled = true;
              const wallMs = Date.now() - t_start;
              const lastToolEndMs = executedToolTimings.length > 0
                ? Math.max(...executedToolTimings.map((t) => toolExecutionTimes[t.callId]?.end ?? t_start))
                : null;
              const pass2AnswerTtftMs = (lastToolEndMs !== null && tFirstTextDelta !== null)
                ? Math.max(0, tFirstTextDelta - lastToolEndMs)
                : null;

              const call1Duration = llmSteps[0]?.duration_ms ?? (tPass1Decision ? tPass1Decision - t_start : null);
              const call2Ttft = llmSteps[1]?.ttft_ms ?? pass2AnswerTtftMs;

              const brainTrace = {
                sessionId,
                mode,
                model,
                // The model Eve actually ran (locked in agent.ts), not the request label.
                llm_model: SPEAKING_MODEL,
                llm_route: SPEAKING_ROUTE,
                started_at_ms: t_start,
                status: ev.status,
                input_kind: inputKind,
                eve_overhead_ms: {
                  resolve_session: t_resolved - t_start,
                  get_tail: t_tail - t_resolved,
                  session_send: t_sent - t_tail,
                  stream_attach: t_stream - t_sent,
                  first_event: tFirstEvent,
                },
                total_turn_ms: wallMs,
                first_token_ttft_ms: ttftMs,
                call1_tool_decision_ms: call1Duration,
                tools_executed: executedToolTimings,
                call2_answer_ttft_ms: call2Ttft,
                llm_steps: llmSteps,
                prompt_tokens: totals.inputTokens,
                completion_tokens: totals.outputTokens,
              };

              console.info("[brain-trace] " + JSON.stringify(brainTrace));

              // After the reply: the web keeps it for twin sessions only. Never delays or fails the turn.
              if (sessionIdHeader && replyText.trim()) {
                waitUntil(
                  studioFetch(orgId, {
                    action: "recordTurnEvidence",
                    sessionId: sessionIdHeader,
                    heard: (EVIDENCE_HEARD[inputKind] ?? message).slice(0, 4000),
                    reply: replyText.trim().slice(0, 8000),
                    inputKind,
                    calls: evidenceCalls,
                   }, undefined, anonymous ? { sessionId: sessionIdHeader, token: runtimeToken!, anonymous: true } : undefined).catch((error) => console.error("[openai-compat] turn evidence failed", error)),
                );
              }

              console.info("[openai-compat] turn timing", {
                sessionId,
                mode,
                resolve_session_ms: t_resolved - t_start,
                get_tail_ms: t_tail - t_resolved,
                session_send_ms: t_sent - t_tail,
                stream_attach_ms: t_stream - t_sent,
                first_event_ms: tFirstEvent,
                first_token_ms: ttftMs,
                total_turn_ms: wallMs,
              });
              await writeChunk({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                tools_called: allToolsCalled,
                retrieval_traces: retrievalTraces,
                ttft_ms: ttftMs ?? wallMs,
                wall_ms: wallMs,
                brain_trace: brainTrace,
                timing_breakdown: {
                  resolve_session_ms: t_resolved - t_start,
                  get_tail_ms: t_tail - t_resolved,
                  session_send_ms: t_sent - t_tail,
                  stream_attach_ms: t_stream - t_sent,
                  first_event_ms: tFirstEvent,
                  first_token_ms: ttftMs,
                  total_turn_ms: wallMs,
                },
                ...(usage
                  ? {
                      usage: {
                        prompt_tokens: usage.inputTokens ?? 0,
                        completion_tokens: usage.outputTokens ?? 0,
                        total_tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
                      },
                    }
                  : {}),
              });
              break turnLoop;
            }
            }
          }
        } catch (error) {
          if (!request.signal.aborted) console.error("[openai-compat] stream interrupted", { sessionId, type: error instanceof Error ? error.name : "unknown" });
        } finally {
          if (!settled && !request.signal.aborted) await writeTurnFailure().catch(() => {});
          await writer.write(encoder.encode("data: [DONE]\n\n")).catch(() => {});
          await writer.close().catch(() => {});
          readAbort.abort();
          await facts.return?.().catch(() => {});
        }
      })();

      return new Response(readable, {
        headers: {
          // Says the conversation id was honoured: web keeps no card answer without it (an older chat ignores the header).
          ...(conversation !== undefined ? { "x-trainertwin-conversation-id": conversation } : {}),
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "close",
        },
      });
    }),
  ],
});
