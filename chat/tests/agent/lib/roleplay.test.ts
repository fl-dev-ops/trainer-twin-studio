import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { z } from "zod";
import { formatSessionSpec, type SessionSpecs } from "../../../agent/lib/brain";
import { recordedTone, roleplaySkill } from "../../../agent/lib/roleplay";
import scenarioExamples from "../../../agent/tools/scenario_examples";
import { endCallTool as endCall } from "../../../agent/tools/end_call";
import { clearSessionModeCache, isRoleplaySession, primeSessionMode, roleplayGuard } from "../../../agent/lib/session-mode-lookup";

// What web's role-play builder stores (lib/roleplay/skill.ts renderRoleplay), trimmed.
const SKILL = `---
name: wait-and-see-investor
description: "The wait-and-see investor: practise a call with a prospect."
---

# The wait-and-see investor

## Who you are on this call
You are the persona described in PERSONA.

## What is really going on
Inflation and taxes at home are eating into your savings.

## Reactions
### You get more guarded when the learner:
- Uses fake urgency, like "last units"
`;

const roleplayData = {
  name: "The wait-and-see investor",
  source: "roleplay-skill",
  skill: SKILL,
  scenario: {
    scenario: "wait-and-see-investor",
    trainer_role: "Prospect",
    learner_role: "Agent calling a wait-and-see investor",
    difficulty: "hard",
    steps: [{ id: "opening", name: "The client answers", trainer_moves: ["answer_call"], learner_moves: ["introduce"] }],
    roleplay: { clientName: "Daniel Hart", opening: "The market has basically stopped. I'll wait for prices to hit the bottom." },
  },
  after: { report: "roleplay", goals: ["Find out why they started looking"], rubric: [{ name: "Dated follow-up", points: 15 }] },
};

const base: SessionSpecs = {
  agentName: "The wait-and-see investor",
  agentSlug: "acme-wait-and-see-investor",
  agentVersion: 1,
  objective: "",
  personaName: "Rohan Mehta",
  personaSlug: "off-plan-lead-waiting-for-prices",
  personaBrief: "- Name: Rohan Mehta\n- Behaviour: Skeptical & Reserved",
  documents: [],
  learnerName: "Aisha",
  mode: "voice",
};

describe("client role play (kind ROLEPLAY with a SKILL.md)", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { clearSessionModeCache(); globalThis.fetch = originalFetch; });

  test("only ROLEPLAY agents with a skill are role plays; difficulty and opening come from scenario.json, never a client name", () => {
    assert.equal(roleplaySkill("TWIN", roleplayData), undefined);
    assert.equal(roleplaySkill("ROLEPLAY", { config: { interview: {} } }), undefined); // older interview role play
    assert.deepEqual(roleplaySkill("ROLEPLAY", roleplayData), {
      skill: SKILL,
      difficulty: "hard",
      learnerRole: "Agent calling a wait-and-see investor",
      opening: "The market has basically stopped. I'll wait for prices to hit the bottom.",
    });
    assert.equal(roleplaySkill("ROLEPLAY", { ...roleplayData, scenario: { ...roleplayData.scenario, difficulty: "weird" } })?.difficulty, "medium");
  });

  test("prompt: client mode with persona brief + SKILL.md + difficulty; never the goals or rubric", () => {
    const prompt = formatSessionSpec({ ...base, roleplay: roleplaySkill("ROLEPLAY", roleplayData) });
    assert.ok(prompt.startsWith("CLIENT ROLE-PLAY MODE"));
    // The persona's own name, whatever an older role play stored as its client name.
    assert.match(prompt, /You are Rohan Mehta, a CLIENT\. The person talking to you plays Agent calling a wait-and-see investor/);
    assert.doesNotMatch(prompt, /Daniel Hart/);
    assert.match(prompt, /- Behaviour: Skeptical & Reserved/);
    assert.match(prompt, /Your name is always Rohan Mehta; if the learner calls you by another name, correct them briefly and carry on\. The lines above are your defaults\. Where the role play below says something different for this call .*or how you talk\), the role play wins\./);
    assert.match(prompt, /<roleplay>\n---\nname: wait-and-see-investor[\s\S]*Inflation and taxes[\s\S]*<\/roleplay>/);
    assert.match(prompt, /# Difficulty: hard\nConfident and testing/);
    assert.match(prompt, /You start at guard level 3/);
    assert.match(prompt, /say exactly: "The market has basically stopped/);
    assert.match(prompt, /call end_call/);
    assert.match(prompt, /- Name: Aisha/);
    assert.doesNotMatch(prompt, /Find out why they started looking|Dated follow-up/);
    assert.doesNotMatch(prompt, /SCENARIO PLAYBOOK|TWIN —|session_plan\(/);
    // Chat mode wording.
    assert.match(formatSessionSpec({ ...base, mode: "chat", roleplay: roleplaySkill("ROLEPLAY", roleplayData) }), /This is a live chat/);
  });

  test("a persona's character for this role play is played and wins over the persona", () => {
    const character = "Investor, AED 1.5-2M, JVC. Open with: \"Ravi speaking.\"";
    const prompt = formatSessionSpec({ ...base, roleplay: { ...roleplaySkill("ROLEPLAY", roleplayData)!, character } });
    assert.match(prompt, /<character>\nInvestor, AED 1\.5-2M, JVC/);
    assert.match(prompt, /the character wins/);
    assert.match(prompt, /if your character gives an opening line/);
    // Without one, the role play still wins and nothing about a character is said.
    const plain = formatSessionSpec({ ...base, roleplay: roleplaySkill("ROLEPLAY", roleplayData) });
    assert.doesNotMatch(plain, /<character>/);
    assert.match(plain, /the role play wins/);
  });

  test("authored practice follows its full skill, roles and attachments without the sales wrapper", () => {
    const skill = "# Technical discussion\nAsk what a closure retains. Follow the candidate's answer with a concrete example. End after they explain the mechanism.";
    const data = { source: "scenario-ingest", skill, scenario: { trainer_role: "interviewer", learner_role: "candidate" }, after: { rubric: [{ name: "private scoring criterion", points: 100 }] } };
    const authored = roleplaySkill("ROLEPLAY", data);
    assert.deepEqual(authored?.authored, { actorRole: "interviewer" });
    const prompt = formatSessionSpec({ ...base, roleplay: authored, tools: { canvas: false, preview: true, codeEditor: false, choice: false }, documents: [{ id: "resume-1", name: "CV.pdf", kind: "pdf", mimeType: "application/pdf", size: 100 }] });
    assert.match(prompt, /You play interviewer\. The learner plays candidate/);
    assert.ok(prompt.includes(skill));
    assert.match(prompt, /resume-1/);
    assert.match(prompt, /scenario_examples/);
    assert.match(prompt, /end_call\(\{ outcome: "completed" \}\)/);
    assert.doesNotMatch(prompt, /a CLIENT|a salesperson|# Guard level|private scoring criterion|say exactly:/);
    // Speaking rules every authored practice gets, and opening an attached document before asking about it.
    assert.match(prompt, /Use tools silently\. Never announce what you are about to do/);
    assert.match(prompt, /Call the learner by the name in LEARNER DATA/);
    assert.match(prompt, /answer each of them/);
    assert.match(prompt, /open it on screen with surface open_pdf before your first question about it/);
    assert.match(prompt, /speech-to-text and are sometimes misheard/);
    const drawing = formatSessionSpec({ ...base, roleplay: authored, tools: { canvas: true, preview: false, codeEditor: false, choice: false } });
    assert.match(drawing, /look at it first \(read_canvas_scene\)/);
    assert.doesNotMatch(drawing, /surface open_pdf before your first question/);
    const withoutWorkspace = formatSessionSpec({ ...base, roleplay: authored });
    // No documents can reach the call: no read_document, no artifact list, and never ask for a file.
    assert.match(withoutWorkspace, /the learner cannot attach files in this call/);
    assert.doesNotMatch(withoutWorkspace, /ATTACHED ARTIFACTS/);
    assert.match(withoutWorkspace, /No workspace surfaces are enabled/);
    assert.doesNotMatch(withoutWorkspace, /surface open_pdf before|read_canvas_scene/);
    assert.equal(roleplaySkill("ROLEPLAY", { source: "scenario-ingest", skill: " " }), undefined);
  });

  test("an interviewer is warm and still probing; an authored buyer keeps the terse client manner", () => {
    const skill = "# Résumé round\nChallenge each claim.";
    const interviewer = formatSessionSpec({ ...base, roleplay: roleplaySkill("ROLEPLAY", { source: "scenario-ingest", skill, scenario: { trainer_role: "Interviewer", learner_role: "Candidate" } }) });
    assert.match(interviewer, /kind interviewer/);
    assert.match(interviewer, /"Sure, take your time\."/);
    assert.match(interviewer, /ask the same question again, shorter/);
    assert.doesNotMatch(interviewer, /Never praise or thank them/);
    assert.match(interviewer, /Open warmly: welcome them by name/);
    assert.match(interviewer, /brief "Good\." or "Wonderful\."/);
    assert.match(interviewer, /always begin with "That's okay\."/);
    assert.match(interviewer, /put it in your own words/);
    const buyer = formatSessionSpec({ ...base, roleplay: roleplaySkill("ROLEPLAY", { source: "scenario-ingest", skill, scenario: { trainer_role: "Buyer", learner_role: "Agent" } }) });
    assert.match(buyer, /Never praise or thank them/);
    assert.doesNotMatch(buyer, /kind interviewer/);
  });

  test("brief role plays: a buyer talks like a real caller and learns the name in the call; a leading AI goes by its role and waits out an unfinished turn", () => {
    const skill = "# Brief role play";
    const brief = (scenario: Record<string, unknown>) => roleplaySkill("ROLEPLAY", { source: "scenario-ingest", skill, scenario: { source: "brief", learner_role: "Candidate", ...scenario } });

    const buyer = formatSessionSpec({ ...base, roleplay: brief({ trainer_role: "Buyer" }) });
    assert.match(buyer, /usually one to three sentences/);
    assert.match(buyer, /You only know the learner's name if they say it/);
    assert.match(buyer, /correct them briefly/);
    assert.match(buyer, /never mention them, and don't apply them to meetings/);
    assert.doesNotMatch(buyer, /unfinished/);

    // A brief interviewer sets its own warmth (friendly or challenging), so it gets the leading default, not the interviewer manner.
    const leading = formatSessionSpec({ ...base, roleplay: brief({ trainer_role: "Interviewer", ai_leads: true }) });
    assert.match(leading, /Default: you lead\. Ask one question at a time/);
    assert.match(leading, /You go by your role\. If the learner seems to call you by a name/);
    assert.match(leading, /latest turn is unfinished/);
    assert.match(leading, /Call the learner by the name in LEARNER DATA/);
    assert.doesNotMatch(leading, /kind interviewer/);

    // ai_leads only counts on a brief; an ingested interview (Vasanth's) keeps the interviewer manner and the old name rules.
    const ingested = formatSessionSpec({ ...base, roleplay: roleplaySkill("ROLEPLAY", { source: "scenario-ingest", skill, scenario: { trainer_role: "Interviewer", ai_leads: true } }) });
    assert.match(ingested, /kind interviewer/);
    assert.match(ingested, /correct them briefly/);
    assert.doesNotMatch(ingested, /never mention them, and don't apply them/);
    assert.doesNotMatch(ingested, /latest turn is unfinished/);
  });

  test("a recorded persona without a role still lends its tone to a role play, never its hint or feedback habits", () => {
    const data = {
      name: "Asha",
      style: { tone: "Direct and instructive.", avoid: ["does not dismiss the candidate's ideas outright"], habits: ["provides hints when the candidate is struggling"] },
      calibration: { warmth_on_strong_answer: 0.8, patience_with_confusion: 0.9, firmness_on_weak_answer: 0.5 },
      language: { bridges: ["Got it.", "Wonderful."] },
      decision_preferences: { unknown: "narrow_hint" },
    };
    const tone = recordedTone(data);
    assert.ok(tone);
    assert.match(tone, /Tone: Direct and instructive\./);
    assert.match(tone, /does not dismiss the candidate's ideas outright/);
    assert.match(tone, /warmth on a strong answer high, patience when they are confused high, firmness on a weak answer medium/);
    assert.match(tone, /"Got it\.", "Wonderful\."/);
    assert.doesNotMatch(tone, /hint/);
    assert.equal(recordedTone({ name: "Plain" }), undefined);

    const roleplay = roleplaySkill("ROLEPLAY", { source: "scenario-ingest", skill: "# Résumé round", scenario: { trainer_role: "Interviewer", learner_role: "Candidate" } });
    const prompt = formatSessionSpec({ ...base, roleplay, personaName: "Asha", personaBrief: undefined, personaTone: tone });
    assert.match(prompt, /# Persona\n- Name: Asha\n- Tone: Direct and instructive\./);
    // A persona with a role keeps web's brief, which already carries the recorded style.
    assert.doesNotMatch(formatSessionSpec({ ...base, roleplay, personaTone: tone }), /- Tone:/);
  });

  test("example lookup takes identity from the session and leaves the default side to Studio", async () => {
    process.env.COPILOT_SERVICE_SECRET ??= "test-secret";
    const calls: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url, init) => {
      const body = init?.body;
      assert.ok(typeof body === "string");
      calls.push(JSON.parse(body));
      return Response.json({ examples: [] });
    }) as typeof fetch;
    const ctx = { session: { auth: { current: { principalType: "organization", principalId: "org1", attributes: { sessionId: "call1", agentSlug: "acme-authored" } } } } } as unknown as Parameters<NonNullable<typeof scenarioExamples.execute>>[1];
    await scenarioExamples.execute!({ situation: "candidate explains closures", limit: 3 }, ctx);
    assert.deepEqual(calls[0], { action: "searchScenarioItems", agentSlug: "acme-authored", query: "candidate explains closures", limit: 3, sessionId: "call1" });
    await scenarioExamples.execute!({ situation: "candidate explains closures", role: "learner", limit: 3 }, ctx);
    assert.equal(calls[1].role, "learner");
  });

  test("an authored practice can end as completed; sessions that are not role plays still cannot use end_call", async () => {
    process.env.COPILOT_SERVICE_SECRET ??= "test-secret";
    const calls: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url, init) => {
      const body = init?.body;
      assert.ok(typeof body === "string");
      calls.push(JSON.parse(body));
      return Response.json({});
    }) as typeof fetch;
    const ctx = { session: { auth: { current: { principalId: "org1", attributes: { sessionId: "call1", agentSlug: "acme-authored" } } } } } as unknown as Parameters<NonNullable<typeof endCall.execute>>[1];
    const schema = endCall.inputSchema;
    assert.ok(schema instanceof z.ZodType);
    assert.equal(schema.safeParse({ outcome: "completed" }).success, true);
    primeSessionMode("org1", "call1", "acme-authored", "roleplay-client");
    assert.deepEqual(await endCall.execute!({ outcome: "completed" }, ctx), {
      status: "ended",
      outcome: "completed",
      end_instructions: "Say one short goodbye in character if this reply has not already said goodbye. Otherwise say nothing.",
    });
    assert.deepEqual(calls, [{ action: "finishSession", sessionId: "call1", speak: true }]);
    primeSessionMode("org1", "call1", "acme-authored", "unavailable");
    assert.deepEqual(await endCall.execute!({ outcome: "completed" }, ctx), { disabled: true, reason: "end_call is only for skill-based role play. Other sessions end with finish_session." });
    assert.equal(calls.length, 1);
  });

  test("tool guard: trainer tools are disabled in role plays only (primed from the loaded context)", async () => {
    const ctx = (sessionId: string) => ({ session: { auth: { current: { principalId: "org1", attributes: { sessionId, agentSlug: "x" } } } } });
    primeSessionMode("org1", "rp", "x", "roleplay-client");
    primeSessionMode("org1", "tw", "x", "twin");
    assert.equal(await isRoleplaySession(ctx("rp")), true);
    assert.deepEqual(await roleplayGuard(ctx("rp")), { disabled: true, reason: "Not available in skill-based role play. Follow the role play and use its enabled tools." });
    assert.equal(await roleplayGuard(ctx("tw")), null);
    assert.equal(await isRoleplaySession({ session: { auth: { current: { principalId: "org1", attributes: {} } } } }), false);
  });
});

describe("ported interview (web/lib/interview-skill.ts): an authored skill where the AI is the interviewer", () => {
  const INTERVIEW = "---\nname: \"Impact Check\"\n---\n\n# Impact Check\n\n## Your role\n\nYou are the interviewer. The learner is the candidate.\n\n## Steps\n\n### `impact-validation` — Impact Validation\n\n**Interviewer goal:** Validate claims.\n";
  const ported = {
    name: "Impact Check (skill)", source: "scenario-ingest", skill: INTERVIEW,
    scenario: { scenario: "impact-check", trainer_role: "Interviewer", learner_role: "Candidate", steps: [{ id: "impact-validation", name: "Impact Validation", trainer_moves: [], learner_moves: [] }] },
    tools: { preview: true, codeEditor: false, canvas: false, choice: false },
  };

  test("runs as an authored role play: the AI plays the interviewer and follows the ported procedure", () => {
    const roleplay = roleplaySkill("ROLEPLAY", ported);
    assert.deepEqual(roleplay?.authored, { actorRole: "Interviewer" });
    assert.equal(roleplay?.learnerRole, "Candidate");
    const prompt = formatSessionSpec({ ...base, agentName: ported.name, roleplay, personaBrief: undefined, personaName: "Vasanth" });
    assert.match(prompt, /You play Interviewer\. The learner plays Candidate\./);
    assert.match(prompt, /You are the interviewer\. The learner is the candidate\./);
    assert.match(prompt, /Validate claims\./);
    assert.doesNotMatch(prompt, /CLIENT ROLE-PLAY MODE/);
    assert.doesNotMatch(prompt, /guard level/i);
  });

  test("the original no-skill interview keeps the interview mode", () => {
    assert.equal(roleplaySkill("ROLEPLAY", { name: "Impact Check", stages: [] }), undefined);
  });
});

describe("knowledge search switch", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { clearSessionModeCache(); globalThis.fetch = originalFetch; });

  test("knowledge tools run in twins; in a role play only when its Knowledge search is on", async () => {
    process.env.COPILOT_SERVICE_SECRET ??= "test-secret";
    const { knowledgeGuard } = await import("../../../agent/lib/session-mode-lookup");
    const ctx = (sessionId: string) => ({ session: { auth: { current: { principalId: "org1", attributes: { sessionId, agentSlug: "x" } } } } });
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const on = body.sessionId === "rp-on";
      return Response.json({ agent: { kind: "ROLEPLAY", data: { tools: { knowledge: on } } } });
    }) as typeof fetch;
    primeSessionMode("org1", "tw", "x", "twin");
    primeSessionMode("org1", "rp-on", "x", "roleplay-client");
    primeSessionMode("org1", "rp-off", "x", "roleplay-client");
    assert.equal(await knowledgeGuard(ctx("tw")), null);
    assert.equal(await knowledgeGuard(ctx("rp-on")), null);
    assert.deepEqual(await knowledgeGuard(ctx("rp-off")), { disabled: true, reason: "Not available in skill-based role play. Follow the role play and use its enabled tools." });
  });

  test("the authored prompt tells the AI to search before judging only when the switch is on", () => {
    const data = { source: "scenario-ingest", skill: "# Interview", scenario: { trainer_role: "Interviewer", learner_role: "Candidate" } };
    const tools = { canvas: false, codeEditor: false, preview: false, choice: false };
    const on = formatSessionSpec({ ...base, roleplay: roleplaySkill("ROLEPLAY", data), tools: { ...tools, knowledge: true } });
    const off = formatSessionSpec({ ...base, roleplay: roleplaySkill("ROLEPLAY", data), tools });
    assert.match(on, /Knowledge search: on\. Call search_knowledge before you judge/);
    assert.doesNotMatch(off, /search_knowledge/);
    assert.match(off, /Knowledge search: off/);
  });
});

describe("Settings and Tools tabs reach the prompt", () => {
  const tools = { canvas: false, codeEditor: false, preview: false, choice: false };
  const authored = roleplaySkill("ROLEPLAY", { source: "scenario-ingest", skill: "# Interview", scenario: { trainer_role: "Interviewer", learner_role: "Candidate" } });
  const client = roleplaySkill("ROLEPLAY", roleplayData);
  const doc = { id: "doc-1", name: "CV.pdf", kind: "pdf", mimeType: "application/pdf", size: 100 };

  test("screen share off: the AI is told never to ask for it; on: it is told how it sees the screen", () => {
    for (const roleplay of [authored, client]) {
      const off = formatSessionSpec({ ...base, roleplay, tools, call: { screenShare: false, preUpload: false, duringUpload: false } });
      assert.match(off, /screen sharing is off for this call\. Never ask the learner to share/);
      const on = formatSessionSpec({ ...base, roleplay, tools, call: { screenShare: true, preUpload: false, duringUpload: false } });
      assert.match(on, /the learner shares their whole screen/);
      assert.doesNotMatch(on, /screen sharing is off/);
    }
  });

  test("uploads: read_document and ATTACHED ARTIFACTS only when a document can reach the call", () => {
    for (const roleplay of [authored, client]) {
      const off = formatSessionSpec({ ...base, roleplay, tools, call: { screenShare: false, preUpload: false, duringUpload: false } });
      assert.doesNotMatch(off, /read_document|ATTACHED ARTIFACTS/);
      const before = formatSessionSpec({ ...base, roleplay, tools, documents: [doc], call: { screenShare: false, preUpload: true, duringUpload: false } });
      assert.match(before, /read_document/);
      assert.match(before, /ATTACHED ARTIFACTS\n- kind: pdf; id: "doc-1"/);
      const during = formatSessionSpec({ ...base, roleplay, tools, call: { screenShare: false, preUpload: false, duringUpload: true } });
      assert.match(during, /attach one during the call \(it arrives as \[ATTACHED <id>\]\)/);
    }
  });

  test("builder client: its tool list names exactly what is switched on", () => {
    const off = formatSessionSpec({ ...base, roleplay: client, tools });
    assert.match(off, /Call no tool except end_call \(to hang up, as above\), scenario_examples\. Every other tool/);
    const on = formatSessionSpec({ ...base, roleplay: client, tools: { ...tools, canvas: true, knowledge: true }, documents: [doc], call: { screenShare: false, preUpload: true, duringUpload: false } });
    assert.match(on, /scenario_examples, read_document, search_knowledge and read_knowledge_document, the workspace below\./);
    assert.match(on, /open_whiteboard/);
  });

  test("callSettings reads the Settings tab (before, or an older twin's twinSettings); missing is off", async () => {
    const { callSettings } = await import("../../../agent/lib/agent-tools");
    assert.deepEqual(callSettings({}), { screenShare: false, preUpload: false, duringUpload: false });
    assert.deepEqual(callSettings({ before: { preScreenshare: true, preUpload: true, duringUpload: true } }), { screenShare: true, preUpload: true, duringUpload: true });
    assert.deepEqual(callSettings({ twinSettings: { preScreenshare: true } }), { screenShare: true, preUpload: false, duringUpload: false });
    assert.deepEqual(callSettings({ before: { preScreenshare: "yes" } }).screenShare, false);
  });
});

describe("finish_session", () => {
  afterEach(() => clearSessionModeCache());
  test("is refused in a role play (role plays end with end_call)", async () => {
    const { executeWorkspaceTool } = await import("../../../agent/lib/workspace-tools");
    primeSessionMode("org1", "rp-finish", undefined, "roleplay-client");
    const ctx = { toolName: "finish_session", session: { auth: { initiator: { principalId: "org1" }, current: { principalId: "org1", attributes: { sessionId: "rp-finish" } } } } };
    assert.deepEqual(await executeWorkspaceTool({}, ctx), { disabled: true, reason: "Role plays end with end_call." });
  });
});
