// Local only: "Technical Presentation: Friendly" characters v2 for both personas. Only the opening changes: a short AI disclosure plus the
// role in a few words ("I'll be a senior executive today. Ready?"), no background, time or level. Run from web/.
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const dir = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/daniele-presentation";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
if (!/@localhost:5432\/trainertwin_prod_copy/.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL is not local; refusing");
for (const [persona, file] of [["senior-business-executive", "executive-friendly-character-v2.md"], ["client-business-stakeholder", "client-friendly-character-v2.md"]] as const) {
  const character = (await Bun.file(`${dir}/${file}`).text()).trim();
  const r = await db.agentPersona.updateMany({ where: { agent: { slug: "latencytest-technical-presentation-friendly" }, persona: { slug: persona, orgId: ORG } }, data: { character } });
  console.log({ persona, file, rows: r.count });
}
process.exit(0);
