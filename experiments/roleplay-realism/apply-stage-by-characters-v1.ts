// Local only: the Daniele interview stages describe the flow only (Easy brief v5, Hard brief v5); the characters own the questions.
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const root = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const read = async (p: string) => (await Bun.file(`${root}/${p}`).text());
for (const [slug, file] of [["latencytest-interview-guided", "daniele-interview-guided/brief-v5.json"], ["latencytest-interview-hard", "daniele-interview-hard/brief-v5.json"]] as const) {
  const stored = await publishRoleplayBrief(ORG, { personaSlug: "engineering-manager", brief: JSON.parse(await read(file)) });
  if (stored.slug !== slug) throw new Error(`published ${stored.slug}, expected ${slug}`);
  console.log({ slug: stored.slug, version: stored.version });
}
for (const [agentSlug, persona, file] of [
  ["latencytest-interview-guided", "engineering-manager", "daniele-interview-guided/em-easy-character-v4.md"],
  ["latencytest-interview-guided", "recruiter", "daniele-recruiter/recruiter-easy-character-v3.md"],
  ["latencytest-interview-hard", "engineering-manager", "daniele-interview-hard/em-hard-character-v5.md"],
  ["latencytest-interview-hard", "recruiter", "daniele-recruiter/recruiter-hard-character-v5.md"],
] as const) {
  const r = await db.agentPersona.updateMany({ where: { agent: { slug: agentSlug }, persona: { slug: persona, orgId: ORG } }, data: { character: (await read(file)).trim() } });
  console.log({ agentSlug, persona, rows: r.count });
}
process.exit(0);
