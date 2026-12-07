// Local only: creates "Technical Presentation: Friendly" in the Demo org with two personas (Senior Business Executive, voice arthur;
// Client / Business Stakeholder, voice charlotte), each with a character. Stage and characters follow Daniele's build sheet (Scenario 2,
// Personas P3 and P4, Guided column) and chapter 6 of his book. Run from web/: bun ../experiments/roleplay-realism/daniele-presentation/publish-friendly-v1.ts
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-presentation";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);

const personas = [
  { slug: "senior-business-executive", name: "Senior Business Executive", voiceId: "arthur-sample", role: "Senior business executive without a technical background", file: "executive-friendly-character-v1.md" },
  { slug: "client-business-stakeholder", name: "Client / Business Stakeholder", voiceId: "charlotte-sample", role: "Client or business stakeholder without a technical background", file: "client-friendly-character-v1.md" },
];
const rows = [];
for (const p of personas) {
  rows.push(await db.persona.upsert({
    where: { orgId_slug: { orgId: ORG, slug: p.slug } },
    create: { orgId: ORG, slug: p.slug, name: p.name, voiceId: p.voiceId, data: { id: p.slug, name: p.name, role: p.role } },
    update: {},
    select: { id: true },
  }));
}

const brief = JSON.parse(await Bun.file(`${dir}/brief-friendly-v1.json`).text());
const stored = await publishRoleplayBrief(ORG, { personaSlug: personas[0].slug, brief });
if (stored.slug !== "latencytest-technical-presentation-friendly") throw new Error(`published ${stored.slug}`);
const agent = await db.agent.findUniqueOrThrow({ where: { slug: stored.slug }, select: { id: true, orgId: true } });
if (agent.orgId !== ORG) throw new Error("wrong org");

for (const [i, p] of personas.entries()) {
  const character = (await Bun.file(`${dir}/${p.file}`).text()).trim();
  const existing = await db.agentPersona.findUnique({ where: { agentId_personaId: { agentId: agent.id, personaId: rows[i].id } }, select: { position: true } });
  const last = await db.agentPersona.findFirst({ where: { agentId: agent.id }, orderBy: { position: "desc" }, select: { position: true } });
  const row = await db.agentPersona.upsert({
    where: { agentId_personaId: { agentId: agent.id, personaId: rows[i].id } },
    create: { agentId: agent.id, personaId: rows[i].id, position: (last?.position ?? 0) + 1, active: true, character },
    update: { active: true, character },
  });
  console.log({ slug: stored.slug, persona: p.slug, position: existing?.position ?? row.position, characterChars: character.length });
}
console.log({ slug: stored.slug, version: stored.version });
process.exit(0);
