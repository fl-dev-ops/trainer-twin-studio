// Local only: Daniele's "Job interview: Guided" with an Engineering Manager persona, in the Demo org copy.
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";

const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-interview-guided";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [
  ["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/],
  ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/],
  ["S3_BUCKET", /^dutch-demo$/],
  ["CHROMA_URL", /^http:\/\/localhost:8000$/],
] as const) if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);

// The persona: role-based (Daniele: no fixed names), a sample voice from the global library, no photo yet.
const persona = await db.persona.upsert({
  where: { orgId_slug: { orgId: ORG, slug: "engineering-manager" } },
  create: { orgId: ORG, slug: "engineering-manager", name: "Engineering Manager", voiceId: "arthur-sample",
    data: { id: "engineering-manager", name: "Engineering Manager", role: "Hiring manager at an international tech company" } },
  update: {},
  select: { id: true, slug: true },
});

const brief = JSON.parse(await Bun.file(`${dir}/brief-v1.json`).text());
const stored = await publishRoleplayBrief(ORG, { personaSlug: persona.slug, brief });
const character = (await Bun.file(`${dir}/em-guided-character-v1.md`).text()).trim();
const updated = await db.agentPersona.updateMany({ where: { agent: { slug: stored.slug }, personaId: persona.id }, data: { character } });
// Optional CV before the call (standard card), a 6-minute cap so the ~5-minute interview can close itself.
const agent = await db.agent.findUniqueOrThrow({ where: { slug: stored.slug }, select: { data: true } });
const before = { preUpload: true, preUploadRequired: false, duringUpload: false, preScreenshare: false, autoShareReport: false, callMinutes: 6 };
await db.agent.update({ where: { slug: stored.slug }, data: { data: { ...(agent.data as object), before } } });
console.log({ slug: stored.slug, version: stored.version, persona: persona.slug, characterRows: updated.count, before });
process.exit(0);
