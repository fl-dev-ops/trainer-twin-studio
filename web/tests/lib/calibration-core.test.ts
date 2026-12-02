import { expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { configOf, fingerprintOf } from "@/lib/calibration/config";
import { voiceAnswers, type VoiceTurn } from "@/lib/calibration/methods/voice";
import { balancedSlots, interleaveBySkill, questionsFrom, topicKey, type QuestionSkill } from "@/lib/calibration/questions";
import { askTwin, replyFromStream } from "@/lib/calibration/twin-reply";
import { wilson } from "@/lib/calibration/score";
import { verdictFields } from "@/lib/calibration/verdicts";

const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const done = "data: [DONE]\n\n";

test("rejects a stream with an error chunk even after partial text and a terminator", () => {
  const error = 'data: {"error":{"code":"chat_turn_failed"}}\n\n';
  expect(() => replyFromStream(delta("A partial answer") + error + done)).toThrow();
});

test("rejects a cut-off stream with usable text and no terminator", () => {
  expect(() => replyFromStream(delta("First, ask about their timeline."))).toThrow();
});

test("rejects a complete stream with no non-whitespace text", () => {
  expect(() => replyFromStream(done)).toThrow();
  expect(() => replyFromStream(delta(" \n ") + done)).toThrow();
});

test("assembles text deltas in stream order", () => {
  const opening = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n';
  expect(replyFromStream(opening + delta("  Ask ") + delta("about the ") + delta("timeline.  ") + done))
    .toBe("Ask about the timeline.");
});

test("askTwin passes the reply's text on as it arrives, even split mid-line, and returns the checked reply", async () => {
  const stream = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' + delta("  Ask ") + delta("about the ") + delta("timeline.") + done;
  const pieces = [stream.slice(0, 70), stream.slice(70, 101), stream.slice(101)];
  const conversationId = "answer-claim";
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response(
    new ReadableStream({ start(controller) { for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece)); controller.close(); } }),
    { headers: { "x-trainertwin-conversation-id": conversationId } },
  ));
  const secret = process.env.COPILOT_SERVICE_SECRET;
  process.env.COPILOT_SERVICE_SECRET = "test-secret";
  try {
    const texts: string[] = [];
    const reply = await askTwin({ orgId: "org", sessionId: "session", agentSlug: "twin", conversationId, question: "When?" }, (text) => texts.push(text));
    expect({ texts, reply }).toEqual({ texts: ["  Ask ", "about the ", "timeline."], reply: "Ask about the timeline." });
  } finally {
    fetch.mockRestore();
    if (secret === undefined) delete process.env.COPILOT_SERVICE_SECRET;
    else process.env.COPILOT_SERVICE_SECRET = secret;
  }
});

test("a like carries no off reasons or correction", () => {
  expect(verdictFields({ rating: "like", reasons: ["facts"], correction: "Correct the date", correctionSource: "spoken" }))
    .toEqual({ rating: "like", reasons: [], correction: null, correctionSource: null });
});

test("an off verdict saves distinct reasons and the correction's source", () => {
  expect(verdictFields({ rating: "off", reasons: ["advice", "advice", "style"], correction: "  Ask before advising.  " }))
    .toEqual({ rating: "off", reasons: ["advice", "style"], correction: "Ask before advising.", correctionSource: "typed" });
  expect(verdictFields({ rating: "off", correction: "Here is what I'd say.", correctionSource: "spoken" }))
    .toEqual({ rating: "off", reasons: [], correction: "Here is what I'd say.", correctionSource: "spoken" });
  expect(verdictFields({ rating: "off", reasons: ["facts"], correction: " \n", correctionSource: "spoken" }))
    .toEqual({ rating: "off", reasons: ["facts"], correction: null, correctionSource: null });
});

const skill = (slug: string, name: string, situations: string[]): QuestionSkill => ({
  slug, name, situations, description: `${name} guide`, skill: `# ${name}`,
});
const followUp = skill("follow-up", "Follow-up", ["Opening", "Timing"]);
const pricing = skill("pricing", "Pricing", ["Opening", "Discount"]);

test("balances slots over skills and gives their least-asked situations priority", () => {
  const slots = balancedSlots([followUp, skill("empty", "Empty", []), pricing], 6, new Map([
    [topicKey("follow-up", "Opening"), 5],
    [topicKey("pricing", "Discount"), 3],
  ]));
  expect(slots.map(({ skill, topic }) => [skill.slug, topic])).toEqual([
    ["follow-up", "Timing"], ["pricing", "Opening"],
    ["follow-up", "Opening"], ["pricing", "Discount"],
    ["follow-up", "Timing"], ["pricing", "Opening"],
  ]);
  expect(balancedSlots([skill("empty", "Empty", [])], 10)).toEqual([]);
  expect(balancedSlots([followUp], 0)).toEqual([]);
});

test("interleaves saved questions by skill, preserving within-skill order and uneven tails", () => {
  const rows = [
    { skillSlug: "a", id: 1 }, { skillSlug: "a", id: 2 }, { skillSlug: "b", id: 3 },
    { skillSlug: "a", id: 4 }, { skillSlug: "c", id: 5 }, { skillSlug: "b", id: 6 },
  ];
  expect(interleaveBySkill(rows).map(({ id }) => id)).toEqual([1, 3, 5, 2, 6, 4]);
  expect(interleaveBySkill([])).toEqual([]);
});

test.each(["{", "null", '{"questions":{}}', '{"different":[]}'])("ignores malformed question payload %s", (payload) => {
  expect(questionsFrom(payload, balancedSlots([followUp], 1), [])).toEqual([]);
});

test("keeps one distinct question per valid slot even when two skills share a topic name", () => {
  const slots = balancedSlots([followUp, pricing], 3);
  const questions = [
    { slot: -1, text: "Should I send this on Monday?" },
    { slot: 3, text: "How much should I charge?" },
    { slot: 0.5, text: "What's a good follow-up?" },
    { slot: "0", text: "How should I begin this call?" },
    null, { slot: 0, text: "...?" },
    { slot: 0, text: "WHEN should I call again!" },
    { slot: 0, text: "  How do I start my   follow-up?  " },
    { slot: 0, text: "What should my opening say?" },
    { slot: 1, text: "How do I start my follow-up!" },
    { slot: 1, text: "How do I open a pricing conversation?" },
    { slot: 2, text: "How do I open a pricing conversation?" },
    { slot: 2, text: 123 },
  ];
  expect(questionsFrom(JSON.stringify({ questions }), slots, ["When should I call again?"])).toEqual([
    { skillSlug: "follow-up", skillName: "Follow-up", topic: "Opening", text: "How do I start my follow-up?" },
    { skillSlug: "pricing", skillName: "Pricing", topic: "Opening", text: "How do I open a pricing conversation?" },
  ]);
});

const session = {
  agentId: "twin-id",
  agentVersion: 5,
  personaSlug: "coach",
  personaVersion: 2,
  compiledSnapshot: { twinSkills: [{ slug: "follow-up", version: 3 }, { slug: "legacy", version: 7 }] },
  skillPins: [{ alias: "follow-up", skillVersionId: "follow-up-v3" }, { alias: "pin-only", skillVersionId: "pin-only-v4" }],
};

test("config records the started twin, persona, managed pins and legacy skill versions", () => {
  expect(configOf(session)).toEqual({
    agentId: "twin-id",
    agentVersion: 5,
    persona: { slug: "coach", version: 2 },
    skills: [
      { slug: "follow-up", version: 3, versionId: "follow-up-v3" },
      { slug: "legacy", version: 7, versionId: null },
      { slug: "pin-only", version: null, versionId: "pin-only-v4" },
    ],
  });
});

test("fingerprints are stable when top-level and nested object keys are reordered", () => {
  const config = configOf(session);
  const reordered = {
    skills: config.skills.map(({ slug, version, versionId }) => ({ versionId, version, slug })),
    persona: { version: config.persona.version, slug: config.persona.slug },
    agentVersion: config.agentVersion,
    agentId: config.agentId,
  };
  expect(fingerprintOf(config)).toBe(fingerprintOf(reordered));
});

test("any change to a pinned or legacy skill's version changes the fingerprint", () => {
  const config = configOf(session);
  for (const [index, skill] of config.skills.entries()) {
    const { version, versionId } = skill;
    if (version !== null) {
      const skills = config.skills.map((entry, i) => i === index ? { ...entry, version: version + 1 } : entry);
      expect(fingerprintOf({ ...config, skills })).not.toBe(fingerprintOf(config));
    }
    if (versionId !== null) {
      const skills = config.skills.map((entry, i) => i === index ? { ...entry, versionId: "new-version-id" } : entry);
      expect(fingerprintOf({ ...config, skills })).not.toBe(fingerprintOf(config));
    }
  }
});

const turn = (id: string, heard: string, reply: string, kind = "learner"): VoiceTurn => ({ id, kind, heard, reply });
const mark = (turnIndex: number, reply: string, rating: "like" | "off" = "like", question: string | null = "Page question") => ({
  turnIndex, reply, rating, question,
});
const feedback = (id: string) => turn(id, "Feels off (you marked the last reply)", "What should I have said?", "calibration_feedback");

test("matches normalized exact replies and retains recorded question and reply", () => {
  const recorded = turn("t1", "When should I call?", "Call tomorrow, around noon.");
  expect(voiceAnswers([recorded], [mark(0, "CALL tomorrow around noon!")])).toEqual([
    { turn: recorded, position: 0, question: recorded.heard, rating: "like", correction: null, followsCorrection: false },
  ]);
});

test("matches interrupted replies to recorded turns in either containment direction", () => {
  const first = turn("first", "How do I follow up?", "Ask whether they have time for a follow-up tomorrow afternoon.");
  const second = turn("second", "How do I handle price objections?", "Start by asking what they are comparing it to");
  const answers = voiceAnswers([first, second], [
    mark(0, "Ask whether they have time for a follow-up"),
    mark(4, "Start by asking what they are comparing it to and why."),
  ]);
  expect(answers.map(({ turn }) => turn)).toEqual([first, second]);
});

test("uses the feedback turn to match a single off mark to the second of two identical replies", () => {
  const first = turn("first", "Should I call now?", "Ask them first.");
  const second = turn("second", "Should I email the buyer?", "Ask them first.");
  const correction = turn("correction", "Send a short email with two options.", "I'll suggest two times.");
  expect(voiceAnswers([first, second, feedback("feedback"), correction], [mark(0, second.reply, "off", null)])).toEqual([
    { turn: second, position: 1, question: second.heard, rating: "off", correction: correction.heard, followsCorrection: false },
  ]);
});

test("uses the rated question to distinguish otherwise identical replies", () => {
  const first = turn("first", "Should I call now?", "Ask them first.");
  const second = turn("second", "Should I email the buyer?", "Ask them first.");
  expect(voiceAnswers([first, second], [mark(0, second.reply, "like", "SHOULD I email the buyer!")])).toEqual([
    { turn: second, position: 1, question: second.heard, rating: "like", correction: null, followsCorrection: false },
  ]);
});

test("omits a single like when the recorded question and reply both repeat", () => {
  const first = turn("first", "Should I call now?", "Ask them first.");
  const second = turn("second", first.heard, first.reply);
  expect(voiceAnswers([first, second], [mark(0, first.reply, "like", first.heard)])).toEqual([]);
});

test("assigns identical questions and replies to distinct turns in call order when both are marked", () => {
  const first = turn("first", "Should I call now?", "Ask them first.");
  const second = turn("second", first.heard, first.reply);
  const answers = voiceAnswers([first, second], [mark(7, second.reply, "like", second.heard), mark(2, first.reply, "off", first.heard)]);
  expect(answers.map(({ turn, position, rating }) => [turn.id, position, rating])).toEqual([
    ["first", 0, "off"], ["second", 1, "like"],
  ]);
});

test("omits a partial mark that fits multiple turns without a distinguishing question", () => {
  const partial = "Ask about the buyer's timing";
  const first = turn("first", "Should I call now?", `${partial} before you call.`);
  const second = turn("second", "Should I send a note?", `${partial} before you write.`);
  expect(voiceAnswers([first, second], [mark(0, partial, "like", null)])).toEqual([]);
});

test("omits unmatched marks and unmarked turns", () => {
  const recorded = turn("t1", "What should I ask?", "Ask about their timeline.");
  const unmarked = turn("t2", "And next?", "Offer two options.");
  const answers = voiceAnswers([recorded, unmarked], [mark(0, "This came only from the browser."), mark(1, recorded.reply)]);
  expect(answers.map(({ turn }) => turn.id)).toEqual(["t1"]);
});

test("does not partially match short replies but still matches them exactly", () => {
  const short = turn("short", "Should I follow up?", "Yes.");
  const long = turn("long", "How often?", "Yes, check in again after three business days.");
  expect(voiceAnswers([long], [mark(0, short.reply)])).toEqual([]);
  expect(voiceAnswers([short], [mark(0, long.reply)])).toEqual([]);
  expect(voiceAnswers([long, short], [mark(0, short.reply)]).map(({ turn }) => turn.id)).toEqual(["short"]);
});

test("extracts spoken correction across inactivity nudges and flags later answers", () => {
  const before = turn("before", "What do I ask?", "Ask about timing.");
  const off = turn("off", "How do I follow up?", "Keep calling.");
  const nudge = (id: string) => turn(id, "", "Are you still there?", "inactivity_nudge");
  const explanation = turn("explanation", "Offer two times and let them choose.", "I will offer them a choice.");
  const after = turn("after", "Can I call on Friday?", "Offer Friday and Monday.");
  const answers = voiceAnswers([before, off, nudge("before-feedback"), feedback("feedback"), nudge("after-feedback"), explanation, after], [
    mark(0, before.reply), mark(1, off.reply, "off"), mark(5, after.reply),
  ]);
  expect(answers.map(({ turn, correction, followsCorrection }) => [turn.id, correction, followsCorrection])).toEqual([
    ["before", null, false], ["off", explanation.heard, false], ["after", null, true],
  ]);
});

test("a repeated Feels off with no explanation is never itself a correction", () => {
  const off = turn("off", "How should I follow up?", "Keep calling.");
  const repeated = turn("repeated", " FEEL OFF!! ", "");
  const after = turn("after", "What about Friday?", "Offer two times.");
  const answers = voiceAnswers([off, feedback("feedback"), repeated, after], [mark(0, off.reply, "off"), mark(3, after.reply)]);
  expect(answers.map(({ correction, followsCorrection }) => [correction, followsCorrection])).toEqual([[null, false], [null, false]]);
});

test("captures the spoken correction after two consecutive Feels off feedback turns", () => {
  const off = turn("off", "How should I follow up?", "Keep calling.");
  const correction = turn("correction", "Offer two times and ask which works.", "I will offer two options.");
  const after = turn("after", "What about Friday?", "Offer Friday or Monday.");
  const answers = voiceAnswers([off, feedback("first"), feedback("second"), correction, after], [
    mark(0, off.reply, "off"), mark(4, after.reply),
  ]);
  expect(answers.map(({ correction, followsCorrection }) => [correction, followsCorrection])).toEqual([
    ["Offer two times and ask which works.", false], [null, true],
  ]);
});

test("an off mark with a feedback prompt and no spoken explanation carries no correction", () => {
  const off = turn("off", "How should I follow up?", "Keep calling.");
  expect(voiceAnswers([off, feedback("feedback")], [mark(0, off.reply, "off")])).toEqual([
    { turn: off, position: 0, question: off.heard, rating: "off", correction: null, followsCorrection: false },
  ]);
});

test("calibration core imports no method and calibration methods do not import each other", () => {
  const lib = resolve(import.meta.dir, "../../lib/calibration");
  const methods = join(lib, "methods");
  const files = readdirSync(lib, { recursive: true }).filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  expect(files).toContain(join("methods", "cards.ts"));
  expect(files).toContain(join("methods", "voice.ts"));

  const violations: string[] = [];
  for (const file of files) {
    const path = join(lib, file);
    const ast = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const insideMethods = file.startsWith(`methods${sep}`);
    const visit = (node: ts.Node) => {
      let specifier: ts.Node | undefined;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
      if (ts.isExternalModuleReference(node)) specifier = node.expression;
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(ast) === "require")) {
        specifier = node.arguments[0];
      }
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const target = specifier.text.startsWith("@/")
          ? resolve(lib, "../..", specifier.text.slice(2))
          : specifier.text.startsWith(".") ? resolve(dirname(path), specifier.text) : null;
        if (target) {
          const withinMethods = relative(methods, target);
          const isMethod = target === methods || (!withinMethods.startsWith(`..${sep}`) && withinMethods !== "..");
          const isSelf = path.replace(/\.[^.]+$/, "") === target.replace(/\.[^.]+$/, "");
          if (isMethod && (!insideMethods || !isSelf)) violations.push(`${file} -> ${specifier.text}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  expect(violations).toEqual([]);
});

test("wilson matches Newcombe's (1998) worked examples, and reaches the ends exactly", () => {
  for (const [k, n, low, high] of [[81, 263, 0.2553, 0.3662], [15, 148, 0.0624, 0.1605], [0, 20, 0, 0.1611], [1, 29, 0.0061, 0.1718]]) {
    const interval = wilson(k, n)!;
    expect(interval.low).toBeCloseTo(low, 4);
    expect(interval.high).toBeCloseTo(high, 4);
  }
  expect(wilson(10, 10)!.high).toBe(1);
  expect(wilson(0, 10)!.low).toBe(0);
  expect(wilson(0, 0)).toBeNull();
  expect(wilson(3, 2)).toBeNull();
});
