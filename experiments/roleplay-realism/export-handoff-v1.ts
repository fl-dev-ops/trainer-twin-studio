// Read-only: exports the five role plays as they are stored in the local DB (brief, call settings, personas, characters) into
// experiments/roleplay-realism/handoff/<production slug>/, so the build in another environment matches what was tested. Three keep an older
// id locally; the export gives them the standard id (brief.id) for production, where they don't exist yet.
// Run from web/: bun ../experiments/roleplay-realism/export-handoff-v1.ts
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const out = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/handoff";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
if (!/@localhost:5432\/trainertwin_prod_copy/.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL is not local; refusing");
// local slug -> brief id in production (slug there: latencytest-<id>)
const plays: [string, string][] = [
  ["latencytest-technical-presentation-friendly", "technical-presentation-friendly"],
  ["latencytest-technical-presentation-challenging", "technical-presentation-challenging"],
  ["latencytest-interview-guided", "interview-friendly"],
  ["latencytest-interview-hard", "interview-challenging"],
  ["latencytest-first-call-prepse-style", "first-call-new"],
];
for (const [slug, id] of plays) {
  const a = await db.agent.findUniqueOrThrow({ where: { slug }, select: { orgId: true, data: true, persona: { select: { slug: true } },
    personas: { orderBy: { position: "asc" }, select: { position: true, active: true, character: true, persona: { select: { slug: true, name: true, voiceId: true, data: true } } } } } });
  if (a.orgId !== ORG) throw new Error(`${slug}: wrong org`);
  const data = a.data as any;
  const dir = `${out}/latencytest-${id}`;
  await Bun.write(`${dir}/brief.json`, JSON.stringify({ ...data.roleplayBrief, id }, null, 2) + "\n");
  await Bun.write(`${dir}/call-settings.json`, JSON.stringify(data.before ?? null, null, 2) + "\n");
  const personas = a.personas.map((p) => ({ slug: p.persona.slug, name: p.persona.name, role: (p.persona.data as any)?.role ?? null, voiceId: p.persona.voiceId,
    position: p.position, active: p.active, publishedWith: p.persona.slug === a.persona.slug, character: `characters/${p.persona.slug}.md` }));
  await Bun.write(`${dir}/personas.json`, JSON.stringify(personas, null, 2) + "\n");
  for (const p of a.personas) await Bun.write(`${dir}/characters/${p.persona.slug}.md`, (p.character ?? "").trim() + "\n");
  console.log(slug, "->", `latencytest-${id}`, "|", data.roleplayBrief?.title, "| personas:", personas.map((p) => `${p.slug}(${p.voiceId}${p.active ? "" : ", inactive"})`).join(", "), "| minutes:", data.before?.callMinutes ?? null, "| leads:", data.roleplayBrief?.ai?.leads ?? false, "| ai intro:", data.roleplayBrief?.ai?.introducesAsAi ?? false);
}
process.exit(0);
