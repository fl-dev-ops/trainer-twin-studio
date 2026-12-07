// Local only: republish "Technical Presentation: Friendly" with brief v2 (ai.leads on: interviewer-style talk, warm acknowledgements,
// help when stuck, "you go by your role"; the brief's own name override is dropped). Characters and call settings are checked after.
// Run from web/: bun ../experiments/roleplay-realism/daniele-presentation/publish-friendly-v2.ts
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-presentation";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const slug = "latencytest-technical-presentation-friendly";
const prior = await db.agent.findUniqueOrThrow({ where: { slug }, select: { data: true } });
const before = (prior.data as any).before;
const brief = JSON.parse(await Bun.file(`${dir}/brief-friendly-v2.json`).text());
const stored = await publishRoleplayBrief(ORG, { personaSlug: "senior-business-executive", brief });
if (stored.slug !== slug) throw new Error(`published ${stored.slug}`);
const after = await db.agent.findUniqueOrThrow({ where: { slug }, select: { id: true, data: true } });
if (before && JSON.stringify((after.data as any).before) !== JSON.stringify(before)) {
  await db.agent.update({ where: { id: after.id }, data: { data: { ...(after.data as object), before } } });
  console.log("call settings restored");
}
for (const [persona, file] of [["senior-business-executive", "executive-friendly-character-v1.md"], ["client-business-stakeholder", "client-friendly-character-v1.md"]] as const) {
  const character = (await Bun.file(`${dir}/${file}`).text()).trim();
  const r = await db.agentPersona.updateMany({ where: { agentId: after.id, persona: { slug: persona, orgId: ORG } }, data: { character } });
  console.log({ persona, file, rows: r.count });
}
const check = await db.agent.findUniqueOrThrow({ where: { slug }, select: { data: true } });
console.log({ slug, version: stored.version, leads: (check.data as any).roleplayBrief?.ai?.leads, before: (check.data as any).before });
process.exit(0);
