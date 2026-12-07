// Local only: creates "Technical Presentation: Challenging" in the Demo org with the same two personas as Friendly (Senior Business
// Executive, Client / Business Stakeholder), each with a Challenging character (sheet's Stretch column + book ch. 6), and the same call
// settings as "Job Interview: Hard". Run from web/: bun ../experiments/roleplay-realism/daniele-presentation/publish-challenging-v1.ts
import { publishRoleplayBrief } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/scenario-ingest.ts";
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-presentation";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [key, ok] of [["DATABASE_URL", /@localhost:5432\/trainertwin_prod_copy/], ["AWS_ENDPOINT_URL_S3", /^http:\/\/127\.0\.0\.1:9100$/], ["S3_BUCKET", /^dutch-demo$/], ["CHROMA_URL", /^http:\/\/localhost:8000$/]] as const)
  if (!ok.test(process.env[key] ?? "")) throw new Error(`${key} is not local; refusing`);
const slug = "latencytest-technical-presentation-challenging";

const brief = JSON.parse(await Bun.file(`${dir}/brief-challenging-v1.json`).text());
const stored = await publishRoleplayBrief(ORG, { personaSlug: "senior-business-executive", brief });
if (stored.slug !== slug) throw new Error(`published ${stored.slug}`);
const agent = await db.agent.findUniqueOrThrow({ where: { slug }, select: { id: true, orgId: true, data: true } });
if (agent.orgId !== ORG) throw new Error("wrong org");

const source = await db.agent.findUniqueOrThrow({ where: { slug: "latencytest-interview-hard" }, select: { orgId: true, data: true } });
const before = (source.data as any).before;
if (source.orgId !== ORG || !before) throw new Error("no call settings to copy");
await db.agent.update({ where: { id: agent.id }, data: { data: { ...(agent.data as object), before } } });

for (const [persona, file] of [["senior-business-executive", "executive-challenging-character-v1.md"], ["client-business-stakeholder", "client-challenging-character-v1.md"]] as const) {
  const p = await db.persona.findUniqueOrThrow({ where: { orgId_slug: { orgId: ORG, slug: persona } }, select: { id: true } });
  const character = (await Bun.file(`${dir}/${file}`).text()).trim();
  const last = await db.agentPersona.findFirst({ where: { agentId: agent.id }, orderBy: { position: "desc" }, select: { position: true } });
  const row = await db.agentPersona.upsert({
    where: { agentId_personaId: { agentId: agent.id, personaId: p.id } },
    create: { agentId: agent.id, personaId: p.id, position: (last?.position ?? 0) + 1, active: true, character },
    update: { active: true, character },
  });
  console.log({ persona, file, position: row.position, characterChars: character.length });
}
const check = await db.agent.findUniqueOrThrow({ where: { slug }, select: { data: true } });
console.log({ slug, version: stored.version, leads: (check.data as any).roleplayBrief?.ai?.leads, before: (check.data as any).before });
process.exit(0);
