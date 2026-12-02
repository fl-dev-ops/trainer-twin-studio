import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { RELIABLE_RUNS, twinScore } from "@/lib/calibration/score";
import * as model from "@/lib/report-model";
import * as ending from "@/lib/session-end";
import { twinRouter } from "@/lib/twin/trpc";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";

/** Calibration by packs: resuming after a skill changed, and the coach's score (specs/practice.md rules 16b, 16d). */

const reply = "Ask what changed before offering a solution.";
const conversationHeader = "x-trainertwin-conversation-id";
const stream = (text: string, conversationId: string | null) => new Response(
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream", ...(conversationId === null ? {} : { [conversationHeader]: conversationId }) } },
);
let pack = 0;
/** Ten new questions per call: a pool question is asked once, so every pack needs its own. */
const questions = () => {
  pack += 1;
  return JSON.stringify({ questions: Array.from({ length: 10 }, (_, slot) => ({ slot, text: `Pack ${pack}: how do I follow up with client ${slot + 1}?` })) });
};
const legacy = {
  source: "scenario-ingest",
  skill: "# Ask what changed",
  scenario: { name: "Follow-up", description: "Help a client decide", steps: [{ id: "follow-up", name: "Uncertain client" }] },
};
const notFound = { cause: { code: "not_found", status: 404 } };

describe.skipIf(!localMinutesDb)("calibration packs (real PostgreSQL)", () => {
  let f: MinutesFixture;
  let spies: { mockRestore(): void }[];
  let requests: Request[];
  let respond: (request: Request) => Response | Promise<Response>;
  let env: Record<string, string | undefined>;

  beforeEach(async () => {
    f = minutesFixture();
    await f.create();
    await db.agent.update({ where: { id: f.twin.id }, data: { data: legacy } });
    env = { COPILOT_SERVICE_SECRET: process.env.COPILOT_SERVICE_SECRET };
    process.env.COPILOT_SERVICE_SECRET = "packs-test-secret";
    requests = [];
    respond = (request) => stream(reply, request.headers.get(conversationHeader));
    spies = [
      spyOn(model, "callReportModel").mockImplementation(async () => questions()),
      spyOn(ending, "startSessionEnd").mockResolvedValue(undefined),
      spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const request = new Request(url, init);
        const { pathname } = new URL(request.url);
        if (pathname === "/internal/sessions") return new Response(null, { status: 204 });
        if (pathname === "/v1/chat/completions") {
          requests.push(request);
          return respond(request);
        }
        throw new Error(`Unexpected outbound request to ${request.url}`);
      }),
    ];
  });

  afterEach(async () => {
    for (const spy of spies) spy.mockRestore();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db.interviewSession.deleteMany({ where: { orgId: f.org.id } });
    await f.clean();
  });

  const caller = (role: "admin" | "team" = "admin") => {
    const user = role === "admin" ? f.trainer : f.learner;
    return twinRouter.createCaller({ user: { ...user, role, orgId: f.org.id, orgSlug: f.org.slug } }).calibrations;
  };
  const teamMember = () => db.member.update({ where: { id: `${f.learner.id}-member` }, data: { role: "team" } });
  const twin = () => ({ slug: f.twin.slug });

  /** A whole pack: every card asked and marked, `off` of them "off". */
  async function finishPack(role: "admin" | "team" = "admin", off = 0) {
    const visit = await caller(role).cards.start(twin());
    let last: Awaited<ReturnType<ReturnType<typeof caller>["cards"]["mark"]>> | undefined;
    for (const [i, card] of visit.run.cards.entries()) {
      await caller(role).cards.ask({ sessionId: visit.sessionId, answerId: card.id });
      last = await caller(role).cards.mark(i < off ? { answerId: card.id, rating: "off", reasons: ["advice"] } : { answerId: card.id, rating: "like" });
    }
    return { visit, last: last! };
  }

  describe("resuming a pack after its skill changed", () => {
    test("cards still to ask get questions about the skill as it is now; answered cards stay", async () => {
      const visit = await caller().cards.start(twin());
      const [answered, ...rest] = visit.run.cards;
      await caller().cards.ask({ sessionId: visit.sessionId, answerId: answered.id });
      const calls = (model.callReportModel as unknown as { mock: { calls: unknown[] } }).mock.calls.length;

      // Unchanged skill: resuming asks the model for nothing and keeps every card.
      const same = await caller().cards.start(twin());
      expect(same.run.cards.map((card) => card.question)).toEqual(visit.run.cards.map((card) => card.question));
      expect((model.callReportModel as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(calls);

      await db.agent.update({ where: { id: f.twin.id }, data: { data: { ...legacy, skill: "# Ask what changed, then wait a day" } } });
      const resumed = await caller().cards.start(twin());
      expect(resumed.run.id).toBe(visit.run.id);
      const byId = new Map(resumed.run.cards.map((card) => [card.id, card]));
      expect(byId.get(answered.id)).toMatchObject({ question: answered.question, reply });
      for (const card of rest) {
        expect(byId.get(card.id)!.question).not.toBe(card.question);
        expect(byId.get(card.id)!.question).not.toStartWith(answered.question.split(":")[0] + ":");
      }
      const refreshed = await db.calibrationAnswer.findMany({ where: { id: { in: rest.map((card) => card.id) } }, select: { source: { select: { askedAt: true } } } });
      expect(refreshed.every((row) => row.source?.askedAt)).toBe(true);
    });
  });

  describe("the coach's score", () => {
    test(`shows after ${RELIABLE_RUNS} whole coach packs, never counting team tests or an open pack`, async () => {
      await teamMember();
      expect((await caller().list(twin())).score).toEqual({ runsDone: 0, target: RELIABLE_RUNS, reliable: false, answers: 0, liked: 0, accuracy: null });

      await finishPack("team", 10);
      const team = await caller("team").cards.start(twin());
      expect(team.score).toBeNull();

      for (let i = 0; i < RELIABLE_RUNS - 1; i++) {
        const { last } = await finishPack("admin", 2);
        expect(last).toEqual({ complete: true, score: expect.objectContaining({ runsDone: i + 1, reliable: false, accuracy: null }) });
      }
      // An open pack counts for nothing.
      const open = await caller().cards.start(twin());
      await caller().cards.ask({ sessionId: open.sessionId, answerId: open.run.cards[0].id });
      await caller().cards.mark({ answerId: open.run.cards[0].id, rating: "off", reasons: ["facts"] });
      expect(open.score).toMatchObject({ runsDone: RELIABLE_RUNS - 1, answers: 50, liked: 40 });

      for (const card of open.run.cards.slice(1)) {
        await caller().cards.ask({ sessionId: open.sessionId, answerId: card.id });
        await caller().cards.mark({ answerId: card.id, rating: "like" });
      }
      const score = { runsDone: RELIABLE_RUNS, target: RELIABLE_RUNS, reliable: true, answers: 60, liked: 49, accuracy: 82 };
      expect((await caller().list(twin())).score).toEqual(score);
      const full = await twinScore(f.org.id, f.twin.id, "cards");
      expect(full).toMatchObject(score);
      expect(full.interval!.low).toBeCloseTo(0.7009, 3);
      expect(full.interval!.high).toBeCloseTo(0.8945, 3);
    });

    test("a pack left short by a deleted visit doesn't count", async () => {
      const { visit } = await finishPack();
      expect((await twinScore(f.org.id, f.twin.id, "cards")).runsDone).toBe(1);
      await db.interviewSession.delete({ where: { id: visit.sessionId } });
      expect(await twinScore(f.org.id, f.twin.id, "cards")).toMatchObject({ runsDone: 0, answers: 0 });
    });

    test("is the twin's own: another twin's packs and voice runs are left out", async () => {
      await finishPack();
      await db.calibrationRun.create({ data: { orgId: f.org.id, agentId: f.twin.id, createdByUserId: f.trainer.id, createdByRole: "coach", method: "voice", status: "complete", completedAt: new Date() } });
      expect(await twinScore(f.org.id, f.twin.id, "cards")).toMatchObject({ runsDone: 1, answers: 10 });
      await expect(caller().list({ slug: "no-such-twin" })).rejects.toMatchObject(notFound);
    });
  });
});
