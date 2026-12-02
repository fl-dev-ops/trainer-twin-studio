import { CARDS_PER_RUN, visibleRun } from "@/lib/calibration/runs";
import { db } from "@/lib/db";
import { titleFrom } from "@/lib/twin/stats";

/** Calibration core: runs as the studio reads them. Voice runs are read through their call's calibration. */

/** A twin's cards runs with any card marked, and their own open one, newest first, at most 100 (specs/practice.md rule 15). */
export async function cardsRuns(orgId: string, agentId: string, userId: string) {
  const runs = await db.calibrationRun.findMany({
    where: {
      ...visibleRun(orgId), agentId, method: "cards",
      OR: [{ answers: { some: { verdicts: { some: {} } } } }, { createdByUserId: userId, status: "open" }],
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true, createdAt: true, createdByRole: true, createdByUserId: true, status: true, _count: { select: { answers: true } },
      answers: { orderBy: { position: "asc" }, select: { question: true, verdicts: { select: { rating: true } } } },
    },
  });
  return runs.map((run) => {
    const marks = run.answers.flatMap((answer) => answer.verdicts);
    return {
      id: run.id,
      title: titleFrom(run.answers.find((answer) => answer.verdicts.length)?.question, "10 questions"),
      at: run.createdAt.toISOString(),
      open: run.status === "open",
      marked: marks.length,
      total: run._count.answers,
      off: marks.filter((mark) => mark.rating === "off").length,
      // A deleted visit takes its answers with it: what is left is no longer a whole round.
      complete: run.status === "complete" && run._count.answers === CARDS_PER_RUN,
      test: run.createdByRole === "team",
      /** Theirs and not finished: Calibrate picks it up where they left off. */
      resumable: run.status === "open" && run.createdByUserId === userId,
    };
  });
}

/** Their unfinished pack for this twin, which Calibrate picks up (methods/cards.ts openCardsRun), or null. */
export async function openPack(orgId: string, agentId: string, userId: string) {
  const run = await db.calibrationRun.findFirst({
    where: { ...visibleRun(orgId), agentId, createdByUserId: userId, method: "cards", status: "open" },
    select: { _count: { select: { answers: true } }, answers: { where: { verdicts: { some: { judgeUserId: userId } } }, select: { id: true } } },
  });
  return run ? { marked: run.answers.length, total: run._count.answers } : null;
}

/** One cards run for its review page, or null: the marked answers in order, with what was off and the better answer. */
export async function cardsReview(orgId: string, runId: string) {
  const run = await db.calibrationRun.findFirst({
    where: { ...visibleRun(orgId), id: runId, method: "cards" },
    select: {
      createdAt: true, createdByRole: true, status: true, agentId: true, _count: { select: { answers: true } },
      answers: {
        where: { verdicts: { some: {} } },
        orderBy: { position: "asc" },
        select: { id: true, question: true, skillName: true, reply: true, verdicts: { take: 1, select: { rating: true, reasons: true, correction: true } } },
      },
    },
  });
  return run && {
    agentId: run.agentId,
    startedAt: run.createdAt.toISOString(),
    complete: run.status === "complete" && run._count.answers === CARDS_PER_RUN,
    test: run.createdByRole === "team",
    answers: run.answers.map(({ verdicts, skillName, reply, ...answer }) => ({
      ...answer, reply: reply ?? "", skill: skillName, ...verdicts[0], rating: verdicts[0].rating as "like" | "off",
    })),
  };
}
