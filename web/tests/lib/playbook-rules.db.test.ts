import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MAX_RULES_PER_KIND, verbatimRules } from "@/lib/twin/playbook-rules";
import * as model from "@/lib/report-model";
import { twinRouter } from "@/lib/twin/trpc";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";

/** Do's & Don'ts: one list per skill, picked only when asked, kept by the studio (specs/twins.md rule 10). */

const playbook = [
  "# How I decide",
  "I always ask what they compare it to before I defend the price.",
  "I ask one question back before giving advice.",
  "I never defend the price before I know the real objection.",
  "I never promise a result I can't stand behind.",
].join("\n");
const legacy = {
  source: "scenario-ingest",
  skill: playbook,
  scenario: { name: "Price objections", description: "Handle price pushback", steps: [{ id: "price", name: "Too expensive" }] },
};
const pick = {
  dos: [
    { original: "I always ask what they compare it to before I defend the price.", crisp: "Ask what they compare it to first" },
    { original: "I ask one question back before giving advice.", crisp: "Ask one question back before advising" },
    // Reworded: not in the playbook as written, so it is dropped.
    { original: "I always listen carefully to the client.", crisp: "Listen carefully to the client" },
  ],
  donts: [{ original: "I never defend the price before I know the real objection.", crisp: "Defend the price before knowing the objection" }],
};
const notFound = { cause: { code: "not_found", status: 404 } };

test("verbatimRules keeps only the playbook's own sentences, short lines and no repeats", () => {
  expect(verbatimRules([
    { original: "  - I ask one question back   before giving advice. ", crisp: "Ask one question back before advising." },
    { original: "I ask one question back before giving advice.", crisp: "Ask a question first" },
    { original: "I listen.", crisp: "Listen" },
    { original: "I never promise a result I can't stand behind.", crisp: "Promise " + "a ".repeat(20) + "result" },
    { original: "Something the coach never wrote down at all.", crisp: "Make things up" },
  ], playbook)).toEqual([{ text: "Ask one question back before advising", original: "I ask one question back before giving advice." }]);
  expect(verbatimRules("nonsense", playbook)).toEqual([]);
});

describe.skipIf(!localMinutesDb)("Do's & Don'ts (real PostgreSQL)", () => {
  let f: MinutesFixture;
  let other: MinutesFixture | null;
  let picked: unknown;
  let spies: { mockRestore(): void }[];

  beforeEach(async () => {
    f = minutesFixture();
    other = null;
    await f.create();
    await db.agent.update({ where: { id: f.twin.id }, data: { data: legacy } });
    picked = pick;
    spies = [spyOn(model, "callReportModel").mockImplementation(async () => JSON.stringify(picked))];
  });

  afterEach(async () => {
    for (const spy of spies) spy.mockRestore();
    await db.playbookRule.deleteMany({ where: { orgId: { in: [f.org.id, other?.org.id ?? ""] } } });
    await f.clean();
    await other?.clean();
  });

  const caller = (role: "admin" | "team" | "user" = "admin", fixture = f) => {
    const user = role === "admin" ? fixture.trainer : fixture.learner;
    return twinRouter.createCaller({ user: { ...user, role, orgId: fixture.org.id, orgSlug: fixture.org.slug } }).dosDonts;
  };
  const twin = () => ({ slug: f.twin.slug });
  const modelCalls = () => (model.callReportModel as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
  const topic = async () => (await caller().list(twin()))[0];
  const suggest = () => caller().suggest({ ...twin(), skillAgentId: f.twin.id });

  test("listing never picks: each skill starts empty and the model is not asked", async () => {
    expect(await caller().list(twin())).toEqual([{ skillAgentId: f.twin.id, name: "Price objections", dos: [], donts: [] }]);
    expect(modelCalls()).toBe(0);
    expect(await db.playbookRule.count({ where: { orgId: f.org.id } })).toBe(0);
  });

  test("Suggest adds the playbook's own sentences once; asking again adds nothing new", async () => {
    expect(await suggest()).toEqual({ added: 3 });
    const listed = await topic();
    expect(listed.dos.map((rule) => [rule.text, rule.source, rule.inPlaybook])).toEqual([
      ["Ask what they compare it to first", "playbook", true],
      ["Ask one question back before advising", "playbook", true],
    ]);
    expect(listed.donts).toEqual([expect.objectContaining({
      text: "Defend the price before knowing the objection", originalText: "I never defend the price before I know the real objection.", source: "playbook",
    })]);
    // The second suggestion is told what is already listed, and adds no repeats.
    expect(await suggest()).toEqual({ added: 0 });
    expect(JSON.stringify((model.callReportModel as unknown as { mock: { calls: unknown[][] } }).mock.calls[1][0])).toContain("I ask one question back before giving advice.");
    expect(await db.playbookRule.count({ where: { orgId: f.org.id } })).toBe(3);
  });

  test("two suggestions at once add each sentence once", async () => {
    const results = await Promise.all([suggest(), suggest()]);
    expect(results.map((result) => result.added).sort()).toEqual([0, 3]);
    expect(await db.playbookRule.count({ where: { orgId: f.org.id } })).toBe(3);
  });

  test("a removed playbook line is never suggested again, and Undo brings it back", async () => {
    await suggest();
    const [first] = (await topic()).dos;
    await caller().remove({ id: first.id });
    expect((await topic()).dos.map((rule) => rule.id)).not.toContain(first.id);
    expect(await suggest()).toEqual({ added: 0 });
    await caller().remove({ id: first.id, restore: true });
    expect((await topic()).dos[0].id).toBe(first.id);
  });

  test("add, edit and remove: who changed it, and the playbook's sentence kept beside an edit", async () => {
    await suggest();
    const [first] = (await topic()).dos;
    await caller("team").edit({ id: first.id, text: "  Ask what they compare it to,   always  " });
    await caller().add({ ...twin(), skillAgentId: f.twin.id, kind: "dont", text: "Talk over the client" });
    const listed = await topic();
    expect(listed.dos[0]).toMatchObject({ text: "Ask what they compare it to, always", source: "edited", editedBy: f.learner.name, originalText: first.originalText });
    expect(listed.donts.at(-1)).toMatchObject({ text: "Talk over the client", source: "added", originalText: null, inPlaybook: null, editedBy: f.trainer.name });
    // Worded as the playbook's sentence again, it is the playbook's line.
    await caller().edit({ id: first.id, text: first.originalText! });
    expect((await topic()).dos[0].source).toBe("playbook");
  });

  test("a line whose sentence was rewritten out of the playbook is flagged", async () => {
    await suggest();
    await db.agent.update({ where: { id: f.twin.id }, data: { data: { ...legacy, skill: playbook.replace("I ask one question back before giving advice.", "I ask two questions back.") } } });
    expect((await topic()).dos.map((rule) => rule.inPlaybook)).toEqual([true, false]);
  });

  test("refuses invalid_input for an empty or too long rule, and rules_full past the limit", async () => {
    await expect(caller().add({ ...twin(), skillAgentId: f.twin.id, kind: "do", text: "   " })).rejects.toMatchObject({ cause: { code: "invalid_input" } });
    await expect(caller().add({ ...twin(), skillAgentId: f.twin.id, kind: "do", text: "x".repeat(501) })).rejects.toMatchObject({ cause: { code: "invalid_input" } });
    for (let i = 0; i < MAX_RULES_PER_KIND; i++) await caller().add({ ...twin(), skillAgentId: f.twin.id, kind: "do", text: `Rule ${i}` });
    await expect(caller().add({ ...twin(), skillAgentId: f.twin.id, kind: "do", text: "One more" })).rejects.toMatchObject({ cause: { code: "rules_full", status: 409 } });
  });

  test("refuses rules_suggest_failed when the model fails, adding nothing", async () => {
    spies.push(spyOn(model, "callReportModel").mockRejectedValue(new model.ReportError("down")));
    await expect(suggest()).rejects.toMatchObject({ cause: { code: "rules_suggest_failed", status: 502 } });
    expect(await db.playbookRule.count({ where: { orgId: f.org.id } })).toBe(0);
  });

  test("studio only, and only this org's twins, skills and rules", async () => {
    await expect(caller("user").list(twin())).rejects.toMatchObject({ cause: { code: "studio_only" } });
    other = minutesFixture();
    await other.create();
    await suggest();
    const [first] = (await topic()).dos;
    // Another org can't see the twin, use its skill, or change its rules.
    await expect(caller("admin", other).list(twin())).rejects.toMatchObject(notFound);
    await expect(caller("admin", other).suggest({ slug: other.twin.slug, skillAgentId: f.twin.id })).rejects.toMatchObject(notFound);
    await expect(caller("admin", other).edit({ id: first.id, text: "Mine now" })).rejects.toMatchObject(notFound);
    await expect(caller("admin", other).remove({ id: first.id })).rejects.toMatchObject(notFound);
    // An archived twin is gone.
    await db.agent.update({ where: { id: f.twin.id }, data: { archivedAt: new Date() } });
    await expect(caller().list(twin())).rejects.toMatchObject(notFound);
  });

  test("the database keeps rules to their org's skills and to the shape a rule has", async () => {
    other = minutesFixture();
    await other.create();
    const base = { orgId: f.org.id, skillAgentId: f.twin.id, kind: "do", position: 0, text: "Ask first", originalText: null, source: "added" };
    const insert = async (change: Record<string, unknown>) => db.playbookRule.create({ data: { ...base, ...change } as never });
    await expect(insert({ skillAgentId: other.twin.id })).rejects.toThrow(/its own organization/);
    await expect(insert({ kind: "maybe" })).rejects.toThrow(/PlaybookRule_kind_check/);
    await expect(insert({ text: "  " })).rejects.toThrow(/PlaybookRule_text_check/);
    await expect(insert({ source: "playbook" })).rejects.toThrow(/PlaybookRule_source_check/);
    await expect(insert({ originalText: "A sentence" })).rejects.toThrow(/PlaybookRule_source_check/);
    await insert({ source: "playbook", originalText: "I ask first." });
    await expect(insert({ position: 1, source: "playbook", originalText: "i ask FIRST." })).rejects.toThrow(/PlaybookRule_original/);
  });

  test("deleting the user who changed a rule keeps the rule", async () => {
    await suggest();
    other = minutesFixture();
    await other.create();
    const [first] = (await topic()).dos;
    await db.playbookRule.update({ where: { id: first.id }, data: { editedByUserId: other.trainer.id } });
    await db.member.deleteMany({ where: { userId: other.trainer.id } });
    await db.user.delete({ where: { id: other.trainer.id } });
    expect(await db.playbookRule.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ text: first.text, editedByUserId: null });
  });
});
