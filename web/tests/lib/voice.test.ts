import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { AppError } from "@/lib/errors";
import { endVoiceCall, getVoiceConfig, startVoiceCall, voiceTokenHash } from "@/lib/voice";

const env = { VOICE_AGENT_URL: "http://agent.test:8080/", VOICE_AGENT_PUBLIC_URL: "", VOICE_ICE_SERVERS: "", COPILOT_SERVICE_SECRET: "service-secret" };
let saved: Record<string, string | undefined>;
let fetchMock: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
const input = { sessionId: "session-1", userId: "user-1", orgId: "org-1", runtimeToken: "agent-only-token" };

function sent(call = 0) {
  const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
}

beforeEach(() => {
  saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "session-1", token: "call-token" }, { status: 201 }));
});
afterEach(() => {
  fetchMock.mockRestore();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("the config needs the agent's address and the service secret", () => {
  expect(() => getVoiceConfig({})).toThrow(/VOICE_AGENT_URL, COPILOT_SERVICE_SECRET/);
  expect(() => getVoiceConfig({ ...env, VOICE_AGENT_URL: "ws://agent" })).toThrow(/http/);
  expect(() => getVoiceConfig({ ...env, VOICE_ICE_SERVERS: "[1]" })).toThrow(/VOICE_ICE_SERVERS/);
  const config = getVoiceConfig({ ...env, VOICE_AGENT_PUBLIC_URL: "https://calls.example.com/" });
  expect(config).toMatchObject({ url: "http://agent.test:8080", publicUrl: "https://calls.example.com" });
  expect(config.iceServers[0].urls).toContain("stun:");
});

test.each(["TWIN", "ROLEPLAY"])("the agent gets the deadline, the %s kind and the runtime token; the browser gets none of it", async (agentKind) => {
  const call = await startVoiceCall({ ...input, endsAt: 1234567890, agentKind, personaName: "Adam Miller", holdOpening: true });
  const { url, headers, body } = sent();
  expect(url).toBe("http://agent.test:8080/calls");
  expect(headers.Authorization).toBe("Bearer service-secret");
  expect(body).toMatchObject({
    sessionId: "session-1", orgId: "org-1", runtimeToken: "agent-only-token", userId: "user-1",
    participant_identity: "user-user-1", ends_at: 1234567890, agent_kind: agentKind, persona_name: "Adam Miller", hold_opening: true,
  });
  expect(call).toMatchObject({ token: "call-token", room: "session-1", offerUrl: "http://agent.test:8080/calls/session-1/offer", voiceHost: "http://agent.test:8080" });
  expect(call.voiceTokenHash).toBe(voiceTokenHash("call-token"));
  expect(JSON.stringify(call)).not.toContain("agent-only-token");
});

test("a studio call has no deadline; a public call has no user for traces", async () => {
  await startVoiceCall({ ...input, agentKind: "TWIN" });
  expect(sent().body).not.toHaveProperty("ends_at");
  await startVoiceCall({ ...input, userId: "visitor-session-1", anonymous: true });
  expect(sent(1).body).toMatchObject({ anonymous: true, userId: "", participant_identity: "user-visitor-session-1" });
});

test("a full agent server is a refusal the person sees; other failures are errors", async () => {
  fetchMock.mockImplementation(async () => new Response("full", { status: 503 }));
  const busy = await startVoiceCall(input).catch((error) => error);
  expect(busy).toBeInstanceOf(AppError);
  expect(busy.status).toBe(503);
  fetchMock.mockImplementation(async () => new Response("no", { status: 401 }));
  await expect(startVoiceCall(input)).rejects.toThrow(/HTTP 401/);
});

test("ending goes to the server that has the call; a call it no longer has counts as ended", async () => {
  fetchMock.mockImplementation(async () => Response.json({ ended: false }));
  await endVoiceCall({ sessionId: "session-1", voiceHost: "http://other.test:8080" }, { strict: true });
  expect(sent().url).toBe("http://other.test:8080/calls/session-1/end");
  fetchMock.mockImplementation(async () => new Response("gone", { status: 404 }));
  await endVoiceCall({ sessionId: "session-1" }, { strict: true });
  expect(sent(1).url).toBe("http://agent.test:8080/calls/session-1/end");
  fetchMock.mockImplementation(async () => new Response("down", { status: 502 }));
  await expect(endVoiceCall({ sessionId: "session-1" }, { strict: true })).rejects.toThrow(/502/);
  await endVoiceCall({ sessionId: "session-1" }); // not strict: ignored
});
