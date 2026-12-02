import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TwinCalibrationOverviewPage } from "@/components/twin/twin-calibration-overview-page";
import { packSlots } from "@/lib/calibration/pack-slots";
import type { TwinOutputs } from "@/lib/twin/trpc";

type List = TwinOutputs["calibrations"]["list"];
type Pack = List["cards"][number];

const pack = (id: string, day: number, change: Partial<Pack> = {}): Pack => ({
  id, title: `Question ${id}`, at: `2026-12-0${day}T09:00:00.000Z`, open: false, marked: 10, total: 10, off: 2,
  complete: true, test: false, resumable: false, ...change,
});
const score = { runsDone: 2, target: 6, reliable: false, answers: 20, liked: 16, accuracy: null };
const list = (cards: Pack[], change: Partial<List> = {}): List => ({
  name: "Olga", face: { avatarUrl: null, person: null }, calibrations: [], cards, resume: null, score, paused: null, blocked: null, ...change,
});

test("pack slots: the coach's finished packs oldest first, then open ones, then empty up to six; tests and short packs apart", () => {
  const packs = [
    pack("team", 5, { test: true }),
    pack("open", 4, { open: true, complete: false, marked: 3 }),
    pack("short", 3, { complete: false, total: 7 }),
    pack("second", 2),
    pack("first", 1),
  ];
  const { slots, notCounted } = packSlots(packs, 6);
  expect(slots.map((slot) => [slot.number, slot.state, "pack" in slot ? slot.pack.id : null])).toEqual([
    [1, "done", "first"], [2, "done", "second"], [3, "open", "open"], [4, "empty", null], [5, "empty", null], [6, "empty", null],
  ]);
  expect(notCounted.map((one) => one.id)).toEqual(["team", "short"]);
});

test("pack slots: past six, each new pack takes the next number", () => {
  const packs = Array.from({ length: 7 }, (_, index) => pack(`p${index}`, index + 1));
  expect(packSlots(packs, 6).slots.map((slot) => [slot.number, slot.state])).toEqual(
    Array.from({ length: 7 }, (_, index) => [index + 1, "done"]),
  );
});

test("the overview shows six packs: done ones with results, the next with Start, the rest not started", () => {
  const html = renderToStaticMarkup(<TwinCalibrationOverviewPage id="olga" data={list([pack("second", 2), pack("first", 1)])} />);
  expect(html).toContain("Finish 6 packs of 10 questions to unlock your score.");
  expect(html.match(/Pack \d/g)).toEqual(["Pack 1", "Pack 2", "Pack 3", "Pack 4", "Pack 5", "Pack 6"]);
  expect(html.match(/8 of 10 felt like you/g)).toHaveLength(2);
  expect(html).toContain("Next · 10 questions");
  expect(html.match(/>Start</g)).toHaveLength(1);
  expect(html.match(/Not started/g)).toHaveLength(3);
  expect(html).not.toContain("Not counted");
});

test("the overview offers Continue on the coach's open pack instead of Start", () => {
  const open = pack("open", 3, { open: true, complete: false, marked: 4, off: 1, resumable: true });
  const html = renderToStaticMarkup(<TwinCalibrationOverviewPage id="olga" data={list([open, pack("first", 1)], { resume: { marked: 4, total: 10 } })} />);
  expect(html).toContain("In progress · 4 of 10 marked");
  expect(html).toContain(">Continue<");
  expect(html).not.toContain(">Start<");
  expect(html.match(/Not started/g)).toHaveLength(4);
});

test("the overview lists team tests apart, not in the six", () => {
  const html = renderToStaticMarkup(<TwinCalibrationOverviewPage id="olga" data={list([pack("team", 2, { test: true })], { score: { ...score, runsDone: 0 } })} />);
  expect(html).toContain("Not counted");
  expect(html).toContain("team test");
  expect(html.match(/Not started/g)).toHaveLength(5);
});
