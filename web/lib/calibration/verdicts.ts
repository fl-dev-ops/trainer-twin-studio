import { refusals } from "@/lib/errors";
import type { Prisma } from "@/lib/generated/prisma/client";
import { OFF_REASON_CODES, type OffReason } from "@/lib/calibration/reasons";

/** Calibration core: one person's mark on one answer. The DB keeps it fixed once the run is complete. */

export type VerdictInput = {
  rating: "like" | "off";
  reasons?: OffReason[];
  correction?: string | null;
  correctionSource?: "typed" | "spoken";
};

export const MAX_CORRECTION_CHARS = 4000;

/** The verdict as saved. A "like" carries no reasons or correction. */
export function verdictFields(input: VerdictInput) {
  const off = input.rating === "off";
  const reasons = off ? OFF_REASON_CODES.filter((code) => input.reasons?.includes(code)) : [];
  const correction = off ? input.correction?.trim().slice(0, MAX_CORRECTION_CHARS) || null : null;
  return { rating: input.rating, reasons, correction, correctionSource: correction ? input.correctionSource ?? "typed" : null };
}

/** A card marked off says what was off: that is what its fix starts from. */
export function requireReason(input: VerdictInput) {
  if (input.rating === "off" && !input.reasons?.length) throw refusals.invalidInput("Pick what was off");
}

export async function saveVerdict(tx: Prisma.TransactionClient, input: { answerId: string; judgeUserId: string; judgeRole: string; verdict: VerdictInput }) {
  const fields = verdictFields(input.verdict);
  return tx.calibrationVerdict.upsert({
    where: { answerId_judgeUserId: { answerId: input.answerId, judgeUserId: input.judgeUserId } },
    create: { answerId: input.answerId, judgeUserId: input.judgeUserId, judgeRole: input.judgeRole, ...fields },
    update: fields,
  });
}
