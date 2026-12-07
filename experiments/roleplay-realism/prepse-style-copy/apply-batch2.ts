// Local only. Batch 2: Adam's character v3 and Cedric's character v2, in the Prepse-style copy only.
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
if (!/@localhost:5432\/trainertwin_prod_copy/.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL is not local; refusing");
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/prepse-style-copy";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
for (const [persona, file] of [["adam-us-dentist", "adam-character-v3.md"], ["cedric-agent-buyer", "cedric-character-v2.md"]]) {
  const character = (await Bun.file(`${dir}/${file}`).text()).trim();
  const r = await db.agentPersona.updateMany({ where: { agent: { slug: "latencytest-first-call-prepse-style" }, persona: { slug: persona, orgId: ORG } }, data: { character } });
  console.log(persona, file, "rows:", r.count);
}
process.exit(0);
