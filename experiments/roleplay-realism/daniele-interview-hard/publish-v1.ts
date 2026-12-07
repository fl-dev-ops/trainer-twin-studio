// Local only: Daniele's "Job Interview: Hard" with the Engineering Manager persona (the same persona as the Easy level), Demo org copy.
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-interview-hard";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const persona = await db.persona.findUniqueOrThrow({ where: { orgId_slug: { orgId: ORG, slug: "engineering-manager" } }, select: { id: true, slug: true } });
const brief = JSON.parse(await Bun.file(`${dir}/brief-v1.json`).text());
const stored = await publishRoleplayBrief(ORG, { personaSlug: persona.slug, brief });
const character = (await Bun.file(`${dir}/em-hard-character-v1.md`).text()).trim();
const r = await db.agentPersona.updateMany({ where: { agent: { slug: stored.slug }, personaId: persona.id }, data: { character } });
const agent = await db.agent.findUniqueOrThrow({ where: { slug: stored.slug }, select: { data: true } });
const before = { preUpload: true, preUploadRequired: false, duringUpload: false, preScreenshare: false, autoShareReport: false, callMinutes: 6 };
await db.agent.update({ where: { slug: stored.slug }, data: { data: { ...(agent.data as object), before } } });
console.log({ slug: stored.slug, version: stored.version, persona: persona.slug, characterRows: r.count, before });
process.exit(0);
