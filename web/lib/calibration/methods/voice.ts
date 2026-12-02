import { sessionConfig } from "@/lib/calibration/config";
import { completeRun, runRole } from "@/lib/calibration/runs";
import { saveVerdict } from "@/lib/calibration/verdicts";
import { withLock } from "@/lib/db";
import { orgPerson } from "@/lib/org-people";
import { isFeelsOffMessage } from "@/lib/twin/stats";

/**
 * Calibrating by voice: after the call, its marked replies become a run. The page says which reply was marked; the text
 * saved is the server's own record of that turn (TwinTurnEvidence), never the page's. Only replies the person marked
 * are kept: nothing is assumed about the rest. The call's own score (lib/twin/calibration-score.ts) is separate.
 */

export type VoiceTurn = { id: string; kind: string; heard: string; reply: string };
type Rating = { turnIndex: number; question: string | null; reply: string; rating: string };
export type VoiceAnswer = { turn: VoiceTurn; position: number; rating: "like" | "off"; question: string; correction: string | null; followsCorrection: boolean };

const comparable = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** A reply shorter than this says too little to be found inside another. */
const MIN_PARTIAL_CHARS = 20;

const nextTurn = (turns: VoiceTurn[], at: number) => turns.findIndex((turn, i) => i > at && turn.kind !== "inactivity_nudge");
/** "Feels off" was pressed right after this turn. */
const pressedAfter = (turns: VoiceTurn[], at: number) => turns[nextTurn(turns, at)]?.kind === "calibration_feedback";

/** What the coach said after "Feels off" on this turn: the learner turn after the feedback turn that follows it. */
function explanationAt(turns: VoiceTurn[], at: number): number | null {
  if (!pressedAfter(turns, at)) return null;
  const next = nextTurn(turns, at);
  // Pressed more than once, or left hanging: the first thing they then say is the explanation.
  const said = turns.findIndex((turn, i) => i > next && turn.kind !== "inactivity_nudge" && turn.kind !== "calibration_feedback");
  return said >= 0 && turns[said].kind === "learner" && !isFeelsOffMessage(turns[said].heard) ? said : null;
}

/**
 * The call's marks, each on the recorded turn it marked: same text, else one contains the other (the call may have
 * been interrupted). When several turns fit, its question or the pressed button must single one out: a mark that could be
 * on more than one turn, like one that fits none, is left out.
 */
export function voiceAnswers(turns: VoiceTurn[], ratings: Rating[]): VoiceAnswer[] {
  const keys = turns.map((turn) => comparable(turn.reply));
  const used = new Set<number>();
  const ordered = [...ratings].sort((a, b) => a.turnIndex - b.turnIndex);
  /** The one candidate, or the one the mark's question (then, for "off", the pressed button after it) singles out. */
  const only = (candidates: number[], rating: Rating) => {
    const asked = comparable(rating.question ?? "");
    const narrowed = [
      candidates,
      candidates.filter((i) => asked && comparable(turns[i].heard) === asked),
      candidates.filter((i) => rating.rating === "off" && pressedAfter(turns, i)),
    ];
    return narrowed.find((list) => list.length === 1)?.[0];
  };
  const matched = ordered.flatMap((rating) => {
    const key = comparable(rating.reply);
    if (!key) return [];
    const free = turns.flatMap((_, i) => (keys[i] && !used.has(i) ? [i] : []));
    const same = free.filter((i) => keys[i] === key);
    const partial = free.filter((i) => Math.min(keys[i].length, key.length) >= MIN_PARTIAL_CHARS && (keys[i].includes(key) || key.includes(keys[i])));
    const candidates = same.length ? same : partial;
    // Said the same thing several times and every time was marked: the marks are in call order.
    const everyOne = same.length > 0 && ordered.filter((other) => comparable(other.reply) === key).length === keys.filter((k) => k === key).length;
    const at = only(candidates, rating) ?? (everyOne ? same[0] : undefined);
    if (at === undefined) return [];
    used.add(at);
    return [{ at, rating }];
  }).sort((a, b) => a.at - b.at);
  const explained = matched.map(({ at, rating }) => (rating.rating === "off" ? explanationAt(turns, at) : null));
  const first = explained.filter((i) => i !== null).sort((a, b) => a! - b!)[0] ?? Infinity;
  return matched.map(({ at, rating }, i) => ({
    turn: turns[at],
    position: at,
    rating: rating.rating === "off" ? "off" : "like",
    question: turns[at].heard || rating.question || "",
    correction: explained[i] === null ? null : turns[explained[i]!].heard.trim() || null,
    followsCorrection: at >= first!,
  }));
}

const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Saves a finished call's marked replies as its run, once. Not a voice calibration, or nothing marked: does nothing. */
export async function captureVoiceRun(sessionId: string): Promise<string | null> {
  return withLock([`calibration-voice:${sessionId}`], async (tx) => {
    const visit = await tx.twinCalibration.findFirst({
      where: { sessionId, session: { mode: "voice", status: { in: ["completed", "abandoned"] }, deletedAt: null } },
      select: {
        id: true, runId: true, createdByUserId: true,
        ratings: { select: { turnIndex: true, question: true, reply: true, rating: true } },
        session: { select: { orgId: true, agentId: true } },
      },
    });
    if (!visit || visit.runId) return visit?.runId ?? null;
    const turns = (await tx.twinTurnEvidence.findMany({ where: { sessionId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, data: true } }))
      .map(({ id, data }) => ({ id, kind: text(record(data).inputKind), heard: text(record(data).heard), reply: text(record(data).reply) }))
      .filter((turn) => turn.kind !== "turn_lines");
    const answers = voiceAnswers(turns, visit.ratings);
    if (answers.length < visit.ratings.length) {
      console.warn(`[calibration] ${sessionId}: ${visit.ratings.length - answers.length} of ${visit.ratings.length} marks match no recorded reply`);
    }
    if (!answers.length) return null;
    const { orgId, agentId } = visit.session;
    const role = runRole((await orgPerson(orgId, { userId: visit.createdByUserId }, tx))?.role ?? "team");
    const run = await tx.calibrationRun.create({
      data: { orgId, agentId, createdByUserId: visit.createdByUserId, createdByRole: role, method: "voice" },
      select: { id: true },
    });
    await tx.twinCalibration.update({ where: { id: visit.id }, data: { runId: run.id } });
    const { config, fingerprint } = await sessionConfig(tx, sessionId);
    const now = new Date();
    for (const answer of answers) {
      const saved = await tx.calibrationAnswer.create({
        data: {
          runId: run.id, itemKey: answer.turn.id, position: answer.position, question: answer.question, reply: answer.turn.reply,
          sessionId, config, fingerprint, followsCorrection: answer.followsCorrection, answeredAt: now,
        },
        select: { id: true },
      });
      await saveVerdict(tx, {
        answerId: saved.id, judgeUserId: visit.createdByUserId, judgeRole: role,
        verdict: { rating: answer.rating, correction: answer.correction, correctionSource: "spoken" },
      });
    }
    await completeRun(run.id, tx);
    return run.id;
  });
}
