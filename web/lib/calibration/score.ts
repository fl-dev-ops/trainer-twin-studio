import { CARDS_PER_RUN, visibleRun } from "@/lib/calibration/runs";
import { db } from "@/lib/db";

/**
 * Calibration core: a twin's score. Counted from the coach's complete runs of one method only (methods are never added
 * together), each answer as its run's maker marked it; team runs are tests. A fixed number of runs is decided in
 * advance and the score shows only once they are done, so it isn't read off a few lucky answers. The Wilson interval
 * says how far the score can be trusted; it is kept for us, never shown to coaches.
 */

/** Complete runs before a twin's score is shown. With 60 answers its 95% interval is about ±10 points or less. */
export const RELIABLE_RUNS = 6;

const Z95 = 1.959964;

/**
 * Wilson score interval for k successes in n (Wilson 1927; recommended for small samples by Brown, Cai & DasGupta
 * 2001). Null when nothing is marked.
 */
export function wilson(k: number, n: number, z = Z95): { low: number; high: number } | null {
  if (n <= 0 || k < 0 || k > n) return null;
  const p = k / n;
  const z2 = z * z;
  const divider = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / divider;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / divider;
  // All or none liked: the interval reaches exactly 1 (or 0); floating point would land a hair short.
  return { low: k === 0 ? 0 : Math.max(0, centre - half), high: k === n ? 1 : Math.min(1, centre + half) };
}

export type TwinScore = {
  runsDone: number;
  target: number;
  reliable: boolean;
  answers: number;
  liked: number;
  /** Percent of answers that felt like the coach, once `reliable`; null before. */
  accuracy: number | null;
};

/** The score of a twin's coach runs by `method`: complete, whole runs only (a deleted visit can leave a run short). */
export async function twinScore(orgId: string, agentId: string, method: "cards"): Promise<TwinScore & { interval: { low: number; high: number } | null }> {
  const runs = await db.calibrationRun.findMany({
    where: { ...visibleRun(orgId), agentId, method, status: "complete", createdByRole: "coach" },
    select: { createdByUserId: true, answers: { select: { verdicts: { select: { judgeUserId: true, rating: true } } } } },
  });
  const whole = runs.filter((run) => run.answers.length === CARDS_PER_RUN);
  const marks = whole.flatMap((run) => run.answers.flatMap((answer) => answer.verdicts.filter((verdict) => verdict.judgeUserId === run.createdByUserId)));
  const liked = marks.filter((mark) => mark.rating === "like").length;
  const reliable = whole.length >= RELIABLE_RUNS;
  return {
    runsDone: whole.length,
    target: RELIABLE_RUNS,
    reliable,
    answers: marks.length,
    liked,
    accuracy: reliable && marks.length ? Math.round((liked / marks.length) * 100) : null,
    interval: wilson(liked, marks.length),
  };
}

/** What coaches see: everything but the interval. */
export const shownScore = (score: Awaited<ReturnType<typeof twinScore>>): TwinScore => ({
  runsDone: score.runsDone, target: score.target, reliable: score.reliable, answers: score.answers, liked: score.liked, accuracy: score.accuracy,
});
