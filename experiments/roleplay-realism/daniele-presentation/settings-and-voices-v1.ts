// Local only. (1) "Technical Presentation: Friendly" gets the same call settings as "Job Interview: Easy" (screen share off, one optional
// upload, 6 minute cap): without a `before` block a role play asks the learner to share the whole screen. (2) Voices: Senior Business
// Executive arthur -> michael-sample (arthur was already replaced for the Engineering Manager), Client / Business Stakeholder
// charlotte -> jessica-sample. Run from web/: bun ../experiments/roleplay-realism/daniele-presentation/settings-and-voices-v1.ts
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
if (!/@localhost:5432\/trainertwin_prod_copy/.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL is not local; refusing");
const source = await db.agent.findUniqueOrThrow({ where: { slug: "latencytest-interview-guided" }, select: { orgId: true, data: true } });
const target = await db.agent.findUniqueOrThrow({ where: { slug: "latencytest-technical-presentation-friendly" }, select: { id: true, orgId: true, data: true } });
if (source.orgId !== ORG || target.orgId !== ORG) throw new Error("wrong org");
const before = (source.data as any).before;
if (!before) throw new Error("the interview has no before settings");
await db.agent.update({ where: { id: target.id }, data: { data: { ...(target.data as object), before } } });
console.log({ before });
for (const [slug, voiceId] of [["senior-business-executive", "michael-sample"], ["client-business-stakeholder", "jessica-sample"]] as const) {
  const r = await db.persona.update({ where: { orgId_slug: { orgId: ORG, slug } }, data: { voiceId }, select: { slug: true, voiceId: true } });
  console.log(r);
}
process.exit(0);
