import { createHash } from "node:crypto";
import type { Prisma } from "@/lib/generated/prisma/client";
import { stableJson } from "@/lib/stable-json";

/**
 * Exactly what answered: the twin, its persona and the skills the session was started with, at their versions. Answers
 * with the same fingerprint came from the same twin configuration. Read from the session, which never changes these.
 */

const sessionConfigSelect = {
  agentId: true,
  agentVersion: true,
  personaSlug: true,
  personaVersion: true,
  compiledSnapshot: true,
  skillPins: { orderBy: { position: "asc" }, select: { alias: true, skillVersionId: true } },
} satisfies Prisma.InterviewSessionSelect;

type SessionConfigRow = Prisma.InterviewSessionGetPayload<{ select: typeof sessionConfigSelect }>;

const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** The configuration a session's answers come from. Skills that aren't managed yet have a version but no version id. */
export function configOf(session: SessionConfigRow) {
  const pins = new Map(session.skillPins.map((pin) => [pin.alias, pin.skillVersionId]));
  const catalog = record(session.compiledSnapshot).twinSkills;
  const listed = (Array.isArray(catalog) ? catalog.map(record) : []).flatMap((entry) =>
    typeof entry.slug === "string"
      ? [{ slug: entry.slug, version: Number(entry.version) || null, versionId: pins.get(entry.slug) ?? null }]
      : []);
  const known = new Set(listed.map((skill) => skill.slug));
  const rest = session.skillPins.flatMap((pin) => (known.has(pin.alias) ? [] : [{ slug: pin.alias, version: null, versionId: pin.skillVersionId }]));
  return {
    agentId: session.agentId,
    agentVersion: session.agentVersion,
    persona: { slug: session.personaSlug, version: session.personaVersion },
    skills: [...listed, ...rest],
  };
}

export const fingerprintOf = (config: unknown) => createHash("sha256").update(stableJson(config)).digest("hex");

/** A session's configuration and its fingerprint, as an answer saves them. */
export async function sessionConfig(tx: Prisma.TransactionClient, sessionId: string) {
  const session = await tx.interviewSession.findUniqueOrThrow({ where: { id: sessionId }, select: sessionConfigSelect });
  const config = configOf(session);
  return { config, fingerprint: fingerprintOf(config) };
}
