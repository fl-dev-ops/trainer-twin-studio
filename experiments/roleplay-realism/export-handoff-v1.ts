// Read-only: exports the five role plays as they are stored in the local DB (brief, call settings, personas, characters) into
// experiments/roleplay-realism/handoff/<slug>/, so the build in another environment matches what was tested.
// Run from web/: bun ../experiments/roleplay-realism/export-handoff-v1.ts
import { db } from "/Users/harini/Documents/GitHub/trainer-twin-studio/web/lib/db.ts";
const out = "/Users/harini/Documents/GitHub/trainer-twin-studio/experiments/roleplay-realism/handoff";
const ORG = "4a5c5ac2-c5ff-460e-b9be-e5cc94e54c3b";
if (!/@localhost:5432\/trainertwin_prod_copy/.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL is not local; refusing");
const slugs = [
  "latencytest-technical-presentation-friendly",
  "latencytest-technical-presentation-challenging",
  "latencytest-interview-guided",
  "latencytest-interview-hard",
  "latencytest-first-call-prepse-style",
];
for (const slug of slugs) {
  const a = await db.agent.findUniqueOrThrow({ where: { slug }, select: { orgId: true, data: true, persona: { select: { slug: true } },
    personas: { orderBy: { position: "asc" }, select: { position: true, active: true, character: true, persona: { select: { slug: true, name: true, voiceId: true, data: true } } } } } });
  if (a.orgId !== ORG) throw new Error(`${slug}: wrong org`);
  const data = a.data as any;
  const dir = `${out}/${slug}`;
  await Bun.write(`${dir}/brief.json`, JSON.stringify(data.roleplayBrief, null, 2) + "\n");
  await Bun.write(`${dir}/call-settings.json`, JSON.stringify(data.before ?? null, null, 2) + "\n");
  const personas = a.personas.map((p) => ({ slug: p.persona.slug, name: p.persona.name, role: (p.persona.data as any)?.role ?? null, voiceId: p.persona.voiceId,
    position: p.position, active: p.active, publishedWith: p.persona.slug === a.persona.slug, character: `characters/${p.persona.slug}.md` }));
  await Bun.write(`${dir}/personas.json`, JSON.stringify(personas, null, 2) + "\n");
  for (const p of a.personas) await Bun.write(`${dir}/characters/${p.persona.slug}.md`, (p.character ?? "").trim() + "\n");
  console.log(slug, "|", data.roleplayBrief?.title, "| personas:", personas.map((p) => `${p.slug}(${p.voiceId}${p.active ? "" : ", inactive"})`).join(", "), "| minutes:", data.before?.callMinutes ?? null, "| leads:", data.roleplayBrief?.ai?.leads ?? false, "| ai intro:", data.roleplayBrief?.ai?.introducesAsAi ?? false);
}
process.exit(0);
