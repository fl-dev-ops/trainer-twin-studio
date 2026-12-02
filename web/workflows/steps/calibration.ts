import { db } from "@/lib/db";
import { captureVoiceRun } from "@/lib/calibration/methods/voice";
import { scoreCalibrationOnce } from "@/lib/twin/calibration-score";

/**
 * Calibration steps of the end-twin-session workflow (../end-twin-session.ts; specs/practice.md rule 14).
 */

/** "none": not a calibration; "cards": a text visit, nothing to do; "waiting": the agent's final transcript has not arrived; "ready": score it. */
export async function readCalibration(sessionId: string): Promise<"none" | "cards" | "waiting" | "ready"> {
  "use step";
  const row = await db.interviewSession.findUnique({ where: { id: sessionId }, select: { mode: true, evidence: true, twinCalibration: { select: { id: true } } } });
  if (!row?.twinCalibration) return "none";
  // A cards visit is text: no call transcript to wait for, and nothing to score (its cards are marked one by one).
  if (row.mode === "chat") return "cards";
  const evidence = row.evidence && typeof row.evidence === "object" ? (row.evidence as Record<string, unknown>) : {};
  return evidence.transcriptFinal === true ? "ready" : "waiting";
}

/** Scores it once; Jev failing throws, and the step is retried. */
export async function scoreCalibration(sessionId: string): Promise<void> {
  "use step";
  await scoreCalibrationOnce(sessionId);
}
scoreCalibration.maxRetries = 3;

/** Saves the call's marked replies as a calibration run (lib/calibration), once. */
export async function saveVoiceRun(sessionId: string): Promise<void> {
  "use step";
  await captureVoiceRun(sessionId);
}
saveVoiceRun.maxRetries = 3;
