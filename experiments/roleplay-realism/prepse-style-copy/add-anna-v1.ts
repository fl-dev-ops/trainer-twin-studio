// Local only: adds Anna to the Prepse-style copy's persona pool with anna-character-v1.md. Copy only.
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
if (!/@localhost:5432\/trainertwin_prod_copy/.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL is not local; refusing");
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
const agent = await db.agent.findUniqueOrThrow({ where: { slug: "latencytest-first-call-prepse-style" }, select: { id: true, orgId: true } });
if (agent.orgId !== ORG) throw new Error("wrong org");
const persona = await db.persona.findFirstOrThrow({ where: { orgId: ORG, slug: "anna-jlt-window-shopper" }, select: { id: true } });
const character = (await Bun.file("/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/prepse-style-copy/anna-character-v1.md").text()).trim();
const last = await db.agentPersona.findFirst({ where: { agentId: agent.id }, orderBy: { position: "desc" }, select: { position: true } });
const row = await db.agentPersona.upsert({
  where: { agentId_personaId: { agentId: agent.id, personaId: persona.id } },
  create: { agentId: agent.id, personaId: persona.id, position: (last?.position ?? 0) + 1, active: true, character },
  update: { active: true, character },
});
console.log({ added: "anna-jlt-window-shopper", position: row.position, characterChars: character.length });
process.exit(0);
