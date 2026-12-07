// Local only: adds a Recruiter persona (female sample voice jessica) to "Job Interview: Easy" and "Job Interview: Hard" with a character each.
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
if (!/@localhost:5432\/trainertwin_prod_copy/.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL is not local; refusing");
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-recruiter";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
const persona = await db.persona.upsert({
  where: { orgId_slug: { orgId: ORG, slug: "recruiter" } },
  create: { orgId: ORG, slug: "recruiter", name: "Recruiter", voiceId: "jessica-sample",
    data: { id: "recruiter", name: "Recruiter", role: "Recruiter at an international tech company" } },
  update: {},
  select: { id: true },
});
for (const [slug, file] of [["latencytest-interview-guided", "recruiter-easy-character-v1.md"], ["latencytest-interview-hard", "recruiter-hard-character-v1.md"]] as const) {
  const agent = await db.agent.findUniqueOrThrow({ where: { slug }, select: { id: true, orgId: true } });
  if (agent.orgId !== ORG) throw new Error("wrong org");
  const character = (await Bun.file(`${dir}/${file}`).text()).trim();
  const last = await db.agentPersona.findFirst({ where: { agentId: agent.id }, orderBy: { position: "desc" }, select: { position: true } });
  const row = await db.agentPersona.upsert({
    where: { agentId_personaId: { agentId: agent.id, personaId: persona.id } },
    create: { agentId: agent.id, personaId: persona.id, position: (last?.position ?? 0) + 1, active: true, character },
    update: { active: true, character },
  });
  console.log({ slug, persona: "recruiter", position: row.position, characterChars: character.length });
}
process.exit(0);
