// Local only: Hard characters v4 (the interviewer no longer announces "this is the harder version"). Both personas, Hard role play only.
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
if (!/@localhost:5432\/trainertwin_prod_copy/.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL is not local; refusing");
const root = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [persona, file] of [["engineering-manager", "daniele-interview-hard/em-hard-character-v4.md"], ["recruiter", "daniele-recruiter/recruiter-hard-character-v4.md"]] as const) {
  const character = (await Bun.file(`${root}/${file}`).text()).trim();
  const r = await db.agentPersona.updateMany({ where: { agent: { slug: "latencytest-interview-hard" }, persona: { slug: persona, orgId: ORG } }, data: { character } });
  console.log({ persona, file, rows: r.count });
}
process.exit(0);
