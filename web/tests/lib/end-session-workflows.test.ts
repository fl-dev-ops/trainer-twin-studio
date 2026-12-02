import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as workflow from "workflow";
import { endRoleplaySession } from "@/workflows/end-roleplay-session";
import { endTwinSession } from "@/workflows/end-twin-session";
import * as calibration from "@/workflows/steps/calibration";
import * as roleplay from "@/workflows/steps/roleplay-session-report";
import * as session from "@/workflows/steps/session-end";
import * as twin from "@/workflows/steps/twin-session-report";

const calls: unknown[][] = [];
let kind: "twin" | "roleplay" | "session" | null = "twin";
let reads: ("ready" | "waiting" | "skip")[] = [];
let closeFails = false;
let chargeFails = false;
let failAt: "generate" | "store" | "score" | "save-voice-run" | null = null;
let calibrationReads: Awaited<ReturnType<typeof calibration.readCalibration>>[] = [];
const report = { summary: "Follow up this evening", generatedAt: "2026-12-02T09:00:00.000Z" };
const twinReport = { ...report, kind: "twin" as const, topics: [], questions: [] };
const roleplayReport = { ...report, kind: "roleplay" as const, summaryTags: [], keyMoments: [], focusNextTime: "Ask first" };
const spies: { mockRestore(): void }[] = [];
const step = (name: string) => async (...args: unknown[]) => {
  calls.push([name, ...args]);
  if ((name === "close" && closeFails) || (name === "charge" && chargeFails) || name === failAt) throw new Error(`${name} failed`);
};
const read = async (id: string) => {
  calls.push(["read", id]);
  return reads.shift() ?? "ready";
};
const generate = <T,>(value: T) => async (id: string) => {
  await step("generate")(id);
  return value;
};
const ending = [["close", "s1"], ["charge", "s1"], ["take", "s1"]];

beforeEach(() => {
  calls.length = 0; kind = "twin"; reads = []; calibrationReads = []; closeFails = false; chargeFails = false; failAt = null;
  spies.push(
    spyOn(workflow, "sleep").mockImplementation(step("sleep")),
    spyOn(session, "closeRoom").mockImplementation(step("close")),
    spyOn(session, "chargeCall").mockImplementation(step("charge")),
    spyOn(session, "writeSessionReport").mockImplementation(step("session-report")),
    spyOn(session, "takeReport").mockImplementation(async (id) => { calls.push(["take", id]); return kind; }),
    spyOn(twin, "readTwinSession").mockImplementation(read),
    spyOn(twin, "generateTwinReport").mockImplementation(generate(twinReport)),
    spyOn(twin, "storeTwinReport").mockImplementation(step("store")),
    spyOn(twin, "failTwinReport").mockImplementation(step("fail")),
    spyOn(roleplay, "readRoleplaySession").mockImplementation(read),
    spyOn(roleplay, "generateRoleplayReport").mockImplementation(generate(roleplayReport)),
    spyOn(roleplay, "storeRoleplayReport").mockImplementation(step("store")),
    spyOn(roleplay, "shareRoleplayReport").mockImplementation(step("share")),
    spyOn(roleplay, "failRoleplayReport").mockImplementation(step("fail")),
    spyOn(calibration, "readCalibration").mockImplementation(async (id) => {
      const state = calibrationReads.shift() ?? "none";
      if (state !== "none") calls.push(["calibration-read", id, state]);
      return state;
    }),
    spyOn(calibration, "scoreCalibration").mockImplementation(step("score")),
    spyOn(calibration, "saveVoiceRun").mockImplementation(step("save-voice-run")),
  );
});
afterEach(() => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
});

for (const [name, run, reportKind] of [["twin", endTwinSession, "twin"], ["roleplay", endRoleplaySession, "roleplay"]] as const) {
  const reporting = [
    ["read", "s1"], ["generate", "s1"], ["store", "s1", reportKind === "twin" ? twinReport : roleplayReport],
    ...(reportKind === "roleplay" ? [["share", "s1"]] : []),
  ];
  test(`${name}: closes, charges, claims, then generates and stores the report`, async () => {
    kind = reportKind;
    expect(await run("s1")).toEqual({ status: "ended", report: "completed" });
    expect(calls).toEqual([...ending, ...reporting]);
  });
  test(`${name}: no report claim means just close and charge`, async () => {
    kind = null;
    expect(await run("s1")).toEqual({ status: "ended" });
    expect(calls).toEqual(ending);
  });
  test(`${name}: exhausted closeRoom retries do not stop charging or reporting`, async () => {
    kind = reportKind;
    closeFails = true;
    expect(await run("s1")).toEqual({ status: "ended", report: "completed" });
    expect(calls).toEqual([...ending, ...reporting]);
  });
  test(`${name}: a charge failure propagates without claiming a report`, async () => {
    chargeFails = true;
    await expect(run("s1")).rejects.toThrow("charge failed");
    expect(calls).toEqual(ending.slice(0, 2));
  });
  test(`${name}: waits for the final transcript before generating`, async () => {
    kind = reportKind;
    reads = ["waiting", "waiting", "ready"];
    expect(await run("s1")).toEqual({ status: "ended", report: "completed" });
    expect(calls).toEqual([...ending, ["read", "s1"], ["sleep", "10s"], ["read", "s1"], ["sleep", "10s"], ...reporting]);
  });
  test(`${name}: after 12 ten-second waits it generates from the available transcript`, async () => {
    kind = reportKind;
    reads = Array(12).fill("waiting");
    expect(await run("s1")).toEqual({ status: "ended", report: "completed" });
    expect(calls).toEqual([...ending, ...Array.from({ length: 12 }, () => [["read", "s1"], ["sleep", "10s"]]).flat(), ...reporting.slice(1)]);
  });
  test(`${name}: ineligible input is marked failed/skipped and is not generated`, async () => {
    kind = reportKind;
    reads = ["skip"];
    expect(await run("s1")).toEqual({ status: "ended", report: "skipped" });
    expect(calls).toEqual([...ending, ["read", "s1"], ["fail", "s1"]]);
  });
  test.each(["generate", "store"] as const)(`${name}: %s failure marks the report failed and rethrows`, async (stage) => {
    kind = reportKind;
    failAt = stage;
    await expect(run("s1")).rejects.toThrow(`${stage} failed`);
    expect(calls).toEqual([...ending, ...reporting.slice(0, stage === "generate" ? 2 : 3), ["fail", "s1"]]);
  });
}

test("calibration waits for transcriptFinal, then scores without claiming or writing a learner report", async () => {
  calibrationReads = ["waiting", "waiting", "waiting", "ready"];
  expect(await endTwinSession("s1")).toEqual({ status: "ended", calibration: "scored" });
  expect(calls).toEqual([
    ["close", "s1"], ["charge", "s1"], ["calibration-read", "s1", "waiting"],
    ["calibration-read", "s1", "waiting"], ["sleep", "10s"],
    ["calibration-read", "s1", "waiting"], ["sleep", "10s"],
    ["calibration-read", "s1", "ready"], ["score", "s1"], ["save-voice-run", "s1"],
  ]);
});
test("calibration scores after at most 12 ten-second waits and never writes a twin report", async () => {
  calibrationReads = Array.from({ length: 13 }, () => "waiting");
  expect(await endTwinSession("s1")).toEqual({ status: "ended", calibration: "scored" });
  expect(calls).toEqual([
    ["close", "s1"], ["charge", "s1"], ["calibration-read", "s1", "waiting"],
    ...Array.from({ length: 12 }, () => [["calibration-read", "s1", "waiting"], ["sleep", "10s"]]).flat(),
    ["score", "s1"], ["save-voice-run", "s1"],
  ]);
});
test("calibration with a final transcript scores immediately even if room close fails", async () => {
  closeFails = true;
  calibrationReads = ["ready", "ready"];
  expect(await endTwinSession("s1")).toEqual({ status: "ended", calibration: "scored" });
  expect(calls).toEqual([["close", "s1"], ["charge", "s1"], ["calibration-read", "s1", "ready"], ["calibration-read", "s1", "ready"], ["score", "s1"], ["save-voice-run", "s1"]]);
});
test("calibration score failure propagates for workflow retry, never generating or failing a learner report", async () => {
  calibrationReads = ["ready", "ready"];
  failAt = "score";
  await expect(endTwinSession("s1")).rejects.toThrow("score failed");
  expect(calls).toEqual([["close", "s1"], ["charge", "s1"], ["calibration-read", "s1", "ready"], ["calibration-read", "s1", "ready"], ["score", "s1"]]);
});

test("a failed voice run save leaves the calibration end and score successful", async () => {
  calibrationReads = ["ready", "ready"];
  failAt = "save-voice-run";
  expect(await endTwinSession("s1")).toEqual({ status: "ended", calibration: "scored" });
  expect(calls).toEqual([
    ["close", "s1"], ["charge", "s1"], ["calibration-read", "s1", "ready"],
    ["calibration-read", "s1", "ready"], ["score", "s1"], ["save-voice-run", "s1"],
  ]);
});

test("a cards visit ends without waiting for a transcript, scoring, saving a voice run or claiming a report", async () => {
  calibrationReads = ["cards"];
  expect(await endTwinSession("s1")).toEqual({ status: "ended", calibration: "cards" });
  expect(calls).toEqual([["close", "s1"], ["charge", "s1"], ["calibration-read", "s1", "cards"]]);
});

test("v1 scenario completion writes its session report without transcript polling or roleplay scoring", async () => {
  kind = "session";
  expect(await endRoleplaySession("s1")).toEqual({ status: "ended", report: "completed" });
  expect(calls).toEqual([...ending, ["session-report", "s1"]]);
});
