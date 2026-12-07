// Local only: both Daniele interviews close in two turns like the technical presentations: answer the last question and thank them without
// a goodbye, wait for their reply, then a short goodbye (the goodbye turn hangs up). Friendly brief v7, Challenging brief v7; characters
// Engineering Manager Friendly v5 / Challenging v6, Recruiter Friendly v4 / Challenging v6. Call settings are kept.
// Run from web/: bun ../experiments/roleplay-realism/apply-interview-closing-v1.ts
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const root = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const plays = [
  { slug: "latencytest-interview-guided", brief: "daniele-interview-guided/brief-v7.json", characters: [["engineering-manager", "daniele-interview-guided/em-easy-character-v5.md"], ["recruiter", "daniele-recruiter/recruiter-easy-character-v4.md"]] },
  { slug: "latencytest-interview-hard", brief: "daniele-interview-hard/brief-v7.json", characters: [["engineering-manager", "daniele-interview-hard/em-hard-character-v6.md"], ["recruiter", "daniele-recruiter/recruiter-hard-character-v6.md"]] },
] as const;
for (const play of plays) {
  const prior = await db.agent.findUniqueOrThrow({ where: { slug: play.slug }, select: { data: true } });
  const before = (prior.data as any).before;
  const stored = await publishRoleplayBrief(ORG, { personaSlug: "engineering-manager", brief: JSON.parse(await Bun.file(`${root}/${play.brief}`).text()) });
  if (stored.slug !== play.slug) throw new Error(`published ${stored.slug}`);
  const after = await db.agent.findUniqueOrThrow({ where: { slug: play.slug }, select: { id: true, data: true } });
  if (before && JSON.stringify((after.data as any).before) !== JSON.stringify(before)) {
    await db.agent.update({ where: { id: after.id }, data: { data: { ...(after.data as object), before } } });
    console.log(play.slug, "call settings restored");
  }
  for (const [persona, file] of play.characters) {
    const character = (await Bun.file(`${root}/${file}`).text()).trim();
    const r = await db.agentPersona.updateMany({ where: { agentId: after.id, persona: { slug: persona, orgId: ORG } }, data: { character } });
    console.log({ slug: play.slug, persona, file, rows: r.count });
  }
  const check = await db.agent.findUniqueOrThrow({ where: { slug: play.slug }, select: { data: true } });
  console.log({ slug: play.slug, version: stored.version, title: (check.data as any).roleplayBrief?.title, callMinutes: (check.data as any).before?.callMinutes });
}
process.exit(0);
