/**
 * Calibration core: the coach's packs as numbered slots, for the studio (client-safe). The score counts the coach's
 * whole finished packs (score.ts), so those fill the slots first, oldest first, then the coach's packs still open. Empty
 * slots fill up to the target, so the six it takes are always shown; past six, each new pack takes the next number.
 * Team tests and packs left short (a deleted visit took answers) don't count: they are listed apart.
 */

type Pack = { id: string; at: string; open: boolean; complete: boolean; test: boolean };

export type PackSlot<P extends Pack> =
  | { number: number; state: "done"; pack: P }
  | { number: number; state: "open"; pack: P }
  | { number: number; state: "empty" };

export function packSlots<P extends Pack>(packs: P[], target: number) {
  const oldestFirst = [...packs].sort((a, b) => a.at.localeCompare(b.at));
  const done = oldestFirst.filter((pack) => !pack.test && pack.complete);
  const open = oldestFirst.filter((pack) => !pack.test && pack.open);
  const slots: PackSlot<P>[] = [
    ...done.map((pack, index) => ({ number: index + 1, state: "done" as const, pack })),
    ...open.map((pack, index) => ({ number: done.length + index + 1, state: "open" as const, pack })),
  ];
  for (let number = slots.length + 1; number <= target; number++) slots.push({ number, state: "empty" });
  const notCounted = packs.filter((pack) => pack.test || (!pack.open && !pack.complete));
  return { slots, notCounted };
}
