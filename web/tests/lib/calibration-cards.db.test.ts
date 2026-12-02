import { answerOnce } from "@/lib/calibration/answers";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { nextQuestions, skillHash } from "@/lib/calibration/questions";
import { activateSession, finalizeInterviewSession } from "@/lib/interview-sessions";
import * as model from "@/lib/report-model";
import * as ending from "@/lib/session-end";
import { twinRouter } from "@/lib/twin/trpc";
import { endTwinSession } from "@/workflows/end-twin-session";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";

const reply = "Ask what changed before offering a solution.";
const notFound = { code: "NOT_FOUND", message: "Not found.", cause: { code: "not_found", status: 404 } };
const conflict = (code: string, message: string) => ({ code: "CONFLICT", message, cause: { code, status: 409 } });
const ended = conflict("calibration_ended", "This calibration call has ended.");
const complete = conflict("calibration_complete", "This calibration is complete; its marks can't change.");

const conversationHeader = "x-trainertwin-conversation-id";
const stream = (text: string, conversationId: string | null) => new Response(
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream", ...(conversationId === null ? {} : { [conversationHeader]: conversationId }) } },
);
const twinReply = (request: Request) => stream(reply, request.headers.get(conversationHeader));
const questions = (count: number, client = "client") => JSON.stringify({
  questions: Array.from({ length: count }, (_, slot) => ({ slot, text: `How should I follow up with ${client} ${slot + 1}?` })),
});
const legacy = (name: string, topic: string) => ({
  source: "scenario-ingest",
  skill: "# Ask what changed",
  scenario: { name, description: "Help a client decide", steps: [{ id: "follow-up", name: topic }] },
});

describe.skipIf(!localMinutesDb)("cards calibration (real PostgreSQL)", () => {
  let f: MinutesFixture;
  let other: MinutesFixture | undefined;
  let gateway: ReturnType<typeof spyOn<typeof model, "callReportModel">>;
  let dispatch: ReturnType<typeof spyOn<typeof ending, "startSessionEnd">>;
  let secret: string | undefined;
  let fetchSpy: { mockRestore(): void };
  let requests: Request[];
  let initializations: Request[];
  let respond: (request: Request) => Response | Promise<Response>;

  beforeEach(async () => {
    f = minutesFixture();
    other = undefined;
    await f.create();
    await db.agent.update({ where: { id: f.twin.id }, data: { data: legacy("Follow-up", "Uncertain client") } });

    secret = process.env.COPILOT_SERVICE_SECRET;
    process.env.COPILOT_SERVICE_SECRET = "cards-test-secret";
    gateway = spyOn(model, "callReportModel").mockResolvedValue(questions(10));
    dispatch = spyOn(ending, "startSessionEnd").mockResolvedValue(undefined);
    requests = [];
    initializations = [];
    respond = twinReply;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const request = new Request(url, init);
      switch (new URL(request.url).pathname) {
        case "/internal/sessions":
          initializations.push(request);
          return new Response(null, { status: 204 });
        case "/v1/chat/completions":
          requests.push(request);
          return respond(request);
        default:
          throw new Error(`Unexpected outbound request to ${request.url}`);
      }
    });
  });

  afterEach(async () => {
    fetchSpy?.mockRestore();
    gateway?.mockRestore();
    dispatch?.mockRestore();
    if (secret === undefined) delete process.env.COPILOT_SERVICE_SECRET;
    else process.env.COPILOT_SERVICE_SECRET = secret;
    if (other) await other.clean();
    await db.interviewSession.deleteMany({ where: { orgId: f.org.id } });
    await db.agentSkill.deleteMany({ where: { orgId: f.org.id } });
    await db.skill.updateMany({ where: { orgId: f.org.id }, data: { currentVersionId: null } });
    await db.skillVersion.deleteMany({ where: { skill: { orgId: f.org.id } } });
    await db.skill.deleteMany({ where: { orgId: f.org.id } });
    await f.clean();
  });

  const caller = (fixture = f, role: "admin" | "team" | "user" = "admin") => {
    const user = role === "admin" ? fixture.trainer : fixture.learner;
    return twinRouter.createCaller({ user: { ...user, role, orgId: fixture.org.id, orgSlug: fixture.org.slug } }).calibrations;
  };
  const teamMember = () => db.member.update({ where: { id: `${f.learner.id}-member` }, data: { role: "team" } });
  const twin = () => ({ slug: f.twin.slug });
  const start = () => caller().cards.start(twin());
  type Visit = Awaited<ReturnType<typeof start>>;
  const ask = (visit: Visit, index: number) => caller().cards.ask({ sessionId: visit.sessionId, answerId: visit.run.cards[index].id });
  const mark = (visit: Visit, index: number) => caller().cards.mark({ answerId: visit.run.cards[index].id, rating: "like" });
  const session = (id: string) => db.interviewSession.findUniqueOrThrow({ where: { id } });
  const runWhere = () => ({ orgId: f.org.id, agentId: f.twin.id });
  const answer = (id: string) => db.calibrationAnswer.findUniqueOrThrow({ where: { id }, include: { verdicts: true } });
  const conversationIds = () => requests.map((request) => request.headers.get(conversationHeader));

  async function addTwin(suffix: string) {
    const agent = await db.agent.findUniqueOrThrow({ where: { id: f.twin.id } });
    const slug = `${agent.slug}-${suffix}`;
    return db.agent.create({ data: {
      orgId: f.org.id, personaId: agent.personaId, slug, kind: "TWIN", name: "Another twin",
      data: legacy("Another skill", "Wrong topic"),
    } });
  }

  async function publish(skillId: string, version: number, name: string, topic: string, skillText = `# ${name}`) {
    return db.$transaction(async (tx) => {
      const published = await tx.skillVersion.create({ data: {
        skillId, version, format: "twin", status: "ready", indexStatus: "ready",
        contentHash: `${skillId}-v${version}`, skillText, artifacts: `${skillId}-v${version}`, itemCount: 0, files: {},
        manifest: { name, situations: [{ id: "opening", name: topic }] },
      } });
      await tx.skill.update({ where: { id: skillId }, data: { currentVersionId: published.id, nextVersion: version + 1 } });
      return published;
    });
  }

  async function attach(name: string, topic: string, position: number, active: boolean) {
    const owner = await addTwin(`skill-${position}`);
    const skill = await db.skill.create({ data: { orgId: f.org.id, ownerSlug: owner.slug, name } });
    const version = await publish(skill.id, 1, name, topic);
    await db.agentSkill.create({ data: { orgId: f.org.id, agentId: f.twin.id, skillId: skill.id, position, active } });
    return { skill, version };
  }

  test("works for every org: no flag in its metadata", async () => {
    await db.organization.update({ where: { id: f.org.id }, data: { metadata: "{}" } });
    const visit = await start();
    await ask(visit, 0);
    await mark(visit, 0);
    expect(await caller().cards.get({ id: visit.run.id })).toMatchObject({ answers: [expect.objectContaining({ rating: "like" })] });
    expect((await caller().list(twin())).cards).toHaveLength(1);
  });

  test("refuses studio_only for a learner using cards", async () => {
    const learner = caller(f, "user");
    await expect(learner.cards.start(twin())).rejects.toMatchObject({
      code: "FORBIDDEN", message: "Only the organization's admin and team can do this.",
      cause: { code: "studio_only", status: 403 },
    });
    await expect(learner.list(twin())).rejects.toMatchObject({ cause: { code: "studio_only" } });
    await expect(learner.cards.get({ id: "hidden" })).rejects.toMatchObject({ cause: { code: "studio_only" } });
    expect(gateway).not.toHaveBeenCalled();
  });

  test("refuses not_found for another org, and keeps asking and marking owner-only within the org", async () => {
    other = minutesFixture();
    await other.create();
    await teamMember();
    const visit = await start();
    const input = { sessionId: visit.sessionId, answerId: visit.run.cards[0].id };
    await expect(caller(other).cards.start(twin())).rejects.toMatchObject(notFound);
    await expect(caller(other).list(twin())).rejects.toMatchObject(notFound);
    await expect(caller(other).cards.get({ id: visit.run.id })).rejects.toMatchObject(notFound);
    await expect(caller(other).cards.ask(input)).rejects.toMatchObject(notFound);
    await expect(caller(f, "team").cards.ask(input)).rejects.toMatchObject(notFound);
    await ask(visit, 0);
    for (const reviewer of [caller(other), caller(f, "team")]) {
      await expect(reviewer.cards.mark({ answerId: input.answerId, rating: "like" })).rejects.toMatchObject(notFound);
    }
    expect((await answer(input.answerId)).verdicts).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  test("refuses not_found for an archived twin across cards start, ask, mark, list and review", async () => {
    const visit = await start();
    await ask(visit, 0);
    await mark(visit, 0);
    await db.agent.update({ where: { id: f.twin.id }, data: { archivedAt: new Date() } });
    await expect(start()).rejects.toMatchObject(notFound);
    await expect(ask(visit, 1)).rejects.toMatchObject(notFound);
    await expect(mark(visit, 0)).rejects.toMatchObject(notFound);
    await expect(caller().list(twin())).rejects.toMatchObject(notFound);
    await expect(caller().cards.get({ id: visit.run.id })).rejects.toMatchObject(notFound);
  });

  test("refuses calibration_no_questions without ending a live call or starting a visit", async () => {
    const live = await f.session({ agentId: f.twin.id, agentSlug: f.twin.slug, userId: f.trainer.id, mode: "voice", status: "active", endedAt: null, allowedSeconds: null });
    gateway.mockResolvedValue(questions(9));
    await expect(start()).rejects.toMatchObject(conflict("calibration_no_questions",
      "We couldn't prepare 10 questions from this twin's skills. Try again, or check its skills."));
    expect(await session(live.id)).toEqual(live);
    expect(await db.interviewSession.count({ where: { orgId: f.org.id } })).toBe(1);
    expect(await db.calibrationRun.count({ where: runWhere() })).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(initializations).toHaveLength(0);
  });

  test("two tabs starting concurrently get one open run and leave one live visit", async () => {
    const bothGenerating = Promise.withResolvers<void>();
    gateway.mockImplementation(async () => {
      if (gateway.mock.calls.length === 2) bothGenerating.resolve();
      await bothGenerating.promise;
      return questions(10);
    });
    const results = await Promise.allSettled([start(), start()]);
    const runs = await db.calibrationRun.findMany({ where: { ...runWhere(), status: "open", method: "cards" }, include: { answers: true } });
    expect(runs).toHaveLength(1);
    expect(runs[0].answers).toHaveLength(10);
    const live = await db.interviewSession.findMany({ where: { orgId: f.org.id, status: { in: ["activating", "active"] } } });
    expect(live).toHaveLength(1);
    expect(live[0].status).toBe("active");
    for (const result of results) {
      if (result.status === "fulfilled") expect(result.value.run.id).toBe(runs[0].id);
      else expect(result.reason).toMatchObject({ cause: { code: "call_replaced", status: 409 } });
    }
    expect(results).toContainEqual({ status: "fulfilled", value: expect.objectContaining({ sessionId: live[0].id }) });
  });

  test("concurrent starts by different people with identical model output save distinct questions", async () => {
    await teamMember();
    const bothGenerating = Promise.withResolvers<void>();
    gateway.mockImplementation(async () => {
      if (gateway.mock.calls.length === 2) bothGenerating.resolve();
      await bothGenerating.promise;
      return questions(10);
    });

    const results = await Promise.allSettled([start(), caller(f, "team").cards.start(twin())]);
    expect(gateway).toHaveBeenCalledTimes(2);
    const pool = await db.calibrationQuestion.findMany({ where: runWhere(), select: { text: true } });
    expect(pool).toHaveLength(10);
    expect(new Set(pool.map(({ text }) => text)).size).toBe(10);

    const runs = await db.calibrationRun.findMany({ where: runWhere(), include: { answers: true } });
    expect(runs).toHaveLength(1);
    expect(runs[0].answers).toHaveLength(10);
    expect(new Set(runs[0].answers.map(({ question }) => question))).toEqual(new Set(pool.map(({ text }) => text)));
    expect(results).toContainEqual({ status: "fulfilled", value: expect.objectContaining({
      run: expect.objectContaining({ id: runs[0].id }),
    }) });
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toMatchObject({ cause: { code: "calibration_no_questions", status: 409 } });
  });

  test("refuses calibration_busy during a concurrent ask and replays the saved reply on the live visit", async () => {
    const visit = await start();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    respond = () => { entered.resolve(); return release.promise; };
    const first = ask(visit, 0);
    try {
      await Promise.race([entered.promise, first]);
      await expect(ask(visit, 0)).rejects.toMatchObject(conflict("calibration_busy",
        "Your twin is already answering this question. Try again in a moment."));
      expect(requests).toHaveLength(1);
    } finally {
      release.resolve(stream(reply, requests[0]?.headers.get(conversationHeader) ?? null));
      await Promise.allSettled([first]);
    }
    expect(await first).toMatchObject({ reply });
    expect(await ask(visit, 0)).toMatchObject({ reply });
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.get("x-trainertwin-mode")).toBe("chat");
    expect(requests[0].headers.get("x-trainertwin-session-id")).toBe(visit.sessionId);
    expect(await requests[0].json()).toMatchObject({ stream: true, messages: [{ role: "user", content: visit.run.cards[0].question }] });
    expect(await answer(visit.run.cards[0].id)).toMatchObject({ reply, sessionId: visit.sessionId, answeredAt: expect.any(Date) });
  });

  test("refuses calibration_twin_failed for a cut-off reply and retries in a different conversation", async () => {
    const visit = await start();
    const answerId = visit.run.cards[0].id;
    respond = (request) => new Response('data: {"choices":[{"delta":{"content":"Unfinished reply"}}]}\n\n', {
      headers: { [conversationHeader]: request.headers.get(conversationHeader)! },
    });
    await expect(ask(visit, 0)).rejects.toMatchObject({
      message: "Your twin couldn't answer. Try again.", cause: { code: "calibration_twin_failed", status: 502 },
    });
    expect(await answer(answerId)).toMatchObject({ reply: null, answeredAt: null, config: null, sessionId: null, claimedAt: null });
    respond = twinReply;
    expect(await ask(visit, 0)).toMatchObject({ reply });
    await ask(visit, 1);
    expect(conversationIds()).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
    expect(new Set(conversationIds()).size).toBe(3);
  });

  test.each([
    ["missing", null],
    ["different", "other-conversation"],
  ] as const)("refuses a complete reply with a %s conversation id and allows a retry", async (_case, conversationId) => {
    const visit = await start();
    const answerId = visit.run.cards[0].id;
    respond = () => stream("This reply must never be saved.", conversationId);

    await expect(ask(visit, 0)).rejects.toMatchObject({
      message: "Your twin couldn't answer. Try again.", cause: { code: "calibration_twin_failed", status: 502 },
    });
    expect(await answer(answerId)).toMatchObject({
      reply: null, answeredAt: null, config: null, fingerprint: null, sessionId: null, claimedAt: null, claimToken: null,
    });

    respond = twinReply;
    expect(await ask(visit, 0)).toMatchObject({ reply });
    expect(conversationIds()).toEqual([expect.any(String), expect.any(String)]);
    expect(new Set(conversationIds()).size).toBe(2);
    expect(await answer(answerId)).toMatchObject({
      reply, sessionId: visit.sessionId, answeredAt: expect.any(Date), claimedAt: null, claimToken: null,
    });
  });

  test("refuses calibration_twin_failed with HTTP 502 through the tRPC transport", async () => {
    const visit = await start();
    respond = () => new Response("unavailable", { status: 503 });
    const response = await fetchRequestHandler({
      endpoint: "/trpc",
      router: twinRouter,
      createContext: () => ({ user: { ...f.trainer, orgId: f.org.id, orgSlug: f.org.slug, role: "admin" } }),
      req: new Request("http://test/trpc/calibrations.cards.ask", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { sessionId: visit.sessionId, answerId: visit.run.cards[0].id } }),
      }),
    });
    expect(await response.json()).toMatchObject({ error: { json: {
      message: "Your twin couldn't answer. Try again.", data: { refusal: "calibration_twin_failed" },
    } } });
    expect(response.status).toBe(502);
  });

  test("a stale claim can be taken over and its late worker cannot overwrite the winning answer", async () => {
    const visit = await start();
    const answerId = visit.run.cards[0].id;
    const entered = Promise.withResolvers<void>();
    const slow = Promise.withResolvers<Response>();
    respond = () => { entered.resolve(); return slow.promise; };
    const first = ask(visit, 0);
    try {
      await Promise.race([entered.promise, first]);
      await db.calibrationAnswer.update({ where: { id: answerId }, data: { claimedAt: new Date(Date.now() - 91_000) } });
      respond = (request) => stream("The takeover answer.", request.headers.get(conversationHeader));
      expect(await ask(visit, 0)).toMatchObject({ reply: "The takeover answer." });
      const winner = await answer(answerId);
      slow.resolve(stream("The expired worker's answer.", requests[0].headers.get(conversationHeader)));
      expect(await first).toMatchObject({ reply: winner.reply });
      expect(await answer(answerId)).toEqual(winner);
      expect(winner.reply).toBe("The takeover answer.");
      expect(new Set(conversationIds()).size).toBe(2);
    } finally {
      slow.resolve(stream("Late reply.", requests[0]?.headers.get(conversationHeader) ?? null));
      await Promise.allSettled([first]);
    }
  });

  test("refuses calibration_ended for an ended visit and for the visit replaced on resume", async () => {
    const first = await start();
    await finalizeInterviewSession({ sessionId: first.sessionId, requestedStatus: "completed" });
    await expect(ask(first, 0)).rejects.toMatchObject(ended);
    const second = await start();
    const third = await start();
    expect(third.run.id).toBe(first.run.id);
    expect(third.sessionId).not.toBe(second.sessionId);
    expect((await session(second.sessionId)).status).toBe("abandoned");
    expect(dispatch).toHaveBeenCalledWith(second.sessionId);
    await expect(ask(second, 0)).rejects.toMatchObject(ended);
    expect(requests).toHaveLength(0);
    expect(await ask(third, 0)).toMatchObject({ reply });
  });

  test("refuses calibration_ended for an already answered card on an ended visit", async () => {
    const visit = await start();
    await ask(visit, 0);
    await finalizeInterviewSession({ sessionId: visit.sessionId, requestedStatus: "completed" });
    await expect(ask(visit, 0)).rejects.toMatchObject(ended);
    expect(requests).toHaveLength(1);
  });

  test("refuses not_found when using another run's live visit for a card", async () => {
    const visit = await start();
    const another = await addTwin("another");
    const unrelated = await caller().cards.start({ slug: another.slug });
    expect(unrelated.run.id).not.toBe(visit.run.id);
    const askWithOtherVisit = (index: number) => caller().cards.ask({ sessionId: unrelated.sessionId, answerId: visit.run.cards[index].id });
    await expect(askWithOtherVisit(0)).rejects.toMatchObject(notFound);
    expect(requests).toHaveLength(0);
  });

  test("refuses not_found when using another run's live visit for a saved answer", async () => {
    const visit = await start();
    await ask(visit, 0);
    const another = await addTwin("another");
    const unrelated = await caller().cards.start({ slug: another.slug });
    await expect(caller().cards.ask({ sessionId: unrelated.sessionId, answerId: visit.run.cards[0].id })).rejects.toMatchObject(notFound);
    expect(requests).toHaveLength(1);
  });

  test("resuming the run pins each answer to its actual visit's skill and persona versions", async () => {
    await db.agent.update({ where: { id: f.twin.id }, data: { data: { source: "twin" } } });
    const { skill, version: v1 } = await attach("Follow-up", "Uncertain client", 1, true);
    const first = await start();
    await ask(first, 0);
    await mark(first, 0);
    const firstAnswer = await answer(first.run.cards[0].id);
    const v2 = await publish(skill.id, 2, "Follow-up", "Uncertain client");
    await db.persona.update({ where: { orgId_slug: { orgId: f.org.id, slug: f.org.slug } }, data: { version: 2 } });
    const second = await start();
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(second.run.id).toBe(first.run.id);
    expect(second.run.cards.map(({ id, question }) => ({ id, question }))).toEqual(first.run.cards.map(({ id, question }) => ({ id, question })));
    expect(second.run.cards[0]).toMatchObject({ reply, verdict: { rating: "like" } });
    await ask(second, 1);
    const secondAnswer = await answer(second.run.cards[1].id);
    expect(await answer(firstAnswer.id)).toEqual(firstAnswer);
    expect(firstAnswer).toMatchObject({ sessionId: first.sessionId, config: {
      agentId: f.twin.id, agentVersion: 1, persona: { slug: f.org.slug, version: 1 },
      skills: [{ slug: skill.ownerSlug, version: 1, versionId: v1.id }],
    }, fingerprint: expect.any(String) });
    expect(secondAnswer).toMatchObject({ sessionId: second.sessionId, config: {
      agentId: f.twin.id, agentVersion: 1, persona: { slug: f.org.slug, version: 2 },
      skills: [{ slug: skill.ownerSlug, version: 2, versionId: v2.id }],
    }, fingerprint: expect.any(String) });
    expect(secondAnswer.fingerprint).not.toBe(firstAnswer.fingerprint);
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  test("refuses calibration_unanswered before a card's answer exists", async () => {
    const visit = await start();
    await expect(mark(visit, 0)).rejects.toMatchObject(conflict("calibration_unanswered", "Ask your twin this question before marking it."));
    expect((await answer(visit.run.cards[0].id)).verdicts).toEqual([]);
  });

  test("refuses invalid_input for an off mark without a reason", async () => {
    const visit = await start();
    await ask(visit, 0);
    const answerId = visit.run.cards[0].id;
    await expect(caller().cards.mark({ answerId, rating: "off", correction: "Ask a question first." })).rejects.toMatchObject({
      code: "BAD_REQUEST", cause: { code: "invalid_input", status: 400 },
    });
    expect((await answer(answerId)).verdicts).toEqual([]);
  });

  test("the coach can re-mark while open; the last mark completes the full ten-card loop", async () => {
    expect((await caller().list(twin())).resume).toBeNull();
    const visit = await start();
    const opened = await caller().list(twin());
    expect({ resume: opened.resume, cards: opened.cards }).toEqual({
      resume: { marked: 0, total: 10 },
      cards: [expect.objectContaining({ id: visit.run.id, open: true, marked: 0, resumable: true, test: false })],
    });
    expect(visit.run).toMatchObject({ complete: false, test: false });
    expect(visit.run.cards).toHaveLength(10);
    expect(visit.run.cards.every((card) => card.reply === null && card.verdict === null)).toBe(true);
    const answerId = visit.run.cards[0].id;
    await ask(visit, 0);
    expect(await mark(visit, 0)).toMatchObject({ complete: false });
    expect(await caller().cards.mark({ answerId, rating: "off", reasons: ["advice"] })).toMatchObject({ complete: false });
    expect((await answer(answerId)).verdicts).toEqual([expect.objectContaining({
      rating: "off", reasons: ["advice"], correction: null, judgeRole: "coach", judgeUserId: f.trainer.id,
    })]);
    expect(await mark(visit, 0)).toMatchObject({ complete: false });
    expect((await answer(answerId)).verdicts).toEqual([expect.objectContaining({ rating: "like", reasons: [], correction: null })]);
    const halfway = await caller().list(twin());
    expect({ resume: halfway.resume, resumable: halfway.cards[0].resumable }).toEqual({ resume: { marked: 1, total: 10 }, resumable: true });
    for (let i = 1; i < 10; i++) {
      expect(await ask(visit, i)).toMatchObject({ reply });
      expect(await mark(visit, i)).toMatchObject({ complete: i === 9 });
    }
    const saved = await db.calibrationRun.findUniqueOrThrow({ where: { id: visit.run.id } });
    expect(saved).toMatchObject({ method: "cards", status: "complete", createdByRole: "coach", completedAt: expect.any(Date) });
    const last = await answer(visit.run.cards[9].id);
    expect(await mark(visit, 9)).toMatchObject({ complete: true });
    expect(await answer(last.id)).toEqual(last);
    expect(await db.calibrationRun.findUniqueOrThrow({ where: { id: visit.run.id } })).toEqual(saved);
    expect(new Set(conversationIds()).size).toBe(10);
    const done = await caller().list(twin());
    expect({ resume: done.resume, resumable: done.cards[0].resumable }).toEqual({ resume: null, resumable: false });
  });

  test("hard-deleting one of two completed round visits leaves only the other visit's answers in an unfinished round", async () => {
    const first = await start();
    await ask(first, 0);
    await mark(first, 0);

    const second = await start();
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(second.run.id).toBe(first.run.id);
    for (let index = 1; index < second.run.cards.length; index++) {
      await ask(second, index);
      await mark(second, index);
    }
    const reviewInput = { id: first.run.id };
    const before = await caller().cards.get(reviewInput);
    expect(before.complete).toBe(true);
    expect(before.answers.map(({ id }) => id)).toEqual(first.run.cards.map(({ id }) => id));
    expect((await caller().list(twin())).cards).toEqual([
      expect.objectContaining({ ...reviewInput, complete: true, total: 10, marked: 10 }),
    ]);

    await db.interviewSession.delete({ where: { id: first.sessionId } });

    expect((await caller().list(twin())).cards).toEqual([
      expect.objectContaining({ ...reviewInput, complete: false, total: 9, marked: 9 }),
    ]);
    expect(await caller().cards.get(reviewInput)).toEqual({
      ...before, complete: false, answers: before.answers.slice(1),
    });
  });

  test("refuses calibration_complete for a different rating on a complete run", async () => {
    const visit = await start();
    for (let i = 0; i < 10; i++) { await ask(visit, i); await mark(visit, i); }
    const saved = await answer(visit.run.cards[9].id);
    await expect(caller().cards.mark({ answerId: saved.id, rating: "off", reasons: ["advice"] })).rejects.toMatchObject(complete);
    expect(await answer(saved.id)).toEqual(saved);
  });

  test("refuses calibration_complete for a changed reason or correction on the same off rating", async () => {
    const visit = await start();
    for (let i = 0; i < 9; i++) { await ask(visit, i); await mark(visit, i); }
    await ask(visit, 9);
    const input = { answerId: visit.run.cards[9].id, rating: "off" as const, reasons: ["advice" as const], correction: "Ask what changed." };
    expect(await caller().cards.mark(input)).toMatchObject({ complete: true });
    const saved = await answer(input.answerId);
    expect(await caller().cards.mark(input)).toMatchObject({ complete: true });
    expect(await answer(input.answerId)).toEqual(saved);
    const attempts = await Promise.allSettled([
      caller().cards.mark({ ...input, reasons: ["facts"] }),
      caller().cards.mark({ ...input, correction: "Ask what stayed the same." }),
    ]);
    for (const attempt of attempts) {
      expect(attempt.status).toBe("rejected");
      expect((attempt as PromiseRejectedResult).reason).toMatchObject(complete);
    }
    expect(await answer(input.answerId)).toEqual(saved);
  });

  test("two concurrent final marks complete the run once with both verdicts intact", async () => {
    const visit = await start();
    for (let i = 0; i < 10; i++) {
      await ask(visit, i);
      if (i < 8) await mark(visit, i);
    }
    const finalMarks = await Promise.all([mark(visit, 8), mark(visit, 9)]);
    expect(finalMarks.map((result) => result.complete).sort()).toEqual([false, true]);
    expect(await db.calibrationRun.findUniqueOrThrow({ where: { id: visit.run.id } })).toMatchObject({ status: "complete", completedAt: expect.any(Date) });
    const verdicts = await db.calibrationVerdict.findMany({ where: { answer: { runId: visit.run.id } } });
    expect(verdicts).toHaveLength(10);
    expect(new Set(verdicts.map((verdict) => verdict.answerId))).toEqual(new Set(visit.run.cards.map((card) => card.id)));
  });

  test("refuses org_paused without replacing an existing live call", async () => {
    const live = await f.session({ agentId: f.twin.id, agentSlug: f.twin.slug, userId: f.trainer.id, mode: "voice", status: "active", endedAt: null, allowedSeconds: null });
    await db.orgBilling.create({ data: { orgId: f.org.id, meteroidCustomerId: f.org.id, plan: "paid", paidSubscriptionId: f.org.id, pausedAt: new Date() } });
    await expect(start()).rejects.toMatchObject({
      code: "FORBIDDEN", cause: { code: "org_paused", status: 403 },
      message: "Your organization's plan is paused because an invoice is overdue. Pay it on the Billing page to continue.",
    });
    expect(await session(live.id)).toEqual(live);
    expect(await db.interviewSession.count({ where: { orgId: f.org.id } })).toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(initializations).toHaveLength(0);
  });

  test("refuses org_paused without opening a new run or consuming questions", async () => {
    await db.orgBilling.create({ data: { orgId: f.org.id, meteroidCustomerId: f.org.id, plan: "paid", paidSubscriptionId: f.org.id, pausedAt: new Date() } });
    await expect(start()).rejects.toMatchObject({ cause: { code: "org_paused", status: 403 } });
    expect({
      runs: await db.calibrationRun.count({ where: runWhere() }),
      consumedQuestions: await db.calibrationQuestion.count({ where: { ...runWhere(), askedAt: { not: null } } }),
    }).toEqual({ runs: 0, consumedQuestions: 0 });
  });

  test("a billed org with zero minutes can start and end cards without usage, transcript, learner report or score", async () => {
    await db.orgBilling.create({ data: { orgId: f.org.id, meteroidCustomerId: f.org.id, balanceMinutes: 0, syncedAt: new Date() } });
    const visit = await start();
    await ask(visit, 0);
    await mark(visit, 0);
    expect(await session(visit.sessionId)).toMatchObject({ mode: "chat", status: "active", allowedSeconds: null, chargesOrg: false });
    const end = await finalizeInterviewSession({ sessionId: visit.sessionId, requestedStatus: "completed" });
    expect(end).toMatchObject({ endedNow: true });
    expect(await endTwinSession(visit.sessionId)).toEqual({ status: "ended", calibration: "cards" });
    expect(await db.minuteLedger.count({ where: { orgId: f.org.id } })).toBe(0);
    expect(await session(visit.sessionId)).toMatchObject({
      status: "completed", transcript: null, report: null, reportStatus: "none", reportWorkflowRunId: null,
    });
    expect(await db.twinCalibration.findUniqueOrThrow({ where: { sessionId: visit.sessionId } })).toMatchObject({
      runId: visit.run.id, turns: null, offTurns: null, scoredAt: null,
    });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  test("team runs are team tests, visible in list and review to both studio roles, separate from voice totals", async () => {
    await teamMember();
    const voice = await f.session({ agentId: f.twin.id, agentSlug: f.twin.slug, userId: f.trainer.id, mode: "voice" });
    await db.twinCalibration.create({ data: { sessionId: voice.id, createdByUserId: f.trainer.id, turns: 4, offTurns: 1, scoredAt: new Date() } });
    const before = await caller().list(twin());
    expect(before.calibrations).toEqual([expect.objectContaining({ turns: 4, off: 1 })]);
    const team = caller(f, "team");
    const visit = await team.cards.start(twin());
    const first = visit.run.cards[0];
    expect(visit.run.test).toBe(true);
    // Their own open pack is listed for them only, until something in it is marked.
    expect((await caller().list(twin())).cards).toEqual([]);
    expect((await team.list(twin())).cards).toEqual([expect.objectContaining({ id: visit.run.id, open: true, marked: 0 })]);
    await team.cards.ask({ sessionId: visit.sessionId, answerId: first.id });
    await team.cards.mark({ answerId: first.id, rating: "off", reasons: ["style"], correction: "How can I help?" });
    expect(await db.calibrationRun.findUniqueOrThrow({ where: { id: visit.run.id } })).toMatchObject({ createdByRole: "team", createdByUserId: f.learner.id });
    expect((await answer(first.id)).verdicts).toEqual([expect.objectContaining({ judgeRole: "team", judgeUserId: f.learner.id })]);
    // Only its starter continues an unfinished pack.
    expect((await caller().list(twin())).resume).toBeNull();
    expect((await team.list(twin())).resume).toEqual({ marked: 1, total: 10 });
    for (const [studio, resumable] of [[caller(), false], [team, true]] as const) {
      const list = await studio.list(twin());
      expect(list.cards[0].resumable).toBe(resumable);
      expect(list.calibrations).toEqual(before.calibrations);
      expect(list.cards).toEqual([expect.objectContaining({ id: visit.run.id, marked: 1, total: 10, off: 1, complete: false, test: true })]);
      expect(await studio.cards.get({ id: visit.run.id })).toMatchObject({
        test: true, complete: false, answers: [{
          id: first.id, question: first.question, reply, rating: "off", reasons: ["style"], correction: "How can I help?",
        }],
      });
    }
  });

  test("refuses not_found for voice rate on a cards visit", async () => {
    const visit = await start();
    const row = await db.twinCalibration.findUniqueOrThrow({ where: { sessionId: visit.sessionId } });
    await expect(caller().rate({ calibrationId: row.id, turnIndex: 0, question: null, reply, rating: "like" })).rejects.toMatchObject(notFound);
    expect(await db.twinCalibrationRating.count({ where: { calibrationId: row.id } })).toBe(0);
  });

  test("questions use only enabled attached skills, even with disabled questions in the pool", async () => {
    await db.agent.update({ where: { id: f.twin.id }, data: { data: { source: "twin" } } });
    const { skill: enabled } = await attach("Enabled follow-up", "Uncertain client", 1, true);
    const { skill: disabled } = await attach("Disabled negotiation", "Price objection", 2, false);
    await db.calibrationQuestion.create({ data: {
      ...runWhere(), skillSlug: disabled.ownerSlug, skillName: "Disabled negotiation", topic: "Price objection", text: "Can I lower the fee?",
      skillHash: skillHash({
        slug: disabled.ownerSlug, name: "Disabled negotiation", description: "",
        skill: "# Disabled negotiation", situations: ["Price objection"],
      }),
    } });
    await addTwin("unattached");
    const visit = await start();
    const prompt = gateway.mock.calls[0][0].user;
    expect(prompt).toContain("Enabled follow-up");
    expect(prompt).toContain("Uncertain client");
    expect(prompt).not.toMatch(/Disabled negotiation|Price objection|Another skill|Wrong topic/);
    const rows = await db.calibrationAnswer.findMany({ where: { runId: visit.run.id } });
    expect(rows).toHaveLength(10);
    expect(rows.map((row) => [row.skillSlug, row.topic])).toEqual(Array.from({ length: 10 }, () => [enabled.ownerSlug, "Uncertain client"]));
    expect(await db.calibrationQuestion.count({ where: { ...runWhere(), skillSlug: disabled.ownerSlug, askedAt: null } })).toBe(1);
  });

  test("a new round reuses unasked questions for unchanged skills and skips those with older text or situations", async () => {
    await db.agent.update({ where: { id: f.twin.id }, data: { data: { source: "twin" } } });
    const { skill: changedText } = await attach("Follow-up", "Uncertain client", 1, true);
    const { skill: changedTopic } = await attach("Negotiation", "Price objection", 2, true);
    const { skill: unchanged } = await attach("Scheduling", "Meeting confirmation", 3, true);
    const oldPool = await nextQuestions({ ...runWhere(), count: 10 });
    expect(oldPool).toHaveLength(10);
    expect(new Set(oldPool.map(({ skillSlug }) => skillSlug))).toEqual(
      new Set([changedText.ownerSlug, changedTopic.ownerSlug, unchanged.ownerSlug]),
    );
    const stillCurrent = oldPool.filter(({ skillSlug }) => skillSlug === unchanged.ownerSlug);
    const outdated = oldPool.filter(({ skillSlug }) => skillSlug !== unchanged.ownerSlug);

    await publish(changedText.id, 2, "Follow-up", "Uncertain client", "# Ask how they prefer to be contacted");
    await publish(changedTopic.id, 2, "Negotiation", "Budget approval");
    await publish(unchanged.id, 2, "Scheduling", "Meeting confirmation");
    gateway.mockResolvedValue(questions(10, "new client"));
    const visit = await start();

    const chosen = await db.calibrationAnswer.findMany({ where: { runId: visit.run.id }, select: { questionId: true, question: true } });
    expect(chosen).toHaveLength(10);
    expect(new Set(chosen.filter(({ question }) => oldPool.some(({ text }) => text === question)))).toEqual(
      new Set(stillCurrent.map(({ id, text }) => ({ questionId: id, question: text }))),
    );
    expect(await db.calibrationQuestion.count({ where: { id: { in: outdated.map(({ id }) => id) }, askedAt: null } })).toBe(outdated.length);
  });

  test("legacy fallback uses the old playbooks when the main twin has no skill attachments", async () => {
    await db.agent.update({ where: { id: f.twin.id }, data: { data: { source: "twin" } } });
    const legacyTwin = await addTwin("legacy");
    await db.agent.update({ where: { id: legacyTwin.id }, data: { data: legacy("Legacy advice", "A hesitant client"), version: 7 } });
    const visit = await start();
    expect(visit.run.cards.map((card) => card.skill)).toEqual(Array(10).fill("Legacy advice"));
    expect(gateway.mock.calls[0][0].user).toContain("A hesitant client");
    await ask(visit, 0);
    expect((await answer(visit.run.cards[0].id)).config).toMatchObject({
      skills: [{ slug: legacyTwin.slug, version: 7, versionId: null }],
    });
  });

  test("a taken-over worker that fails late does not release the newer worker's claim", async () => {
    const visit = await start();
    const answerId = visit.run.cards[0].id;
    const held = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
    const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const work = (i: number) => answerOnce({ answerId, sessionId: visit.sessionId, ask: () => { entered[i].resolve(); return held[i].promise; } });
    const first = work(0).catch((error: unknown) => error);
    await entered[0].promise;
    await db.calibrationAnswer.update({ where: { id: answerId }, data: { claimedAt: new Date(Date.now() - 10 * 60_000) } });
    const second = work(1);
    await entered[1].promise;
    const { claimToken } = await db.calibrationAnswer.findUniqueOrThrow({ where: { id: answerId } });
    held[0].reject(new Error("late failure"));
    expect(await first).toMatchObject({ code: "calibration_twin_failed" });
    expect(await db.calibrationAnswer.findUniqueOrThrow({ where: { id: answerId } })).toMatchObject({ claimToken, reply: null });
    held[1].resolve("The newer answer.");
    expect(await second).toBe("The newer answer.");
  });

  test("refuses voice_only for a text calibration without a cards run, before anything is written", async () => {
    await expect(activateSession({ orgId: f.org.id, userId: f.trainer.id, agentSlug: f.twin.slug, mode: "chat", calibrate: true }))
      .rejects.toMatchObject({ code: "voice_only", status: 400 });
    expect(await db.interviewSession.count({ where: { orgId: f.org.id } })).toBe(0);
  });

  test("refuses org_paused at Start itself, for an org paused after the visit's first check", async () => {
    const run = await db.calibrationRun.create({ data: { orgId: f.org.id, agentId: f.twin.id, createdByUserId: f.trainer.id, createdByRole: "coach", method: "cards" } });
    await db.orgBilling.create({ data: { orgId: f.org.id, meteroidCustomerId: f.org.id, plan: "paid", paidSubscriptionId: f.org.id, pausedAt: new Date() } });
    await expect(activateSession({ orgId: f.org.id, userId: f.trainer.id, agentSlug: f.twin.slug, mode: "chat", calibrate: true, calibrationRunId: run.id }))
      .rejects.toMatchObject({ code: "org_paused", status: 403 });
    expect(await db.interviewSession.count({ where: { orgId: f.org.id } })).toBe(0);
  });
});
