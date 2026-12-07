// Local only. (1) Stage reworded so both personas can play it: Easy brief v4 and Hard brief v3. (2) Recruiter characters v2 (questions from the
// book, chapter 8.3) for Easy and Hard. (3) Engineering Manager Hard character v3 (speech-to-text check, one goodbye). Demo org only.
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const root = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const read = async (p: string) => (await Bun.file(`${root}/${p}`).text());
const setChar = async (agentSlug: string, persona: string, file: string) => {
  const r = await db.agentPersona.updateMany({ where: { agent: { slug: agentSlug }, persona: { slug: persona, orgId: ORG } }, data: { character: (await read(file)).trim() } });
  console.log({ agentSlug, persona, file, rows: r.count });
};
for (const [slug, file] of [["latencytest-interview-guided", "daniele-interview-guided/brief-v4.json"], ["latencytest-interview-hard", "daniele-interview-hard/brief-v3.json"]] as const) {
  const stored = await publishRoleplayBrief(ORG, { personaSlug: "engineering-manager", brief: JSON.parse(await read(file)) });
  if (stored.slug !== slug) throw new Error(`published ${stored.slug}, expected ${slug}`);
  console.log({ slug: stored.slug, version: stored.version });
}
await setChar("latencytest-interview-guided", "recruiter", "daniele-recruiter/recruiter-easy-character-v2.md");
await setChar("latencytest-interview-hard", "recruiter", "daniele-recruiter/recruiter-hard-character-v2.md");
await setChar("latencytest-interview-hard", "engineering-manager", "daniele-interview-hard/em-hard-character-v3.md");
process.exit(0);
