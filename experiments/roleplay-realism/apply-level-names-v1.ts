// Local only: the two Daniele interviews take the same level names as the technical presentation. "Job Interview: Easy" -> "Job Interview:
// Friendly" (brief v6), "Job Interview: Hard" -> "Job Interview: Challenging" (brief v6; learner brief "harder version" -> "challenging
// version"). Slugs, characters and call settings stay as they are. Run from web/: bun ../experiments/roleplay-realism/apply-level-names-v1.ts
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const root = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
for (const [slug, file] of [["latencytest-interview-guided", "daniele-interview-guided/brief-v6.json"], ["latencytest-interview-hard", "daniele-interview-hard/brief-v6.json"]] as const) {
  const prior = await db.agent.findUniqueOrThrow({ where: { slug }, select: { id: true, data: true, personas: { select: { personaId: true, character: true } } } });
  const before = (prior.data as any).before;
  const stored = await publishRoleplayBrief(ORG, { personaSlug: "engineering-manager", brief: JSON.parse(await Bun.file(`${root}/${file}`).text()) });
  if (stored.slug !== slug) throw new Error(`published ${stored.slug}, expected ${slug}`);
  const after = await db.agent.findUniqueOrThrow({ where: { slug }, select: { id: true, data: true, personas: { select: { personaId: true, character: true } } } });
  if (before && JSON.stringify((after.data as any).before) !== JSON.stringify(before)) {
    await db.agent.update({ where: { id: after.id }, data: { data: { ...(after.data as object), before } } });
    console.log(slug, "call settings restored");
  }
  for (const p of prior.personas) {
    const now = after.personas.find((q) => q.personaId === p.personaId);
    if (now?.character !== p.character) {
      await db.agentPersona.updateMany({ where: { agentId: after.id, personaId: p.personaId }, data: { character: p.character } });
      console.log(slug, "character restored", p.personaId);
    }
  }
  const check = await db.agent.findUniqueOrThrow({ where: { slug }, select: { name: true, data: true } });
  console.log({ slug, version: stored.version, title: (check.data as any).roleplayBrief?.title, callMinutes: (check.data as any).before?.callMinutes, personas: after.personas.length });
}
process.exit(0);
