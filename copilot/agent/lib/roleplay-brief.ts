import { z } from "zod";

// The role-play brief the copilot writes from a trainer's requirements. Same shape as web/lib/roleplay/brief.ts (the
// studio renders and checks it; a web contract test keeps the two in step). The descriptions are the writing guidance
// the model sees: write to the AI as "you". The brief is the stage, the same for every persona; who the AI is on it
// (facts, concerns, opening line, own lines, reactions) is each persona's character (roleplay_character_set).

const kebab = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "kebab-case").max(60);
const text = (max: number) => z.string().trim().min(1).max(max);
const lines = (max: number, each = 400) => z.array(text(each)).max(max);

export const roleplayBrief = z.object({
  id: kebab.describe("Stable id for this role play, kebab-case, e.g. \"first-call-after-ad\". Keep it when editing."),
  title: text(120).describe("Short title the trainer recognises."),
  summary: text(300).describe("One line: what this practice is, e.g. \"An agent calls back a property enquiry; you are the buyer.\""),
  learnerBrief: text(1000).describe("Shown to the learner before the call, written to them: who they are, the situation, the outcome to aim for, the time limit. Never the AI's hidden concerns or how it will react."),
  ai: z.object({
    role: text(80).describe("The AI's role in a few words: Buyer, Interviewer, Employee, Co-founder, Audience member."),
    leads: z.boolean().optional().describe("true when the AI leads the conversation and asks the questions (an interviewer, a stakeholder questioning a presentation); leave it out when the AI reacts to the learner (a buyer, a client, an employee)."),
    introducesAsAi: z.boolean().optional().describe("true only when the trainer requires the AI to say at the start that it is an AI simulator, not a real person."),
  }).strict(),
  learner: z.object({
    role: text(80).describe("Who the learner plays, e.g. Real estate agent, Candidate, Founder."),
    aim: text(600).describe("What the learner is trying to achieve in the call, written about them (\"They want to…\")."),
  }).strict(),
  situation: lines(15).min(1).describe("Bullets written to the AI: what triggered this conversation and the facts every persona shares. Never one persona's own facts (budget, family, motivation): those go in its character."),
  start: z.object({
    who: z.enum(["ai", "learner"]).describe("Who speaks first. The AI's first words are in each persona's character."),
    learnerFirst: text(300).optional().describe("What the learner does first, when they start, e.g. \"The agent asks: 'Is this something you could consider?'\""),
  }).strict(),
  steps: z.array(z.object({
    id: kebab.describe("kebab-case step id."),
    name: text(80),
    what: text(800).describe("What happens in this step and what you do, written to the AI. Include moments you bring in on purpose (\"Around the middle, say: …\")."),
    moveOnWhen: text(300).optional().describe("When to move to the next step."),
  }).strict()).min(2).max(6).describe("2 to 6 steps in order. A real conversation, not a checklist of questions."),
  ending: z.object({
    limit: text(200).optional().describe("Time or count limit, e.g. \"At most 4 minutes.\", \"After 3 questions.\""),
    good: text(400).describe("What a good ending looks like for every persona. What makes one person accept or decline belongs on that character."),
    partial: text(400).optional(),
    poor: text(400).optional(),
    endsEarlyWhen: lines(5).default([]).describe("Moments that end it early for every persona, e.g. \"the learner repeats the same move and does not listen\"."),
    exitLine: text(300).optional().describe("What every persona on this stage says when ending early or without a next step. If only some would say it, leave it off. A good ending closes naturally."),
  }).strict(),
  rules: lines(10).default([]).describe("Scenario-specific always/never rules only. Standard rules (stay in role, never coach, keep facts consistent, vary wording) are added automatically."),
  items: z.array(z.object({
    kind: z.enum(["example", "objection", "question", "concern"]),
    text: text(1000).describe("The line as the trainer wrote it. Never invent lines."),
    context: text(300).describe("When this line fits."),
    step: kebab.optional().describe("The step it belongs to, if any."),
    tags: z.array(kebab).max(5).default([]).describe("Optional topic labels for a line every persona may say. Do not use a tag to keep a line only some personas may say."),
  }).strict()).max(200).default([]).describe("Lines every persona on this stage may say, as the trainer wrote them: a question, objection, example or concern. Never invent lines. A line only some personas may say belongs on those characters, not here."),
  itemsGuide: text(600).optional().describe("Required with items: when to look up which kind, written to the AI."),
}).strict();
export type RoleplayBrief = z.infer<typeof roleplayBrief>;
