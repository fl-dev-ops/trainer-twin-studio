/**
 * "What was off?" on a twin's answer. Each code points at the part of a skill its fix belongs in. Client-safe.
 */
export const OFF_REASONS = [
  { code: "advice", label: "The advice" },
  { code: "facts", label: "The facts" },
  { code: "style", label: "How it's said" },
  { code: "scope", label: "Should not answer this" },
] as const;

export type OffReason = (typeof OFF_REASONS)[number]["code"];
export const OFF_REASON_CODES = OFF_REASONS.map((reason) => reason.code) as [OffReason, ...OffReason[]];
export const offReasonLabel = (code: string) => OFF_REASONS.find((reason) => reason.code === code)?.label ?? code;
