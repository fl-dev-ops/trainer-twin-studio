import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { customTwinName, formatSessionSpec, isAllSkillsTwin, playbookSkillNames, twinDeclineLine, type SessionSpecs, type TwinPlaybook } from "../../../agent/lib/brain";

const playbook = (id: string, name: string): TwinPlaybook => ({ slug: `acme-${id}`, id, name, description: `${name} desc`, steps: [], skill: `# ${name}` });

describe("twin", () => {
  test("recognises the all-skills twin by kind, then provenance", () => {
    assert.equal(isAllSkillsTwin("TWIN", { source: "twin" }), true);
    assert.equal(isAllSkillsTwin("TWIN", { source: "scenario-ingest" }), false); // a skill twin
    assert.equal(isAllSkillsTwin("ROLEPLAY", { source: "twin" }), false); // kind decides the module
    assert.equal(isAllSkillsTwin(undefined, { source: "twin" }), false);
  });

  test("skill names are valid eve names and unique", () => {
    const names = playbookSkillNames([playbook("off-plan", "A"), playbook("off plan!", "B"), playbook("9-lives", "C"), playbook("off-plan", "D")]);
    assert.deepEqual(names, ["off-plan", "off-plan-", "lives", "off-plan-2"]);
    for (const name of names) assert.match(name, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
  });

  test("twin sessions get the twin block with a playbook list, not the interview spec", () => {
    const specs = {
      agentName: "Olga's twin", agentSlug: "acme-olga-twin", objective: "Answers questions", personaName: "Olga", personaSlug: "olga",
      mode: "voice", documents: [], phases: [], twin: { playbooks: [playbook("off-plan", "Off-plan coaching"), playbook("objections", "Objections")] },
    } as unknown as SessionSpecs;
    const prompt = formatSessionSpec(specs);
    assert.ok(prompt.startsWith("TWIN — OPERATING INSTRUCTIONS FOR THIS SESSION"));
    assert.ok(prompt.includes("You are Olga's twin"));
    assert.ok(prompt.includes("- `off-plan`: Off-plan coaching"));
    assert.ok(prompt.includes("- `objections`: Objections"));
    assert.ok(prompt.includes("There is no agenda, question quota or evidence grading."));
    assert.ok(prompt.includes("Do not call search_knowledge"));
    assert.ok(prompt.includes("comes to you with a real situation"));
    assert.ok(prompt.includes("the exact words to say to the person they are dealing with"));
    assert.ok(!/their client right now|mid-deal/.test(prompt), "no sales-only wording");
    assert.ok(prompt.includes("Do not offer practice or a role play"));
    assert.ok(!prompt.includes("Off-plan coaching desc"), "descriptions come from eve's skill announcement");
    assert.ok(!prompt.includes("INTERVIEW SETTINGS"));
  });
});

describe("a twin with its own name", () => {
  test("only the main twin, and only a name the trainer chose", () => {
    const main = (name: string) => ({ source: "twin", name });
    assert.equal(customTwinName("TWIN", main("Johnny"), "Daniele Ponzo"), "Johnny");
    assert.equal(customTwinName("TWIN", main("Olga Sinenko's twin"), "Olga Sinenko"), undefined); // the default name
    assert.equal(customTwinName("TWIN", main("Olga’s twin"), "Olga"), undefined);
    assert.equal(customTwinName("TWIN", main("Daniele Ponzo"), "Daniele Ponzo"), undefined);
    assert.equal(customTwinName("TWIN", { source: "twin-creator", name: "Clear messages" }, "Daniele Ponzo"), undefined); // a skill twin
    assert.equal(customTwinName("BOT", main("Home assistant"), "Daniele Ponzo"), undefined);
    assert.equal(customTwinName("TWIN", { source: "twin" }, "Daniele Ponzo"), undefined);
  });

  test("it introduces itself by its name and still advises as the trainer", () => {
    const specs = {
      agentName: "Johnny", agentSlug: "danielle-johnny-twin", objective: "Coach", personaName: "Daniele Ponzo", personaSlug: "johnny",
      mode: "voice", documents: [], phases: [], twin: { playbooks: [playbook("clear", "Clear messages")], inline: null, name: "Johnny" },
    } as unknown as SessionSpecs;
    const prompt = formatSessionSpec(specs);
    assert.ok(prompt.includes("You are Daniele Ponzo's twin"));
    assert.ok(prompt.includes(`say "I'm Johnny"`));
    assert.ok(prompt.includes("On [OPENING], introduce yourself as Johnny; never introduce yourself in a reply to the learner's message."));
    assert.ok(prompt.includes("please ask the real Daniele."));
    const unnamed = formatSessionSpec({ ...specs, twin: { ...specs.twin!, name: undefined } } as SessionSpecs);
    assert.ok(!unnamed.includes("Your name is"));
  });
});

describe("twin-creator skills", () => {
  const skillData = {
    source: "twin-creator",
    skill: "---\nname: off-plan-waiting\n---\n## Topic\nI help when a buyer waits for prices.",
    scenario: { skill: "off-plan-waiting", name: "Buyers who wait for prices", description: "When a buyer says they will wait", situations: [{ id: "buyer-waits", name: "The buyer waits" }] },
  };

  test("a single twin skill advises from its own topic: it is its only playbook, and never a scenario runner", async () => {
    const { twinSessionPlaybooks } = await import("../../../agent/lib/brain");
    const [own] = twinSessionPlaybooks({ slug: "olga-off-plan-waiting", kind: "TWIN", data: skillData }, undefined)!;
    assert.deepEqual(own, {
      slug: "olga-off-plan-waiting", id: "off-plan-waiting", name: "Buyers who wait for prices", description: "When a buyer says they will wait",
      steps: [{ id: "buyer-waits", name: "The buyer waits" }], skill: skillData.skill,
    });
    // Not a twin skill: a role play, an older scenario-ingest skill twin, or no agent.
    assert.equal(twinSessionPlaybooks({ kind: "ROLEPLAY", data: { ...skillData } }, undefined), undefined);
    assert.equal(twinSessionPlaybooks({ kind: "TWIN", data: { ...skillData, source: "scenario-ingest" } }, undefined), undefined);
    assert.equal(twinSessionPlaybooks(null, undefined), undefined);
    // The all-skills twin keeps every playbook web sends.
    assert.deepEqual(twinSessionPlaybooks({ kind: "TWIN", data: { source: "twin" } }, [own]), [own]);
  });

  test("the twin prompt treats playbooks as judgment on a topic, not as a role play", () => {
    const prompt = formatSessionSpec({
      agentName: "Buyers who wait", agentSlug: "olga-off-plan-waiting", objective: "x", personaName: "Olga", personaSlug: "olga",
      mode: "voice", documents: [], phases: [], twin: { playbooks: [playbook("off-plan-waiting", "Buyers who wait for prices")] },
    } as unknown as SessionSpecs);
    assert.ok(prompt.startsWith("TWIN — OPERATING INSTRUCTIONS FOR THIS SESSION"));
    assert.ok(prompt.includes("This is not a lesson, not an interview and not a role play."));
    assert.ok(prompt.includes("A playbook holds your knowledge, decisions, patterns and approach on one topic"));
  });
});

describe("twin boundary", () => {
  const specs = (playbooks: TwinPlaybook[]) => ({
    agentName: "Olga's twin", agentSlug: "acme-olga-twin", objective: "x", personaName: "Olga Sinenko", personaSlug: "olga",
    mode: "voice", documents: [], phases: [], twin: { playbooks },
  }) as unknown as SessionSpecs;

  test("outside its playbooks the twin says exactly one line, with the trainer's first name", () => {
    assert.equal(twinDeclineLine("Olga Sinenko"), "I can't answer this question, please ask the real Olga.");
    assert.equal(twinDeclineLine("Vasanth"), "I can't answer this question, please ask the real Vasanth.");
    const prompt = formatSessionSpec(specs([playbook("objections", "Objections")]));
    assert.ok(prompt.includes('Say exactly: "I can\'t answer this question, please ask the real Olga."'));
    assert.ok(prompt.includes("do not advise from general knowledge"));
    assert.ok(prompt.includes("name only your playbooks' topics"));
    assert.ok(!prompt.includes("give only advice you are sure of"));
  });

  test("with no playbooks yet, every request for advice gets the line", () => {
    const prompt = formatSessionSpec(specs([]));
    assert.ok(prompt.includes('- None yet. To any request for advice, say exactly: "I can\'t answer this question, please ask the real Olga."'));
  });
});
