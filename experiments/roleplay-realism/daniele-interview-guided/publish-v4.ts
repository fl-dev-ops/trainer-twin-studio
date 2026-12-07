// Local only: republish "Job Interview: Easy" (brief v3, picks up the new AI-leads rules), character v3 (one question in the
// opening), and the Engineering Manager's voice -> michael-sample (middle-aged American). Demo org copy only.
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-interview-guided";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const before = await db.persona.findUniqueOrThrow({ where: { orgId_slug: { orgId: ORG, slug: "engineering-manager" } }, select: { voiceId: true } });
await db.persona.update({ where: { orgId_slug: { orgId: ORG, slug: "engineering-manager" } }, data: { voiceId: "michael-sample" } });
const brief = JSON.parse(await Bun.file(`${dir}/brief-v3.json`).text());
const stored = await publishRoleplayBrief(ORG, { personaSlug: "engineering-manager", brief });
if (stored.slug !== "latencytest-interview-guided") throw new Error(`published ${stored.slug}`);
const character = (await Bun.file(`${dir}/em-easy-character-v3.md`).text()).trim();
const r = await db.agentPersona.updateMany({ where: { agent: { slug: stored.slug }, persona: { slug: "engineering-manager", orgId: ORG } }, data: { character } });
console.log({ slug: stored.slug, version: stored.version, characterRows: r.count, voice: `${before.voiceId} -> michael-sample` });
process.exit(0);
