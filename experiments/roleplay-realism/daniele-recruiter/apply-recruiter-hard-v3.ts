// Local only: Hard stage v4 (evidence and curveball in the character's own words) + Recruiter Hard character v3 (book questions as the spine).
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const root = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const stored = await publishRoleplayBrief(ORG, { personaSlug: "engineering-manager", brief: JSON.parse(await Bun.file(`${root}/daniele-interview-hard/brief-v4.json`).text()) });
if (stored.slug !== "latencytest-interview-hard") throw new Error(`published ${stored.slug}`);
const character = (await Bun.file(`${root}/daniele-recruiter/recruiter-hard-character-v3.md`).text()).trim();
const r = await db.agentPersona.updateMany({ where: { agent: { slug: stored.slug }, persona: { slug: "recruiter", orgId: ORG } }, data: { character } });
console.log({ slug: stored.slug, version: stored.version, recruiterRows: r.count });
process.exit(0);
