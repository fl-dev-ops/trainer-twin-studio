import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Prisma } from "@/lib/generated/prisma/client";
import { db, localMinutesDb, minutesFixture, setTwinPublic, type MinutesFixture } from "./minutes-test-db";

describe.skipIf(!localMinutesDb)("unified calibration database invariants (real PostgreSQL)", () => {
  let f: MinutesFixture;

  beforeEach(async () => {
    f = minutesFixture();
    await f.create();
  });
  afterEach(async () => {
    await f.clean();
  });

  const run = (fields: Partial<Prisma.CalibrationRunUncheckedCreateInput> = {}) => db.calibrationRun.create({
    data: {
      orgId: f.org.id, agentId: f.twin.id, createdByUserId: f.trainer.id,
      createdByRole: "coach", method: "cards", ...fields,
    },
  });

  const sessionData = (fields: Partial<Prisma.InterviewSessionUncheckedCreateInput> = {}) => ({
    orgId: f.org.id, agentId: f.twin.id, userId: f.trainer.id, agentSlug: f.twin.slug, agentVersion: 1,
    personaSlug: f.org.id, personaVersion: 1, shareCode: randomUUID(), mode: "chat", status: "completed", ...fields,
  });

  const visit = (runId: string, fields: Partial<Prisma.InterviewSessionUncheckedCreateInput> = {}) =>
    db.$transaction(async (tx) => {
      const session = await tx.interviewSession.create({ data: sessionData(fields) });
      return tx.twinCalibration.create({ data: { sessionId: session.id, createdByUserId: f.trainer.id, runId } });
    });

  const answer = (runId: string, fields: Partial<Prisma.CalibrationAnswerUncheckedCreateInput> = {}) =>
    db.calibrationAnswer.create({
      data: { runId, itemKey: "first-card", position: 0, question: "What should I say to the buyer?", ...fields },
    });

  const given = (sessionId: string) => ({
    sessionId, reply: "Ask what is getting in their way.", config: { agentVersion: 1 },
    fingerprint: "original-config", answeredAt: new Date(),
  });

  const mark = (answerId: string, fields: Partial<Prisma.CalibrationVerdictUncheckedCreateInput> = {}) =>
    db.calibrationVerdict.create({ data: { answerId, judgeUserId: f.trainer.id, judgeRole: "coach", rating: "like", ...fields } });

  const expectWrite = <T,>(write: PromiseLike<T>) => expect(Promise.resolve(write));

  test("refuses voice_only at commit for a text twin session without a cards run", async () => {
    const data = sessionData();
    await expectWrite(db.$transaction(async (tx) => {
      const session = await tx.interviewSession.create({ data });
      await tx.twinCalibration.create({ data: { sessionId: session.id, createdByUserId: f.trainer.id } });
    })).rejects.toThrow(/Twin sessions are voice only/);
    expect(await db.interviewSession.findUnique({ where: { shareCode: data.shareCode } })).toBeNull();
  });

  test("commits a studio text twin session together with its cards run and visit", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    expect(await db.twinCalibration.findUniqueOrThrow({
      where: { id: saved.id }, include: { session: true },
    })).toMatchObject({ runId: cards.id, session: { mode: "chat", userId: f.trainer.id, agentId: f.twin.id } });
  });

  test("refuses learner-assignment text while permitting the same assigned call by voice", async () => {
    const assignment = await db.twinAssignment.create({
      data: {
        orgId: f.org.id, agentId: f.twin.id, userId: f.learner.id, minutesLimit: 30, shareCode: randomUUID(),
      },
    });
    const data = sessionData({ userId: f.learner.id, twinAssignmentId: assignment.id });
    await expectWrite(db.interviewSession.create({ data })).rejects.toThrow(/Twin sessions are voice only/);
    expect(await db.interviewSession.create({ data: { ...data, mode: "voice" } })).toMatchObject({
      mode: "voice", userId: f.learner.id, twinAssignmentId: assignment.id,
    });
  });

  test("refuses BOT text even when public voice access is enabled", async () => {
    const bot = await setTwinPublic(f, { publicAccess: { enabled: true, maxSeconds: 300 } });
    if (!bot?.deployment) throw new Error("Public bot fixture is missing a deployment");
    const data = sessionData({
      agentId: bot.id, agentSlug: bot.slug, deploymentId: bot.deployment.id,
      userId: null, anonymousId: randomBytes(32).toString("hex"), anonymousIpHash: randomBytes(32).toString("hex"),
      anonymousName: "Public visitor", chargesOrg: true, allowedSeconds: 120,
    });
    await expectWrite(db.interviewSession.create({ data })).rejects.toThrow(/Bot sessions are voice only/);
    expect(await db.interviewSession.create({ data: { ...data, mode: "voice" } })).toMatchObject({
      mode: "voice", anonymousId: data.anonymousId, agentId: bot.id,
    });
  });

  test("requires a run to belong to a twin and its organization", async () => {
    await expectWrite(run({ agentId: f.roleplay.id })).rejects.toThrow(/A calibration run must be a twin of its organization/);
    await expectWrite(run({ orgId: randomUUID() })).rejects.toThrow(/A calibration run must be a twin of its organization/);
  });

  test("refuses visits for a different method, creator, or twin", async () => {
    const voice = await run({ method: "voice" });
    await expectWrite(visit(voice.id)).rejects.toThrow(/A calibration visit must match its run/);
    const wrongCreator = await run({ createdByUserId: f.learner.id });
    await expectWrite(visit(wrongCreator.id)).rejects.toThrow(/A calibration visit must match its run/);

    const original = await db.agent.findUniqueOrThrow({ where: { id: f.twin.id } });
    const otherTwin = await db.agent.create({
      data: {
        orgId: f.org.id, personaId: original.personaId, kind: "TWIN", slug: `other-${f.twin.slug}`, name: "Other twin", data: {},
      },
    });
    const wrongTwin = await run({ agentId: otherTwin.id });
    await expectWrite(visit(wrongTwin.id)).rejects.toThrow(/A calibration visit must match its run/);
  });

  test("a text visit cannot lose its cards run after creation", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    await expectWrite(db.twinCalibration.update({
      where: { id: saved.id }, data: { runId: null },
    })).rejects.toThrow();
  });

  test("rejects an answer that did not come from one of its run's visits", async () => {
    const cards = await run();
    const other = await run({ status: "complete", completedAt: new Date() });
    const saved = await visit(cards.id);
    const reply = given(saved.sessionId);
    await expectWrite(answer(other.id, reply)).rejects.toThrow(/A calibration answer must come from one of its run's visits/);
    const pending = await answer(other.id);
    await expectWrite(db.calibrationAnswer.update({ where: { id: pending.id }, data: reply }))
      .rejects.toThrow(/A calibration answer must come from one of its run's visits/);
  });

  test("keeps the recorded answer and its configuration immutable", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    const original = await answer(cards.id, { ...given(saved.sessionId), skillSlug: "follow-up" });
    for (const data of [
      { reply: "Different answer." },
      { question: "Different question?" },
      { config: { agentVersion: 2 } },
      { fingerprint: "other-config" },
      { itemKey: "another-card" },
      { position: 2 },
      { answeredAt: new Date("2026-12-01T00:00:00Z") },
      { followsCorrection: true },
      { skillSlug: "negotiation" },
    ]) {
      await expectWrite(db.calibrationAnswer.update({ where: { id: original.id }, data }))
        .rejects.toThrow(/A calibration answer cannot change/);
    }
    const nextVisit = await visit(cards.id);
    await expectWrite(db.calibrationAnswer.update({ where: { id: original.id }, data: { sessionId: nextVisit.sessionId } }))
      .rejects.toThrow(/A calibration answer cannot change/);
    const other = await run({ status: "complete", completedAt: new Date() });
    await expectWrite(db.calibrationAnswer.update({ where: { id: original.id }, data: { runId: other.id } }))
      .rejects.toThrow(/A calibration answer cannot change/);
    expect(await db.calibrationAnswer.findUniqueOrThrow({ where: { id: original.id } })).toEqual(original);
  });

  test("refuses a verdict on an unanswered card", async () => {
    const cards = await run();
    const pending = await answer(cards.id);
    await expectWrite(mark(pending.id)).rejects.toThrow(/A verdict needs an answer/);
  });

  test("refuses both modifying and inserting verdicts after the run completes", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    const ready = await answer(cards.id, given(saved.sessionId));
    const verdict = await mark(ready.id);
    await db.calibrationRun.update({ where: { id: cards.id }, data: { status: "complete", completedAt: new Date() } });
    await expectWrite(db.calibrationVerdict.update({ where: { id: verdict.id }, data: { rating: "off" } }))
      .rejects.toThrow(/A complete calibration run's verdicts cannot change/);
    await expectWrite(mark(ready.id, { judgeUserId: f.learner.id, judgeRole: "team" }))
      .rejects.toThrow(/A complete calibration run's verdicts cannot change/);
  });

  test("refuses deleting a completed verdict on its own", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    const ready = await answer(cards.id, given(saved.sessionId));
    const verdict = await mark(ready.id);
    await db.calibrationRun.update({ where: { id: cards.id }, data: { status: "complete", completedAt: new Date() } });
    await expectWrite(db.calibrationVerdict.delete({ where: { id: verdict.id } })).rejects.toThrow();
  });

  test("refuses reopening a complete run", async () => {
    const cards = await run({ status: "complete", completedAt: new Date() });
    await expectWrite(db.calibrationRun.update({
      where: { id: cards.id }, data: { status: "open", completedAt: null },
    })).rejects.toThrow(/A complete calibration run stays complete/);
  });

  test("rejects a second open cards run for the same creator and twin", async () => {
    const first = await run();
    await expectWrite(run()).rejects.toMatchObject({ code: "P2002" });
    await run({ method: "voice" });
    await run({ createdByUserId: f.learner.id, createdByRole: "team" });
    await db.calibrationRun.update({ where: { id: first.id }, data: { status: "complete", completedAt: new Date() } });
    expect(await run()).toMatchObject({ method: "cards", status: "open" });
  });

  test.each([
    [{ method: "text" }, "CalibrationRun_method_check"],
    [{ createdByRole: "admin" }, "CalibrationRun_role_check"],
    [{ status: "ended" }, "CalibrationRun_status_check"],
    [{ status: "complete" }, "CalibrationRun_status_check"],
    [{ completedAt: new Date() }, "CalibrationRun_status_check"],
  ] as const)("checks run input %j", async (fields, check) => {
    await expectWrite(run(fields)).rejects.toThrow(check);
  });

  test.each([
    [{ position: -1 }, "CalibrationAnswer_position_check"],
    [{ fingerprint: "no-answer" }, "CalibrationAnswer_answered_check"],
  ] as const)("checks answer input %j", async (fields, check) => {
    const cards = await run();
    await expectWrite(answer(cards.id, fields)).rejects.toThrow(check);
  });

  test("rejects a recorded reply missing its saved configuration", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    const { config: _config, ...incomplete } = given(saved.sessionId);
    await expectWrite(answer(cards.id, incomplete)).rejects.toThrow("CalibrationAnswer_answered_check");
  });

  const verdictChecks: [Partial<Prisma.CalibrationVerdictUncheckedCreateInput>, string][] = [
    [{ judgeRole: "admin" }, "CalibrationVerdict_role_check"],
    [{ rating: "good" }, "CalibrationVerdict_rating_check"],
    [{ rating: "off", reasons: ["unknown"] }, "CalibrationVerdict_reasons_check"],
    [{ reasons: ["facts"] }, "CalibrationVerdict_like_check"],
    [{ correction: "Ask first", correctionSource: "typed" }, "CalibrationVerdict_like_check"],
    [{ rating: "off", correctionSource: "spoken" }, "CalibrationVerdict_correction_check"],
    [{ rating: "off", correction: "Ask first", correctionSource: "page" }, "CalibrationVerdict_correction_check"],
  ];
  test.each(verdictChecks)("checks verdict input %j", async (fields, check) => {
    const cards = await run();
    const saved = await visit(cards.id);
    const ready = await answer(cards.id, given(saved.sessionId));
    await expectWrite(mark(ready.id, fields)).rejects.toThrow(check);
  });

  test("requires a source for a saved correction", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    const ready = await answer(cards.id, given(saved.sessionId));
    await expectWrite(mark(ready.id, { rating: "off", reasons: ["advice"], correction: "Ask first", correctionSource: null }))
      .rejects.toThrow("CalibrationVerdict_correction_check");
  });

  test("uniquely identifies an answer in its run and a verdict by its judge", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    const ready = await answer(cards.id, given(saved.sessionId));
    await expectWrite(answer(cards.id, { position: 1 })).rejects.toMatchObject({ code: "P2002" });
    await mark(ready.id);
    await expectWrite(mark(ready.id, { rating: "off", reasons: ["advice"] })).rejects.toMatchObject({ code: "P2002" });
  });

  test("deleting a visit's session cascades to its answer, verdict and calibration even when complete", async () => {
    const cards = await run();
    const saved = await visit(cards.id);
    const ready = await answer(cards.id, given(saved.sessionId));
    const verdict = await mark(ready.id);
    await db.calibrationRun.update({ where: { id: cards.id }, data: { status: "complete", completedAt: new Date() } });
    await db.interviewSession.delete({ where: { id: saved.sessionId } });
    expect(await db.twinCalibration.findUnique({ where: { id: saved.id } })).toBeNull();
    expect(await db.calibrationAnswer.findUnique({ where: { id: ready.id } })).toBeNull();
    expect(await db.calibrationVerdict.findUnique({ where: { id: verdict.id } })).toBeNull();
    expect(await db.calibrationRun.findUniqueOrThrow({ where: { id: cards.id } })).toMatchObject({ status: "complete" });
  });
});
