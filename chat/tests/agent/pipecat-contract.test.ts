import assert from "node:assert/strict";
import test from "node:test";
import channel from "../../agent/channels/openai-compat";
import { USER_INACTIVE_EVENT } from "../../agent/lib/session-mode";

/**
 * The voice agent's brain requests, exactly as Pipecat's OpenAI service sends them (agent/src/calls/call.py BrainLLM,
 * captured 2026-12-15 with pipecat-ai 1.18.0): the whole conversation on every turn, our headers, streaming with usage.
 * The bridge acts on the newest message only; the durable eve session holds the history.
 */
const handler = channel.routes!.find((route) => route.path === "/v1/chat/completions")!.handler as any;
process.env.COPILOT_SERVICE_SECRET = "test-secret";

const headers = {
  authorization: `Basic ${Buffer.from("org-test:test-secret").toString("base64")}`,
  "content-type": "application/json",
  "x-trainertwin-session-id": "s1",
  "x-trainertwin-org-id": "org-test",
  "x-trainertwin-agent-slug": "pitch",
  "x-trainertwin-mode": "voice",
  "x-trainertwin-runtime-token": "runtime-token",
};

type Message = { role: string; content: string };

/** One Pipecat turn through the bridge: what eve was sent, for which session, and the stream back. */
async function turn(messages: Message[]) {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  let runtimeCheck: Record<string, unknown> | undefined;
  globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit) => {
    runtimeCheck = JSON.parse(String(init?.body));
    return Response.json({ valid: true, anonymous: false });
  };
  console.info = console.warn = () => {};
  const sent: { message: string; attributes: Record<string, string> }[] = [];
  try {
    const response: Response = await handler(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "trainertwin-runtime", stream: true, messages, stream_options: { include_usage: true } }),
    }), {
      from: () => ({
        cancel: async () => {},
        send: async (message: string, { auth }: { auth: { attributes: Record<string, string> } }) => {
          sent.push({ message, attributes: auth.attributes });
          return { sessionId: "s1", deliveryId: "d1", stream: async function* () {
            yield { type: "turn.started", data: { turnId: "t1" } };
            yield { type: "delivery.settled", data: { deliveryId: "d1", outcome: "completed" } };
          } };
        },
      }),
    });
    return { response, body: await response.text(), sent, runtimeCheck };
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    console.warn = originalWarn;
  }
}

test("Pipecat's opening request starts the session's opening, checked against the runtime session", async () => {
  const { response, body, sent, runtimeCheck } = await turn([{ role: "developer", content: "session-start" }]);
  assert.equal(response.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message, "[OPENING] Generate the session opening.");
  assert.equal(sent[0].attributes.sessionId, "s1");
  assert.equal(runtimeCheck?.action, "authorizeRuntimeSession");
  assert.ok(body.includes("data: [DONE]"));
});

test("a later turn carries the whole conversation; only the learner's newest words are sent", async () => {
  const { sent } = await turn([
    { role: "developer", content: "session-start" },
    { role: "assistant", content: "Hello." },
    { role: "user", content: "I run a sales team." },
  ]);
  assert.deepEqual(sent.map((item) => item.message), ["I run a sales team."]);
});

test("the silence signal, and the screen observer's notes since the last turn, arrive as Pipecat sends them", async () => {
  const silent = await turn([
    { role: "developer", content: "session-start" },
    { role: "assistant", content: "Hello." },
    { role: "developer", content: "__TRAINERTWIN_USER_INACTIVE__" },
  ]);
  assert.deepEqual(silent.sent.map((item) => item.message), [USER_INACTIVE_EVENT]);

  const observed = await turn([
    { role: "user", content: "Earlier words." },
    { role: "assistant", content: "Go on." },
    { role: "developer", content: "[SCREEN OBSERVER NOTE] Line 4 loops forever." },
    { role: "user", content: "Is my loop right?" },
  ]);
  assert.equal(observed.sent[0].message, "[SCREEN OBSERVER CONTEXT]\n[SCREEN OBSERVER NOTE] Line 4 loops forever.\n[CANDIDATE]\nIs my loop right?");
});
