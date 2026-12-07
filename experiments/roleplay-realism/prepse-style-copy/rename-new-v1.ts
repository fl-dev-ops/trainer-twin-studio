// Local only: "First call after the ad (Prepse-style test)" -> "First call after the ad (New)". Republishes the stored brief with only the
// title changed (saved as brief-v3.json); slug, characters and call settings are kept.
// Run from web/: bun ../experiments/roleplay-realism/prepse-style-copy/rename-new-v1.ts
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/prepse-style-copy";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const slug = "latencytest-first-call-prepse-style";
const prior = await db.agent.findUniqueOrThrow({ where: { slug }, select: { orgId: true, data: true, persona: { select: { slug: true } }, personas: { select: { personaId: true, character: true } } } });
if (prior.orgId !== ORG) throw new Error("wrong org");
const data = prior.data as any;
const brief = { ...data.roleplayBrief, title: "First call after the ad (New)" };
await Bun.write(`${dir}/brief-v3.json`, JSON.stringify(brief, null, 2) + "\n");
const stored = await publishRoleplayBrief(ORG, { personaSlug: prior.persona.slug, brief });
if (stored.slug !== slug) throw new Error(`published ${stored.slug}`);
const after = await db.agent.findUniqueOrThrow({ where: { slug }, select: { id: true, data: true, personas: { select: { personaId: true, character: true } } } });
if (data.before && JSON.stringify((after.data as any).before) !== JSON.stringify(data.before)) {
  await db.agent.update({ where: { id: after.id }, data: { data: { ...(after.data as object), before: data.before } } });
  console.log("call settings restored");
}
for (const p of prior.personas) {
  if (after.personas.find((q) => q.personaId === p.personaId)?.character !== p.character) {
    await db.agentPersona.updateMany({ where: { agentId: after.id, personaId: p.personaId }, data: { character: p.character } });
    console.log("character restored", p.personaId);
  }
}
const check = await db.agent.findUniqueOrThrow({ where: { slug }, select: { data: true } });
console.log({ slug, version: stored.version, title: (check.data as any).roleplayBrief?.title, personas: after.personas.length, before: (check.data as any).before ?? null });
process.exit(0);
