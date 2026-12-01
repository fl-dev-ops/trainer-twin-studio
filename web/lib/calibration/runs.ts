import { AppError, refusals } from "@/lib/errors";
import type { Prisma } from "@/lib/generated/prisma/client";
import { db } from "@/lib/db";

/**
 * Calibration core: runs. A method (lib/calibration/methods) decides how a twin's answers are produced and marked;
 * what a run is, who may touch it and when it is complete are the same for every method. The core imports no method.
 */

/** Questions in a cards run. */
export const CARDS_PER_RUN = 10;

type Tx = Prisma.TransactionClient;

export const calibrationRefusals = {
  ended: () => new AppError("calibration_ended", "This calibration call has ended.", 409),
  complete: () => new AppError("calibration_complete", "This calibration is complete; its marks can't change.", 409),
  busy: () => new AppError("calibration_busy", "Your twin is already answering this question. Try again in a moment.", 409),
  unanswered: () => new AppError("calibration_unanswered", "Ask your twin this question before marking it.", 409),
  noQuestions: () => new AppError("calibration_no_questions", "We couldn't prepare 10 questions from this twin's skills. Try again, or check its skills.", 409),
  twinFailed: () => new AppError("calibration_twin_failed", "Your twin couldn't answer. Try again.", 502),
};

/** A calibration by the org's admin is the coach's (a twin is the admin's own persona); a team member's is a test. */
export const runRole = (memberRole: string): "coach" | "team" => (memberRole === "admin" ? "coach" : "team");

/** Runs of this org that can still be seen: their twin not archived, and (voice) their call not deleted. */
export const visibleRun = (orgId: string): Prisma.CalibrationRunWhereInput => ({
  orgId,
  agent: { archivedAt: null },
  OR: [{ method: "cards" }, { visits: { some: { session: { deletedAt: null } } } }],
});

/** The person's own run, or not_found (another person's, another org's, an archived twin's). */
export async function ownRun(input: { orgId: string; userId: string; runId: string }, tx: Tx = db) {
  const run = await tx.calibrationRun.findFirst({
    where: { ...visibleRun(input.orgId), id: input.runId, createdByUserId: input.userId },
    select: { id: true, agentId: true, method: true, status: true, createdByRole: true, agent: { select: { slug: true } } },
  });
  if (!run) throw refusals.notFound();
  return run;
}

/** Completes a run. Already complete: nothing changes. */
export const completeRun = (runId: string, tx: Tx) =>
  tx.calibrationRun.updateMany({ where: { id: runId, status: "open" }, data: { status: "complete", completedAt: new Date() } });
