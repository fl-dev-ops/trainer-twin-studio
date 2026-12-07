// Local only: renames the interview to "Easy" (brief v2) and updates the character heading (character v2). Same role play.
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-interview-guided";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const brief = JSON.parse(await Bun.file(`${dir}/brief-v2.json`).text());
const stored = await publishRoleplayBrief(ORG, { personaSlug: "engineering-manager", brief });
if (stored.slug !== "latencytest-interview-guided") throw new Error(`published ${stored.slug}`);
const character = (await Bun.file(`${dir}/em-easy-character-v2.md`).text()).trim();
const r = await db.agentPersona.updateMany({ where: { agent: { slug: stored.slug }, persona: { slug: "engineering-manager", orgId: ORG } }, data: { character } });
console.log({ slug: stored.slug, version: stored.version, characterRows: r.count });
process.exit(0);
