import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import type { Prisma } from "@/lib/generated/prisma/client";
import { sessionConfig } from "@/lib/calibration/config";
import { calibrationRefusals } from "@/lib/calibration/runs";

/**
 * Calibration core: answers. A reply is only ever written by the server, from the service that gave it, once. The
 * model runs outside any transaction: claim the answer, ask, then save under the same claim, so two tabs, a retry or a
 * lost response all end with the same saved reply.
 */

/** A claim older than this is a request that died: another may take it over. Longer than one reply can take. */
const CLAIM_MS = 90_000;

/** Not being asked now: never claimed, or the claim's request died. */
export const unclaimed = (): Prisma.CalibrationAnswerWhereInput => ({ OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(Date.now() - CLAIM_MS) } }] });

/**
 * The answer's reply: the saved one, or `ask`'s, kept if this caller still holds the claim. `ask` gets a conversation
 * id of its own per attempt, so a retry never shows the twin its question twice.
 */
export async function answerOnce(input: { answerId: string; sessionId: string; ask: (conversationId: string) => Promise<string> }) {
  const read = () => db.calibrationAnswer.findUniqueOrThrow({ where: { id: input.answerId }, select: { reply: true } });
  const claimToken = randomBytes(9).toString("base64url");
  const { count } = await db.calibrationAnswer.updateMany({
    where: { id: input.answerId, reply: null, ...unclaimed() },
    data: { claimToken, claimedAt: new Date() },
  });
  if (!count) {
    const { reply } = await read();
    if (reply === null) throw calibrationRefusals.busy();
    return reply;
  }
  const mine = { id: input.answerId, claimToken, reply: null };
  let reply: string;
  try {
    reply = await input.ask(`${input.answerId}-${claimToken}`);
  } catch (error) {
    await db.calibrationAnswer.updateMany({ where: mine, data: { claimToken: null, claimedAt: null } });
    console.error(`[calibration] ${input.answerId}: the twin did not answer:`, error instanceof Error ? error.message : error);
    throw calibrationRefusals.twinFailed();
  }
  const { config, fingerprint } = await sessionConfig(db, input.sessionId);
  const saved = await db.calibrationAnswer.updateMany({
    where: mine,
    data: { reply, sessionId: input.sessionId, config, fingerprint, answeredAt: new Date(), claimToken: null, claimedAt: null },
  });
  if (saved.count) return reply;
  // Another request took the claim over: the reply it saved is the answer.
  const current = await read();
  if (current.reply === null) throw calibrationRefusals.busy();
  return current.reply;
}
