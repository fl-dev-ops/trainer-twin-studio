import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { captureVoiceRun } from "@/lib/calibration/methods/voice";
import type { Prisma } from "@/lib/generated/prisma/client";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";

describe.skipIf(!localMinutesDb)("voice calibration runs (real PostgreSQL)", () => {
  let f: MinutesFixture;
  const question = "How soon should I contact the buyer?";
  const evidenceReply = "Call the buyer the next morning, after reviewing your notes.";
  const pageReply = "Call the buyer the next morning";
  const scoredAt = new Date("2026-12-01T12:00:00Z");

  beforeEach(async () => {
    f = minutesFixture();
    await f.create();
  });
  afterEach(async () => {
    await f.clean();
  });

  const voiceCall = async (fields: Partial<Prisma.InterviewSessionUncheckedCreateInput> = {}) => {
    const session = await f.session({
      agentId: f.twin.id, agentSlug: f.twin.slug, userId: f.trainer.id,
      agentVersion: 3, personaVersion: 2, compiledSnapshot: { twinSkills: [{ slug: "follow-up", version: 7 }] },
      ...fields,
    });
    return db.twinCalibration.create({
      data: { sessionId: session.id, createdByUserId: session.userId!, turns: 8, offTurns: 2, scoredAt },
    });
  };

  const record = (sessionId: string, count: number, heard: string, reply: string, inputKind = "learner") =>
    db.twinTurnEvidence.create({
      data: { sessionId, createdAt: new Date(Date.UTC(2026, 11, 1, 11, 0, count)), data: { heard, reply, inputKind } },
    });

  const rate = (calibrationId: string, turnIndex = 0, reply = pageReply, rating = "off") =>
    db.twinCalibrationRating.create({
      data: { calibrationId, turnIndex, question: "The page's wording of the question", reply, rating },
    });

  const runRows = () => db.calibrationRun.findMany({
    where: { orgId: f.org.id },
    include: { answers: { orderBy: { position: "asc" }, include: { verdicts: true } } },
  });

  test("saves only matched evidence, with the original voice ratings and score unchanged", async () => {
    const call = await voiceCall();
    const turn = await record(call.sessionId, 0, question, evidenceReply);
    await record(call.sessionId, 1, "Should I send a note?", "Leave a handwritten message.");
    const ratings = [await rate(call.id), await rate(call.id, 1, "A reply that the page invented.", "like")];

    const runId = await captureVoiceRun(call.sessionId);
    expect(runId).toEqual(expect.any(String));
    const runs = await runRows();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: runId, agentId: f.twin.id, method: "voice", status: "complete", completedAt: expect.any(Date),
      createdByUserId: f.trainer.id, createdByRole: "coach",
    });
    expect(runs[0].answers).toHaveLength(1);
    const [answer] = runs[0].answers;
    expect(answer).toMatchObject({
      sessionId: call.sessionId, itemKey: turn.id, question, reply: evidenceReply,
      config: {
        agentId: f.twin.id, agentVersion: 3, persona: { slug: f.org.id, version: 2 },
        skills: [{ slug: "follow-up", version: 7, versionId: null }],
      },
      followsCorrection: false,
    });
    expect(answer.verdicts).toMatchObject([{
      judgeUserId: f.trainer.id, judgeRole: "coach", rating: "off", reasons: [], correction: null, correctionSource: null,
    }]);
    expect(await db.twinCalibrationRating.findMany({
      where: { calibrationId: call.id }, orderBy: { turnIndex: "asc" },
    })).toEqual(ratings);
    expect(await db.twinCalibration.findUniqueOrThrow({ where: { id: call.id } })).toEqual({ ...call, runId });
  });

  test("concurrent and repeated capture keep one complete run and do not change it", async () => {
    const call = await voiceCall();
    await record(call.sessionId, 0, question, evidenceReply);
    await rate(call.id, 0, evidenceReply, "like");

    const [first, second] = await Promise.all([captureVoiceRun(call.sessionId), captureVoiceRun(call.sessionId)]);
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
    const saved = await runRows();
    expect(saved).toHaveLength(1);
    expect(saved[0].answers).toHaveLength(1);
    expect(saved[0].answers[0].verdicts).toHaveLength(1);
    expect(await captureVoiceRun(call.sessionId)).toBe(first);
    expect(await runRows()).toEqual(saved);
  });

  test("a team call saves the correction as spoken and identifies the later answer", async () => {
    await db.member.update({
      where: { organizationId_userId: { organizationId: f.org.id, userId: f.learner.id } },
      data: { role: "team" },
    });
    const call = await voiceCall({ userId: f.learner.id, status: "abandoned" });
    await record(call.sessionId, 0, question, evidenceReply);
    await record(call.sessionId, 1, "Feels off!", "What would you say instead?", "calibration_feedback");
    const spokenCorrection = "Ask whether the buyer wants a call at all.";
    const laterReply = "First ask how they would like you to follow up.";
    await record(call.sessionId, 2, spokenCorrection, laterReply);
    await rate(call.id, 0, evidenceReply);
    await rate(call.id, 1, laterReply, "like");

    await captureVoiceRun(call.sessionId);
    const runs = await runRows();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ createdByUserId: f.learner.id, createdByRole: "team", method: "voice" });
    expect(runs[0].answers).toMatchObject([
      { reply: evidenceReply, followsCorrection: false, verdicts: [{
        judgeUserId: f.learner.id, judgeRole: "team", rating: "off", correction: spokenCorrection, correctionSource: "spoken",
      }] },
      { reply: laterReply, followsCorrection: true, verdicts: [{
        judgeUserId: f.learner.id, judgeRole: "team", rating: "like", correction: null, correctionSource: null,
      }] },
    ]);
  });

  test.each(["unmatched ratings only", "no ratings", "deleted call", "active call"] as const)(
    "%s leaves the voice calibration without a run",
    async (kind) => {
      const call = await voiceCall(kind === "deleted call" ? { deletedAt: new Date() }
        : kind === "active call" ? { status: "active", endedAt: null } : {});
      await record(call.sessionId, 0, question, evidenceReply);
      if (kind !== "no ratings") {
        await rate(call.id, 0, kind === "unmatched ratings only" ? "A completely unrelated answer." : evidenceReply);
      }
      expect(await captureVoiceRun(call.sessionId)).toBeNull();
      expect(await runRows()).toEqual([]);
      expect(await db.twinCalibration.findUniqueOrThrow({ where: { id: call.id } })).toEqual(call);
    },
  );

  test("a chat visit does not become a voice run, even with matching evidence and ratings", async () => {
    const run = await db.calibrationRun.create({
      data: { orgId: f.org.id, agentId: f.twin.id, createdByUserId: f.trainer.id, createdByRole: "coach", method: "cards" },
    });
    const visit = await db.$transaction(async (tx) => {
      const session = await tx.interviewSession.create({ data: {
        orgId: f.org.id, agentId: f.twin.id, userId: f.trainer.id, agentSlug: f.twin.slug, agentVersion: 1,
        personaSlug: f.org.id, personaVersion: 1, shareCode: randomUUID(), mode: "chat", status: "completed",
        startedAt: new Date("2026-12-01T10:00:00Z"), endedAt: new Date("2026-12-01T10:05:00Z"),
      } });
      return tx.twinCalibration.create({ data: { sessionId: session.id, createdByUserId: f.trainer.id, runId: run.id } });
    });
    await record(visit.sessionId, 0, question, evidenceReply);
    const rating = await rate(visit.id, 0, evidenceReply);

    expect(await captureVoiceRun(visit.sessionId)).toBeNull();
    expect(await runRows()).toEqual([{ ...run, answers: [] }]);
    expect(await db.twinCalibration.findUniqueOrThrow({ where: { id: visit.id } })).toEqual(visit);
    expect(await db.twinCalibrationRating.findUniqueOrThrow({ where: { id: rating.id } })).toEqual(rating);
  });
});
