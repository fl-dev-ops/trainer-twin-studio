// Local only. Batch 1 on the Prepse-style copy: brief v2 (good outcome = agreed on the buyer's terms) + Adam's character v2.
// Touches only latencytest-first-call-prepse-style. Run from web/: bun ../experiments/roleplay-realism/prepse-style-copy/publish-v2.ts
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";

const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/prepse-style-copy";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
const SLUG = "latencytest-first-call-prepse-style";
for (const [key, ok] of [
  ["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/],
  ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/],
  ["S3_BUCKET", /^dutch-demo$/],
  ["CHROMA_URL", /^http:\/\/localhost:8000$/],
] as const) if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);

const brief = JSON.parse(await Bun.file(`${dir}/brief-v1.json`).text());
brief.ending.good = "You agree to a specific next step on your own terms (how long, when, what you get first, who joins) because the agent offered what would win you over.";
brief.ending.partial = "You ask for the numbers or options on WhatsApp first, with no call set.";
await Bun.write(`${dir}/brief-v2.json`, JSON.stringify(brief, null, 2));

const stored = await publishRoleplayBrief(ORG, { personaSlug: "adam-us-dentist", brief });
if (stored.slug !== SLUG) throw new Error(`published ${stored.slug}, expected ${SLUG}`);
const character = (await Bun.file(`${dir}/adam-character-v2.md`).text()).trim();
const updated = await db.agentPersona.updateMany({ where: { agent: { slug: SLUG }, persona: { slug: "adam-us-dentist", orgId: ORG } }, data: { character } });
console.log({ slug: stored.slug, version: stored.version, characterRows: updated.count });
process.exit(0);
