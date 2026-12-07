// Local only: both "Technical Presentation" role plays close in two turns: wrap up without a goodbye and wait for the learner's reply,
// then a short goodbye (the goodbye turn is the one that hangs up, so the learner gets to answer first). Friendly brief v3 + characters v3,
// Challenging brief v2 + characters v2. Call settings are kept. Run from web/: bun ../experiments/roleplay-realism/daniele-presentation/closing-v1.ts
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-presentation";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const plays = [
  { slug: "latencytest-technical-presentation-friendly", brief: "brief-friendly-v3.json", characters: [["senior-business-executive", "executive-friendly-character-v3.md"], ["client-business-stakeholder", "client-friendly-character-v3.md"]] },
  { slug: "latencytest-technical-presentation-challenging", brief: "brief-challenging-v2.json", characters: [["senior-business-executive", "executive-challenging-character-v2.md"], ["client-business-stakeholder", "client-challenging-character-v2.md"]] },
] as const;
for (const play of plays) {
  const prior = await db.agent.findUniqueOrThrow({ where: { slug: play.slug }, select: { data: true } });
  const before = (prior.data as any).before;
  const stored = await publishRoleplayBrief(ORG, { personaSlug: "senior-business-executive", brief: JSON.parse(await Bun.file(`${dir}/${play.brief}`).text()) });
  if (stored.slug !== play.slug) throw new Error(`published ${stored.slug}`);
  const after = await db.agent.findUniqueOrThrow({ where: { slug: play.slug }, select: { id: true, data: true } });
  if (before && JSON.stringify((after.data as any).before) !== JSON.stringify(before)) {
    await db.agent.update({ where: { id: after.id }, data: { data: { ...(after.data as object), before } } });
    console.log(play.slug, "call settings restored");
  }
  for (const [persona, file] of play.characters) {
    const character = (await Bun.file(`${dir}/${file}`).text()).trim();
    const r = await db.agentPersona.updateMany({ where: { agentId: after.id, persona: { slug: persona, orgId: ORG } }, data: { character } });
    console.log({ slug: play.slug, persona, file, rows: r.count });
  }
  const check = await db.agent.findUniqueOrThrow({ where: { slug: play.slug }, select: { data: true } });
  console.log({ slug: play.slug, version: stored.version, close: (check.data as any).roleplayBrief?.steps?.at(-1)?.what?.slice(0, 60), callMinutes: (check.data as any).before?.callMinutes });
}
process.exit(0);
