import { answerOnce } from "@/lib/calibration/answers";
import { nextQuestions } from "@/lib/calibration/questions";
import { CARDS_PER_RUN, calibrationRefusals, completeRun, ownRun, runRole } from "@/lib/calibration/runs";
import { askTwin } from "@/lib/calibration/twin-reply";
import { requireReason, saveVerdict, verdictFields, type VerdictInput } from "@/lib/calibration/verdicts";
import { pausedReason } from "@/lib/billing/paused";
import { db, isUniqueViolation, withLock } from "@/lib/db";
import { AppError, refusals } from "@/lib/errors";
import type { Prisma } from "@/lib/generated/prisma/client";
import { orgMetadata } from "@/lib/org";
import { orgPerson } from "@/lib/org-people";
import { ReportError } from "@/lib/report-model";
import { practiceRefusals } from "@/lib/practice";
import { startSessionNow } from "@/lib/session-activation";
import { stableJson } from "@/lib/stable-json";

/**
 * Calibrating by cards: ten questions, each answered by the twin in text with no memory of the others, each marked by
 * the person. The run outlives its visits (text sessions, which hold the twin's versions): leave and come back.
 */

/** Card calibrations are on for this org (`{ "calibrationCards": true }` in its metadata; off by default). */
export async function cardsEnabled(orgId: string) {
  const org = await db.organization.findUnique({ where: { id: orgId }, select: { metadata: true } });
  return orgMetadata(org?.metadata ?? null).calibrationCards === true;
}

export async function requireCards(orgId: string) {
  if (!(await cardsEnabled(orgId))) throw refusals.notFound();
}

const cardsSelect = {
  id: true,
  status: true,
  createdByRole: true,
  answers: {
    orderBy: { position: "asc" },
    select: {
      id: true, position: true, question: true, skillName: true, reply: true,
      verdicts: { select: { judgeUserId: true, rating: true, reasons: true, correction: true } },
    },
  },
} satisfies Prisma.CalibrationRunSelect;

type CardsRow = Prisma.CalibrationRunGetPayload<{ select: typeof cardsSelect }>;

/** A cards run as its maker sees it. */
const cardsView = (run: CardsRow, userId: string) => ({
  id: run.id,
  complete: run.status === "complete",
  test: run.createdByRole === "team",
  cards: run.answers.map((answer) => {
    const verdict = answer.verdicts.find((row) => row.judgeUserId === userId);
    return {
      id: answer.id,
      question: answer.question,
      skill: answer.skillName,
      reply: answer.reply,
      verdict: verdict ? { rating: verdict.rating as "like" | "off", reasons: verdict.reasons, correction: verdict.correction } : null,
    };
  }),
});

export type CardsView = ReturnType<typeof cardsView>;

const openRun = (input: { agentId: string; userId: string }) => ({
  agentId: input.agentId, createdByUserId: input.userId, method: "cards", status: "open",
});

/** Their open run on this twin, or a new one with its ten questions. One open run per person per twin (DB). */
async function openCardsRun(input: { orgId: string; userId: string; agentId: string; role: "coach" | "team" }) {
  const open = await db.calibrationRun.findFirst({ where: openRun(input), select: cardsSelect });
  if (open) return open;
  const questions = await nextQuestions({ orgId: input.orgId, agentId: input.agentId, count: CARDS_PER_RUN }).catch((error: unknown) => {
    if (error instanceof AppError) throw error;
    console.error(`[calibration] ${input.agentId}: questions were not written:`, error instanceof ReportError ? error.message : error);
    throw calibrationRefusals.noQuestions();
  });
  if (questions.length < CARDS_PER_RUN) throw calibrationRefusals.noQuestions();
  try {
    return await db.$transaction(async (tx) => {
      const run = await tx.calibrationRun.create({
        data: { orgId: input.orgId, agentId: input.agentId, createdByUserId: input.userId, createdByRole: input.role, method: "cards" },
        select: { id: true },
      });
      // Two people starting at once drew the same questions: the second gets none of them.
      const taken = await tx.calibrationQuestion.updateMany({ where: { id: { in: questions.map((row) => row.id) }, askedAt: null }, data: { askedAt: new Date() } });
      if (taken.count !== CARDS_PER_RUN) throw calibrationRefusals.noQuestions();
      await tx.calibrationAnswer.createMany({
        data: questions.map((row, position) => ({
          runId: run.id, itemKey: String(position), position, questionId: row.id, question: row.text,
          skillSlug: row.skillSlug, skillName: row.skillName, topic: row.topic,
        })),
      });
      return tx.calibrationRun.findUniqueOrThrow({ where: { id: run.id }, select: cardsSelect });
    });
  } catch (error) {
    const taken = error instanceof AppError && error.code === "calibration_no_questions";
    if (!isUniqueViolation(error) && !taken) throw error;
    // A second tab opened it first.
    const first = await db.calibrationRun.findFirst({ where: openRun(input), select: cardsSelect });
    if (!first) throw error;
    return first;
  }
}

/**
 * Starts a visit: their open run (questions first, so a failure there never ends a live call), then the text session
 * the twin answers in. Like any Start, it ends their other live call (specs/practice.md rule 5).
 */
export async function startCards(input: { orgId: string; user: { id: string; name: string; email: string }; agent: { id: string; slug: string } }) {
  await requireCards(input.orgId);
  const person = await orgPerson(input.orgId, { userId: input.user.id });
  if (!person) throw refusals.noOrg();
  // Start checks this again under its lock; here so a paused org uses up no questions.
  const paused = await pausedReason(input.orgId, "studio");
  if (paused) throw practiceRefusals.orgPaused(paused);
  const run = await openCardsRun({ orgId: input.orgId, userId: input.user.id, agentId: input.agent.id, role: runRole(person.role) });
  const started = await startSessionNow({
    orgId: input.orgId, userId: input.user.id, userName: input.user.name, userEmail: input.user.email,
    agentSlug: input.agent.slug, mode: "chat", calibrate: true, calibrationRunId: run.id,
  });
  if (!started.ok) throw new AppError(started.code ?? "start_failed", started.error, started.status);
  return { sessionId: started.session.id, run: cardsView(run, input.user.id) };
}

/** Asks the twin a card's question in the person's live visit. Already answered: the same answer again. */
export async function askCard(input: { orgId: string; userId: string; sessionId: string; answerId: string }) {
  await requireCards(input.orgId);
  const answer = await db.calibrationAnswer.findUnique({ where: { id: input.answerId }, select: { id: true, runId: true, question: true, reply: true } });
  if (!answer) throw refusals.notFound();
  const run = await ownRun({ orgId: input.orgId, userId: input.userId, runId: answer.runId });
  if (run.method !== "cards") throw refusals.notFound();
  const visit = await db.twinCalibration.findFirst({
    where: { runId: run.id, createdByUserId: input.userId, sessionId: input.sessionId, session: { orgId: input.orgId, userId: input.userId, deletedAt: null } },
    select: { session: { select: { status: true } } },
  });
  if (!visit) throw refusals.notFound();
  if (visit.session.status !== "active") throw calibrationRefusals.ended();
  if (answer.reply !== null) return { reply: answer.reply };
  const reply = await answerOnce({
    answerId: answer.id,
    sessionId: input.sessionId,
    ask: (conversationId) => askTwin({ orgId: input.orgId, sessionId: input.sessionId, agentSlug: run.agent.slug, conversationId, question: answer.question }),
  });
  return { reply };
}

/** Marks a card; marking the last one completes the run. The same mark again is fine; a complete run's can't change. */
export async function markCard(input: { orgId: string; userId: string; answerId: string; verdict: VerdictInput }) {
  await requireCards(input.orgId);
  requireReason(input.verdict);
  const answer = await db.calibrationAnswer.findUnique({ where: { id: input.answerId }, select: { runId: true } });
  if (!answer) throw refusals.notFound();
  return withLock([`calibration:${answer.runId}`], async (tx) => {
    const run = await ownRun({ orgId: input.orgId, userId: input.userId, runId: answer.runId }, tx);
    if (run.method !== "cards") throw refusals.notFound();
    const card = await tx.calibrationAnswer.findUniqueOrThrow({
      where: { id: input.answerId },
      select: { reply: true, verdicts: { where: { judgeUserId: input.userId }, select: { rating: true, reasons: true, correction: true, correctionSource: true } } },
    });
    if (run.status === "complete") {
      // The last mark's response was lost and the page sent it again.
      if (card.verdicts[0] && stableJson(card.verdicts[0]) === stableJson(verdictFields(input.verdict))) return { complete: true };
      throw calibrationRefusals.complete();
    }
    if (card.reply === null) throw calibrationRefusals.unanswered();
    await saveVerdict(tx, { answerId: input.answerId, judgeUserId: input.userId, judgeRole: run.createdByRole, verdict: input.verdict });
    const left = await tx.calibrationAnswer.count({ where: { runId: run.id, verdicts: { none: { judgeUserId: input.userId } } } });
    if (left) return { complete: false };
    await completeRun(run.id, tx);
    return { complete: true };
  });
}
