import { beforeEach, expect, mock, test } from "bun:test";

// The public API (/api/v1) serves role plays only: twins are not listed and their sessions are not visible (a twin
// answers exactly like an unknown scenario or session). A role-play call can be started (POST, undocumented); no DELETE.

type Where = Record<string, unknown>;
const seen: Record<string, Where[]> = {};
const record = (name: string, where: Where) => ((seen[name] ??= []).push(where), where);

const isRoleplay = (where: Where) => where.kind === "ROLEPLAY" || (where.agent as Where | undefined)?.kind === "ROLEPLAY";
mock.module("@/lib/auth", () => ({
  auth: { api: { verifyApiKey: async () => ({ valid: true, key: { id: "k1", referenceId: "org1", metadata: { createdByUserId: "t1" } } }) } },
}));
mock.module("@/lib/db", () => ({
  withLock: async () => { throw new Error("Unexpected locked write in read-only fixture"); },
  isUniqueViolation: (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "P2002",
  db: {
    member: { findMany: async () => [{ id: "trainer-member", role: "team", disabledAt: null, createdAt: new Date(0), user: { id: "t1", name: "Trainer", email: "trainer@acme.com", image: null } }] },
    organization: { findUnique: async () => ({ id: "org1", slug: "acme", name: "Acme" }) },
    agent: {
      findMany: async ({ where }: { where: Where }) => (record("agent.findMany", where), []),
      count: async ({ where }: { where: Where }) => (record("agent.count", where), 0),
      // acme-twin is a TWIN, acme-rp a ROLEPLAY
      findFirst: async ({ where }: { where: Where }) => {
        record("agent.findFirst", where);
        if (where.slug === "acme-twin") return where.kind === "TWIN" ? { id: "a-twin" } : null;
        if (where.slug === "acme-rp" && where.kind !== "TWIN") return { id: "a-rp", slug: "acme-rp", deployments: [] };
        return null;
      },
    },
    user: { findFirst: async () => ({ id: "u1", name: "Avery", email: "avery@example.com" }) },
    interviewSession: {
      findMany: async ({ where }: { where: Where }) => (record("session.findMany", where), []),
      count: async ({ where }: { where: Where }) => (record("session.count", where), 0),
      findFirst: async ({ where }: { where: Where }) => (record("session.findFirst", where), where.id === "s-twin" && !isRoleplay(where) ? { id: "s-twin" } : null),
    },
  },
}));
const starts: Record<string, unknown>[] = [];
mock.module("@/lib/run-session-start", () => ({
  runSessionStart: async (input: Record<string, unknown>) => (starts.push(input), {
    ok: true, session: { id: "s-new", agentSlug: "acme-rp", status: "active", secondsLeft: 1800, agentToken: "secret" },
    participantToken: "call-token", room: "s-new", voiceUrl: "https://agent.test/calls/s-new/offer", iceServers: [],
  }),
}));
mock.module("@/lib/persona-media", () => ({ sessionPersonaView: async () => null }));
const { GET: listScenarios } = await import("@/app/api/v1/scenarios/route");
const { GET: getScenario } = await import("@/app/api/v1/scenarios/[slug]/route");
const sessionsRoute: Record<string, unknown> = await import("@/app/api/v1/sessions/route");
const sessionRoute: Record<string, unknown> = await import("@/app/api/v1/sessions/[id]/route");
const listSessions = sessionsRoute.GET as (request: Request) => Promise<Response>;
const getSession = sessionRoute.GET as (request: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;

const call = (url: string, method = "GET", body?: unknown) =>
  new Request(`https://dash.example.com/api/v1${url}`, {
    method,
    headers: { "x-api-key": "key", "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });

beforeEach(() => {
  for (const key of Object.keys(seen)) delete seen[key];
  starts.length = 0;
});

test("GET /scenarios lists and counts role plays only", async () => {
  expect((await listScenarios(call("/scenarios"))).status).toBe(200);
  expect(seen["agent.findMany"]).toEqual([{ orgId: "org1", kind: "ROLEPLAY", archivedAt: null }]);
  expect(seen["agent.count"]).toEqual([{ orgId: "org1", kind: "ROLEPLAY", archivedAt: null }]);
});

test("GET /scenarios/:slug answers 404 for a twin, like an unknown scenario", async () => {
  const twin = await getScenario(call("/scenarios/acme-twin"), { params: Promise.resolve({ slug: "acme-twin" }) });
  expect(twin.status).toBe(404);
  expect(await twin.json()).toEqual({ code: "not_found", error: "Not found." });
  expect(seen["agent.findFirst"]).toEqual([{ orgId: "org1", slug: "acme-twin", kind: "ROLEPLAY", archivedAt: null }]);
});

test("GET /sessions only returns role-play sessions", async () => {
  expect((await listSessions(call("/sessions"))).status).toBe(200);
  expect(seen["session.findMany"]?.[0]).toMatchObject({ orgId: "org1", agent: { kind: "ROLEPLAY" } });
  expect(seen["session.count"]?.[0]).toMatchObject({ agent: { kind: "ROLEPLAY" } });
});

test("GET /sessions/:id answers 404 for a twin session", async () => {
  const params = { params: Promise.resolve({ id: "s-twin" }) };
  expect((await getSession(call("/sessions/s-twin"), params)).status).toBe(404);
  expect(seen["session.findFirst"]?.[0]).toMatchObject({ agent: { kind: "ROLEPLAY" } });
});

test("POST /sessions answers 404 for a twin and starts nothing", async () => {
  const startSession = sessionsRoute.POST as (request: Request) => Promise<Response>;
  expect((await startSession(call("/sessions", "POST", { scenario: "acme-twin" }))).status).toBe(404);
  expect(starts).toEqual([]);
});

test("POST /sessions starts a role play as the key's trainer and never returns the agent's token", async () => {
  const startSession = sessionsRoute.POST as (request: Request) => Promise<Response>;
  const response = await startSession(call("/sessions", "POST", { scenario: "acme-rp", name: "Visitor" }));
  expect(response.status).toBe(201);
  expect(starts).toEqual([expect.objectContaining({ orgId: "org1", userId: "t1", agentSlug: "acme-rp", userName: "Visitor", mode: "voice" })]);
  const body = await response.json();
  expect(body).toMatchObject({ roomName: "s-new", voiceUrl: "https://agent.test/calls/s-new/offer", participantToken: "call-token", participantName: "Visitor", session: { id: "s-new" } });
  expect(JSON.stringify(body)).not.toContain("secret");
});

test("no session delete (DELETE) endpoint", () => {
  // Next.js answers 405 Method Not Allowed for a method a route does not export.
  expect(Object.keys(sessionsRoute).filter((key) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(key))).toEqual(["GET", "POST"]);
  expect(Object.keys(sessionRoute).filter((key) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(key))).toEqual(["GET"]);
});
