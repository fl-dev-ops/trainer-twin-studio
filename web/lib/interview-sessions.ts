import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { pausedReason } from "@/lib/billing/paused";
import { db, withLock } from "@/lib/db";
import { AppError, refusals } from "@/lib/errors";
import { practicePerson, practiceRefusals, startAllowance } from "@/lib/practice";
import { roleplayAccessByCode, roleplayRefusals } from "@/lib/roleplay-access";
import { Prisma } from "@/lib/generated/prisma/client";
import { ensureDeployment, type DeliveryMode } from "@/lib/deployments";
import { getAgentConfigForAgent } from "@/lib/specs";
import { isStudioRole } from "@/lib/org";
import { twinAccessByAgent, twinAccessByCode, twinRefusals, withinAccess } from "@/lib/twin-access";
import { resolveTwinCatalog, TWIN_SOURCE } from "@/lib/twins";
import { beforeSettings, usesBeforeSettings } from "@/lib/context-upload";
import { minutesLock, writeSessionUsage } from "@/lib/minutes";
import { scheduleOrgUsage } from "@/lib/schedule-org-credits";
import { orgCredits } from "@/lib/org-credits";
import { BEFORE_UPLOAD_REFUSED, uploadAllowed } from "@/lib/context-upload";
import { resolveSnapshotSkill } from "@/lib/session-skills";
import { assertVoiceObjectKeys, availableVoiceWhere, listAvailableVoices } from "@/lib/voices";
import { confirmSessionPersona, eligiblePersonas, pickSessionPersona } from "@/lib/agent-personas";

const shareCode = () => randomBytes(18).toString("base64url");
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export const runtimeToken = (sessionId: string) => {
  const secret = process.env.COPILOT_SERVICE_SECRET;
  if (!secret) throw new Error("COPILOT_SERVICE_SECRET is not configured");
  return createHmac("sha256", secret).update(`session:${sessionId}`).digest("base64url");
};

export type SessionEndStatus = "completed" | "abandoned";

export function resolveSessionEndStatus(current: string, requested: SessionEndStatus): SessionEndStatus {
  return current === "completed" ? "completed" : requested;
}

function jsonRecord(value: Prisma.JsonValue | Prisma.InputJsonValue | undefined): Record<string, Prisma.InputJsonValue> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, Prisma.InputJsonValue>
    : {};
}

export function shouldStoreSessionTranscript(current: Prisma.JsonValue, incoming: Prisma.InputJsonValue | undefined) {
  return !(Array.isArray(current) && current.length > 0) && Array.isArray(incoming) && incoming.length > 0;
}

export function mergeSessionEvidence(
  current: Prisma.JsonValue,
  incoming: Prisma.InputJsonValue | undefined,
): Prisma.InputJsonObject | undefined {
  return incoming ? { ...jsonRecord(current), ...jsonRecord(incoming) } : undefined;
}

/**
 * Ends (or updates) a call in one transaction, its usage row included (specs/practice.md rule 8), then reports org
 * usage to Meteroid. Pass `tx` to end it inside a caller's transaction; the caller then reports `usageOrgId`.
 */
export async function finalizeInterviewSession(input: Parameters<typeof finalizeSessionRow>[0]) {
  const finalized = await db.$transaction((tx) => finalizeSessionRow(input, tx));
  if (finalized?.usageOrgId) await scheduleOrgUsage(finalized.usageOrgId);
  return finalized;
}

export async function finalizeSessionRow(input: {
  sessionId: string;
  requestedStatus?: SessionEndStatus;
  transcript?: Prisma.InputJsonValue;
  evidence?: Prisma.InputJsonValue;
  s3AudioKey?: string;
  /** The voice agent's full transcript replaces the browser's provisional one (twin sessions). */
  replaceTranscript?: boolean;
}, tx: Prisma.TransactionClient) {
  {
    // One end at a time per call (specs/practice.md rule 23): lock the row before reading what gets merged.
    await tx.$queryRaw`SELECT 1 FROM "InterviewSession" WHERE "id" = ${input.sessionId} FOR UPDATE`;
    const existing = await tx.interviewSession.findUnique({
      where: { id: input.sessionId },
      select: { status: true, endedAt: true, transcript: true, evidence: true, reportStatus: true, assignmentId: true },
    });
    if (!existing) return null;

    // Ending: a live call ends; an abandoned one may still become completed (the agent's own end arrives after the
    // page's); completed, failed and revoked calls keep their end. The update that changes the status wins, so two
    // ends at once start the end work once (specs/practice.md rule 8).
    let becameCompleted = false;
    let endedNow = false;
    if (input.requestedStatus) {
      const finalStatus = resolveSessionEndStatus(existing.status, input.requestedStatus);
      const transitioned = await tx.interviewSession.updateMany({
        where: {
          id: input.sessionId,
          status: finalStatus === "completed" ? { in: ["activating", "active", "closing", "abandoned"] } : { in: ["activating", "active", "closing"] },
        },
        data: { status: finalStatus },
      });
      endedNow = transitioned.count === 1;
      becameCompleted = finalStatus === "completed" && endedNow;
    }

    const storeTranscript = input.replaceTranscript
      ? Array.isArray(input.transcript) && input.transcript.length > 0
      : shouldStoreSessionTranscript(existing.transcript, input.transcript);
    const mergedEvidence = mergeSessionEvidence(existing.evidence, input.evidence);

    const updated = await tx.interviewSession.update({
      where: { id: input.sessionId },
      data: {
        ...(endedNow ? { endedAt: existing.endedAt ?? new Date(), runtimeTokenHash: null } : {}),
        ...(storeTranscript ? { transcript: input.transcript } : {}),
        ...(mergedEvidence ? { evidence: mergedEvidence } : {}),
        ...(input.s3AudioKey ? { s3AudioKey: input.s3AudioKey } : {}),
      },
      select: { id: true, status: true, transcript: true, evidence: true, reportStatus: true, assignmentId: true },
    });

    // The call's charge, in the transaction that ends it: one row per call, however many times it is finalized.
    const usage = endedNow ? await writeSessionUsage(tx, input.sessionId) : { report: null };

    return {
      ...updated,
      previousStatus: existing.status,
      finalStatus: updated.status,
      becameCompleted,
      endedNow,
      usageOrgId: usage.report,
      transcriptAvailable: Array.isArray(updated.transcript) && updated.transcript.length > 0,
    };
  }
}

async function sessionSnapshot(orgId: string, agentId: string, contextId?: string | null, contextIds: string[] = []) {
  const docIds = Array.from(new Set([...contextIds, ...(contextId ? [contextId] : [])]));
  const [agent, documents] = await Promise.all([
    db.agent.findFirst({
      // Archived agents start no new sessions (their past sessions stay).
      where: { id: agentId, orgId, archivedAt: null },
      include: { persona: { select: { slug: true, version: true } } },
    }),
    docIds.length
      ? db.contextDocument.findMany({
          where: { id: { in: docIds }, orgId, status: "ready" },
          select: { id: true, name: true, ownerUserId: true, kind: true, mimeType: true, size: true },
        })
      : Promise.resolve([]),
  ]);
  if (!agent) throw refusals.notFound(); // archived or gone (specs/practice.md rule 2)
  if (documents.length !== docIds.length) throw new Error("Context not found");
  // Before the call only a PDF or an image up to 10 MB, for every agent (the pickers say the same).
  if (documents.some((doc) => !uploadAllowed(doc, "before"))) throw new Error(BEFORE_UPLOAD_REFUSED);
  return { agent, documents, docIds };
}

/** Resolve under the same transaction/row lock that persists the session's native FK. */
export async function resolveVoiceForSession(orgId: string, configuredVoiceId: string | null, tx: Prisma.TransactionClient) {
  const unavailable = () => new AppError(
    "voice_unavailable",
    configuredVoiceId
      ? "The selected voice is not available. Choose a ready voice before starting a voice session."
      : "No ready sample voice is available. Choose a voice before starting a voice session.",
    400,
  );
  const voiceId = configuredVoiceId ?? (await listAvailableVoices(null, tx)).find((voice) => voice.kind === "sample")?.id;
  if (!voiceId) throw unavailable();
  await tx.$queryRaw`SELECT id FROM "Voice" WHERE id = ${voiceId} FOR SHARE`;
  const voice = await tx.voice.findFirst({
    where: { id: voiceId, AND: [availableVoiceWhere(orgId)] },
  });
  if (!voice) throw unavailable();
  assertVoiceObjectKeys(voice);
  return voice.id;
}

export async function initializeChatSession(input: { sessionId: string; orgId: string; mode: DeliveryMode }) {
  const secret = process.env.COPILOT_SERVICE_SECRET;
  if (!secret) throw new Error("COPILOT_SERVICE_SECRET is not configured");
  const url = new URL("/internal/sessions", process.env.CHAT_URL ?? "http://localhost:2000");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
      "x-trainertwin-org-id": input.orgId,
    },
    body: JSON.stringify({ sessionId: input.sessionId, mode: input.mode, contextVersion: 1 }),
  });
  if (!response.ok) throw new Error(`Chat runtime initialization failed (${response.status})`);
}

/** Legacy direct invitation helper retained for local scripts; assignments never call it. */
export async function createAssignedSession(input: {
  orgId: string;
  userId: string;
  agentId: string;
  contextId?: string | null;
  contextIds?: string[] | null;
}) {
  const snapshot = await sessionSnapshot(input.orgId, input.agentId, input.contextId, input.contextIds ?? []);
  const primary = snapshot.documents.find((document) => document.id === snapshot.docIds[0]);
  return db.$transaction(async (tx) => {
    const created = await tx.interviewSession.create({
      data: {
        orgId: input.orgId,
        userId: input.userId,
        agentId: snapshot.agent.id,
        shareCode: shareCode(),
        personaSlug: snapshot.agent.persona.slug,
        personaVersion: snapshot.agent.persona.version,
        agentSlug: snapshot.agent.slug,
        agentVersion: snapshot.agent.version,
        contextId: primary?.id,
        contextName: primary?.name,
        status: "assigned",
        skillPinsVersion: null,
      },
      select: { id: true, shareCode: true, agentSlug: true, status: true },
    });
    if (snapshot.docIds.length) {
      await tx.interviewSessionDocument.createMany({
        data: snapshot.docIds.map((documentId) => ({ sessionId: created.id, documentId })),
        skipDuplicates: true,
      });
    }
    return created;
  });
}

/**
 * Starts (or resumes) a call (specs/practice.md rules 1–6). Everything that can refuse is checked first: the person
 * (an enabled member), what they start (role-play link, twin code, twin by slug or deployment), its mode, the live
 * agent and its documents. Then one transaction under the org's credits lock re-checks the person, ends their other
 * live calls (charged), checks the allowance and creates the call; a refusal there rolls everything back, so nothing
 * is ended. After it commits: the replaced calls' end work, then the chat brain. Refused not_found for an invalid or used link.
 */
export async function activateSession(input: {
  orgId: string;
  userId: string;
  userEmail?: string;
  shareCode?: string;
  agentSlug?: string;
  contextId?: string | null;
  contextIds?: string[] | null;
  mode?: DeliveryMode;
  idempotencyKey?: string;
  /** A studio member calibrating a twin (specs/practice.md rule 12). */
  calibrate?: boolean;
  /** A text visit to this cards run (lib/calibration/methods/cards.ts, never a request field): the twin answers in chat. */
  calibrationRunId?: string;
  /** A studio member trying a role play: one of its active personas (slug) instead of a random pick. */
  persona?: string;
}) {
  const person = await practicePerson(input.orgId, input.userId); // every session path goes through here
  const mode = input.mode ?? "voice";
  const studio = isStudioRole(person.role);
  // Calibrating is for admin and team (specs/practice.md rule 12), before anything about the twin is looked at.
  if (input.calibrate && !studio) throw refusals.studioOnly();
  const user = { id: input.userId, email: person.email };
  const requestedDocs = Array.from(new Set([...(input.contextIds ?? []), ...(input.contextId ? [input.contextId] : [])]));
  let assignmentId: string | null = null;
  let deploymentId: string;
  let agentId: string;
  let activationKey: string;
  // Twin sessions: the learner's assignment on that twin (null for admin/team trying it).
  let twin: { assignmentId: string | null } | null = null;

  // A role-play link: the shared check the link page runs too (specs/practice.md rule 17).
  const roleplay = input.shareCode ? await roleplayAccessByCode({ orgId: input.orgId, userId: input.userId, code: input.shareCode, mode }) : null;

  if (input.shareCode && !roleplay) {
    // Not a role-play invite: a twin assignment code or a twin share link. Joining through a link happened when the
    // page opened (lib/pages/learner.ts); a call start never adds anyone (specs/practice.md rule 3).
    const access = await twinAccessByCode({ orgId: input.orgId, user, code: input.shareCode, join: false });
    if (!access) throw refusals.notFound(); // not a link of this org
    twin = { assignmentId: access.assignmentId };
    agentId = access.agentId;
    deploymentId = (await ensureDeployment(input.orgId, agentId)).id;
    // Twin calls never resume: every start is a new call (specs/practice.md rule 5).
    activationKey = `twin:${randomBytes(18).toString("base64url")}`;
  } else if (roleplay) {
    assignmentId = roleplay.assignmentId;
    deploymentId = roleplay.deploymentId;
    agentId = roleplay.agentId;
    // A role play link starts a new call each time (practice is limited only by the learner's minutes); a call still
    // live on it is resumed instead (rule 18), so a dropped connection, a reload or a second tab continues it.
    const live = await db.interviewSession.findFirst({
      where: { assignmentId: roleplay.assignmentId, userId: input.userId, status: { in: ["activating", "active"] } },
      orderBy: { createdAt: "desc" },
      select: { activationKey: true },
    });
    activationKey = live?.activationKey ?? `assignment:${roleplay.assignmentId}:${randomBytes(18).toString("base64url")}`;
  } else {
    // By name: admin and team trying an agent (learners start from their link; specs/practice.md rule 1).
    if (!studio) throw refusals.studioOnly();
    if (!input.agentSlug) throw refusals.invalidInput("Say which agent to start.");
    const agent = await db.agent.findFirst({ where: { slug: input.agentSlug, orgId: input.orgId, archivedAt: null }, select: { id: true } });
    if (!agent) throw refusals.notFound();
    deploymentId = (await ensureDeployment(input.orgId, agent.id)).id;
    agentId = agent.id;
    activationKey = input.idempotencyKey
      ? `deployment:${deploymentId}:${input.idempotencyKey}`
      : `direct:${randomBytes(18).toString("base64url")}`;

    // A twin started directly (portal, talk page, API key): admin and team without an assignment, learners need one.
    const agentRow = await db.agent.findFirst({ where: { id: agentId, orgId: input.orgId }, select: { kind: true } });
    if (agentRow?.kind === "TWIN") {
      twin = { assignmentId: studio ? null : (await twinAccessByAgent({ orgId: input.orgId, user, agentId })).assignmentId };
      activationKey = `twin:${randomBytes(18).toString("base64url")}`; // twin calls never resume (rule 5)
    }
  }
  // Calibrating a role play or another agent (rule 12).
  if (input.calibrate && !twin) throw refusals.notFound();
  // All twin sessions go through LiveKit (also enforced by a DB trigger); the agent cuts metered calls at the deadline.
  // Except a visit to a cards calibration, which asks the twin in chat (rule 6).
  if (twin && mode !== "voice" && !(input.calibrate && input.calibrationRunId && mode === "chat")) throw practiceRefusals.voiceOnly();
  let existing = await db.interviewSession.findUnique({ where: { activationKey } });
  if (existing && (existing.orgId !== input.orgId || existing.userId !== input.userId || existing.agentId !== agentId)) {
    throw refusals.notFound();
  }
  if (existing && existing.mode !== mode) {
    throw new AppError("session_mode_mismatch", "Start a new session to change between chat and voice.", 409);
  }
  if (existing && ["activating", "active"].includes(existing.status)) {
    // Resume (rule 18): under the credits lock, and only while it is still live (an ended call never comes back).
    const token = runtimeToken(existing.id);
    const { count } = await withLock([minutesLock(input.orgId)], (tx) =>
      tx.interviewSession.updateMany({
        where: { id: existing!.id, orgId: input.orgId, userId: input.userId, agentId, mode, status: { in: ["activating", "active"] } },
        data: { runtimeTokenHash: tokenHash(token) },
      }));
    if (count) {
      // A resumed call keeps its deadline: what's left of the minutes it started with.
      const secondsLeft = existing.allowedSeconds == null
        ? null
        : Math.max(0, existing.allowedSeconds - Math.floor((Date.now() - (existing.startedAt ?? existing.createdAt).getTime()) / 1000));
      return { id: existing.id, agentSlug: existing.agentSlug, status: existing.status, mode: existing.mode as DeliveryMode, runtimeToken: browserToken(existing.id), agentToken: token, secondsLeft, resumed: true };
    }
    // It ended meanwhile: a new call.
    activationKey = `${assignmentId ? `assignment:${assignmentId}` : "direct"}:${randomBytes(18).toString("base64url")}`;
    existing = null;
  }
  if (existing?.status === "failed") {
    await db.interviewSession.delete({ where: { id: existing.id } });
  } else if (existing) {
    throw refusals.notFound(); // a one-off start already used
  }

  const snapshot = await sessionSnapshot(input.orgId, agentId, input.contextId, requestedDocs);
  for (const document of snapshot.documents) {
    if (document.ownerUserId && document.ownerUserId !== input.userId) throw new Error("Context not found");
  }
  // Documents at the start only when the agent's before settings turn pre-session uploads on (twins, new role plays).
  if (!(snapshot.agent.primarySkillId || snapshot.agent.kind === "TWIN") && snapshot.docIds.length && usesBeforeSettings(snapshot.agent.data, snapshot.agent.kind) && !beforeSettings(snapshot.agent.data).preUpload) {
    throw refusals.invalidInput("This role play does not take documents");
  }
  const primaryId = snapshot.docIds[0];
  const primary = snapshot.documents.find((document) => document.id === primaryId);
  // A role play with several personas plays one at random per session (lib/agent-personas); the session records it.
  // A studio member trying it (not a learner's link) may choose one of its active personas instead.
  const chosen = input.persona && studio && !input.shareCode && snapshot.agent.kind === "ROLEPLAY"
    ? await db.agentPersona.findFirst({ where: { agentId, active: true, persona: { slug: input.persona } }, select: { personaId: true } })
    : null;
  if (input.persona && (!chosen || !(await eligiblePersonas(agentId)).includes(chosen.personaId))) {
    throw refusals.invalidInput("Choose one of this role play's personas that has a character.");
  }
  // Every role play session plays a persona's character for it; without any, there is nothing to play.
  if (snapshot.agent.kind === "ROLEPLAY" && !(await eligiblePersonas(agentId)).length) {
    throw refusals.invalidInput("This role play has no characters yet. Write one for a persona on its edit page.");
  }
  const personaId = snapshot.agent.kind === "ROLEPLAY" ? chosen?.personaId ?? await pickSessionPersona(agentId) ?? undefined : undefined;
  const compiledConfig = await getAgentConfigForAgent(agentId, input.orgId, primaryId, snapshot.docIds, undefined, undefined, personaId);
  // The org's balance from Meteroid now, before the lock (no network calls while it's held).
  if (studio && mode === "voice") await orgCredits(input.orgId, { fresh: true });

  const { session, replaced, usageOrgIds, calibrationId } = await withLock([minutesLock(input.orgId)], async (tx) => {
    const current = await practicePerson(input.orgId, input.userId, tx); // disabled or moved since the checks above
    // The link and the agent may have changed since the checks above too: cancelled, revoked, archived.
    if (assignmentId) {
      const link = await tx.rolePlayAssignment.findUnique({ where: { id: assignmentId }, select: { status: true, deployment: { select: { agent: { select: { archivedAt: true } } } } } });
      if (!link || !["pending", "used"].includes(link.status)) throw roleplayRefusals.accessRemoved();
      if (link.deployment.agent.archivedAt) throw refusals.notFound();
    }
    if (twin?.assignmentId) {
      const link = await tx.twinAssignment.findUnique({ where: { id: twin.assignmentId }, select: { status: true, accessUntil: true } });
      if (!link || link.status !== "active") throw twinRefusals.revoked();
      if (!withinAccess(link.accessUntil)) throw twinRefusals.ended();
    }
    const eligibleAgent = await tx.agent.findFirst({
      where: { id: agentId, orgId: input.orgId, archivedAt: null },
      select: { id: true, kind: true, primarySkillId: true, data: true, personaId: true },
    });
    if (!eligibleAgent) throw refusals.notFound();
    let coherentConfig = compiledConfig;
    let managed = false;
    let pins: { skillVersionId: string; alias: string; position: number }[] = [];
    let twinSkills;
    if (eligibleAgent.kind === "TWIN" || (eligibleAgent.kind === "ROLEPLAY" && eligibleAgent.primarySkillId)) {
      // Non-key publication updates must proceed: pin insertion also locks Skill, which publishers update first.
      await tx.$queryRaw`SELECT 1 FROM "Agent" WHERE "id" = ${agentId} AND "orgId" = ${input.orgId} FOR KEY SHARE`;
      const lockedPersonaId = eligibleAgent.kind === "ROLEPLAY" ? await confirmSessionPersona(agentId, personaId, tx) : undefined;
      const reread = await getAgentConfigForAgent(agentId, input.orgId, primaryId, snapshot.docIds, tx, undefined, lockedPersonaId);
      if (!reread || reread.agent.archivedAt) throw refusals.notFound();
      if (snapshot.docIds.length && usesBeforeSettings(reread.agent.data, reread.agent.kind) && !beforeSettings(reread.agent.data).preUpload) {
        throw refusals.invalidInput(reread.agent.kind === "TWIN" ? "This twin does not take documents" : "This role play does not take documents");
      }
      coherentConfig = reread;
      if (reread.agent.kind === "TWIN" && jsonRecord(reread.agent.data).source === TWIN_SOURCE) {
        const selected = await resolveTwinCatalog(input.orgId, reread.persona.id, tx, reread.agent.id);
        managed = true;
        pins = selected.pins;
        twinSkills = selected.catalog;
      } else if (reread.agent.primarySkillId && (reread.agent.kind === "ROLEPLAY" || reread.agent.kind === "TWIN")) {
        const version = await resolveSnapshotSkill(input.orgId, reread.agent, reread.agent.kind, tx);
        managed = true;
        pins = [{ skillVersionId: version.id, alias: reread.agent.slug, position: 0 }];
      }
    }
    let resolvedVoiceId: string | null = null;
    if (mode === "voice") {
      const agentVoiceId = jsonRecord(coherentConfig?.agent.data ?? eligibleAgent.data).voiceId;
      const pooled = eligibleAgent.kind === "ROLEPLAY" && await tx.agentPersona.count({ where: { agentId, active: true } }) > 1;
      if (agentVoiceId != null && agentVoiceId !== "" && typeof agentVoiceId !== "string") {
        throw refusals.invalidInput("The selected voice is invalid. Choose a ready voice before starting a voice session.");
      }
      const persona = await tx.persona.findUnique({
        where: { id: coherentConfig?.persona.id ?? eligibleAgent.personaId },
        select: { voiceId: true },
      });
      if (!persona) throw refusals.notFound();
      resolvedVoiceId = await resolveVoiceForSession(
        input.orgId,
        // A role play with several personas speaks in the picked persona's voice; its own voice only covers a persona
        // without one. With one persona (and other agents), its own voice, when set, comes first.
        pooled
          ? persona.voiceId ?? (typeof agentVoiceId === "string" && agentVoiceId ? agentVoiceId : null)
          : typeof agentVoiceId === "string" && agentVoiceId ? agentVoiceId : persona.voiceId,
        tx,
      );
    }
    const storedSnapshot = coherentConfig ? { ...coherentConfig, ...(twinSkills ? { twinSkills } : {}) } : undefined;
    // One live call per person (rule 5): their others end now, charged, before the balance is counted.
    const live = await tx.interviewSession.findMany({
      where: { orgId: input.orgId, userId: input.userId, status: { in: ["activating", "active"] } },
      select: { id: true },
    });
    const ended = [];
    for (const row of live) ended.push(await finalizeSessionRow({ sessionId: row.id, requestedStatus: "abandoned" }, tx));
    const allowance = mode === "voice" ? await startAllowance(input.orgId, current, tx) : { allowedSeconds: null, chargesOrg: false };
    // A role play with a call length ends there (the voice agent says the client's goodbye first), within the minutes.
    const callMinutes = eligibleAgent.kind === "ROLEPLAY" && mode === "voice" ? beforeSettings(coherentConfig?.agent.data ?? eligibleAgent.data).callMinutes : null;
    // A cards visit spends no minutes, but a paused org starts nothing (rule 4).
    const pausedVisit = input.calibrationRunId ? await pausedReason(input.orgId, "studio", tx) : null;
    if (pausedVisit) throw practiceRefusals.orgPaused(pausedVisit);
    const { chargesOrg } = allowance;
    const allowedSeconds = callMinutes ? Math.min(allowance.allowedSeconds ?? Infinity, callMinutes * 60) : allowance.allowedSeconds;
    const created = await tx.interviewSession.create({
      data: {
        orgId: input.orgId,
        userId: input.userId,
        agentId,
        deploymentId,
        assignmentId,
        twinAssignmentId: twin?.assignmentId ?? null,
        allowedSeconds,
        chargesOrg,
        shareCode: shareCode(),
        activationKey,
        mode,
        resolvedVoiceId,
        personaSlug: coherentConfig?.persona.slug ?? snapshot.agent.persona.slug,
        personaVersion: coherentConfig?.persona.version ?? snapshot.agent.persona.version,
        agentSlug: coherentConfig?.agent.slug ?? snapshot.agent.slug,
        agentVersion: coherentConfig?.agent.version ?? snapshot.agent.version,
        contextId: primary?.id,
        contextName: primary?.name,
        status: "activating",
        compiledSnapshot: storedSnapshot ? JSON.parse(JSON.stringify(storedSnapshot)) : undefined,
        skillPinsVersion: managed ? 1 : null,
        ...(pins.length ? { skillPins: { create: pins } } : {}),
        runtimeState: {},
        lastCompletion: Prisma.DbNull,
      },
    });
    if (snapshot.docIds.length) {
      await tx.interviewSessionDocument.createMany({
        data: snapshot.docIds.map((documentId) => ({ sessionId: created.id, documentId })),
      });
    }
    // The calibration with its call, before the chat brain first reads it (it remembers the answer for the call).
    const calibration = input.calibrate
      ? await tx.twinCalibration.create({ data: { sessionId: created.id, createdByUserId: input.userId, runId: input.calibrationRunId }, select: { id: true } })
      : null;
    return {
      calibrationId: calibration?.id ?? null,
      session: created,
      replaced: ended.filter((row) => row?.endedNow).map((row) => row!.id),
      usageOrgIds: ended.map((row) => row?.usageOrgId).filter((id): id is string => Boolean(id)),
    };
  }, { timeout: 15_000, maxWait: 15_000 });

  // The calls this one replaced: their end work (room, report) and Meteroid's usage report.
  if (usageOrgIds.length) await scheduleOrgUsage(input.orgId);
  if (replaced.length) {
    const { startSessionEnd } = await import("@/lib/session-end");
    for (const id of replaced) await startSessionEnd(id);
  }

  const token = runtimeToken(session.id);
  try {
    await initializeChatSession({ sessionId: session.id, orgId: input.orgId, mode });
    // Only while it's still starting: a newer start (another tab) may have ended it meanwhile (rule 5).
    const activated = await db.$transaction(async (tx) => {
      const { count } = await tx.interviewSession.updateMany({
        where: { id: session.id, status: "activating" },
        data: { status: "active", startedAt: new Date(), runtimeTokenHash: tokenHash(token) },
      });
      return count === 1;
    });
    if (!activated) throw practiceRefusals.callReplaced();
  } catch (error) {
    await db.interviewSession.updateMany({
      where: { id: session.id, status: "activating" },
      data: { status: "failed", endedAt: new Date(), runtimeTokenHash: null },
    });
    throw error;
  }

  // secondsLeft: the call must end after this many seconds (metered calls; null = not metered).
  // runtimeToken: the browser's own token (practice rule 26); agentToken goes only to the voice agent's dispatch.
  return { id: session.id, agentSlug: session.agentSlug, status: "active", mode, runtimeToken: browserToken(session.id), agentToken: token, secondsLeft: session.allowedSeconds, calibrationId };
}

/** The browser's token for its own call's live features (commands, UI state, snapshot): never the agent's (rule 26). */
export const browserToken = (sessionId: string) => {
  const secret = process.env.COPILOT_SERVICE_SECRET;
  if (!secret) throw new Error("COPILOT_SERVICE_SECRET is not configured");
  return createHmac("sha256", secret).update(`browser:${sessionId}`).digest("base64url");
};

/** The live call this browser token is for (activating or active), or null (specs/practice.md rule 26). */
export async function authorizeBrowserSession(sessionId: string, token: string) {
  const expected = Buffer.from(browserToken(sessionId));
  const given = Buffer.from(token);
  if (!token || given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const session = await db.interviewSession.findFirst({
    where: { id: sessionId, status: { in: ["activating", "active"] } },
    select: { id: true, orgId: true, userId: true, status: true, evidence: true, runtimeState: true, runtimeRevision: true,
      anonymousId: true, startedAt: true, allowedSeconds: true, deletedAt: true },
  });
  return session && !publicSessionExpired(session) ? session : null;
}

export function publicSessionExpired(session: { anonymousId?: string | null; startedAt?: Date | null; allowedSeconds?: number | null; deletedAt?: Date | null }, now = Date.now()) {
  return Boolean(session.anonymousId) && (Boolean(session.deletedAt) || !session.startedAt || session.allowedSeconds == null
    || session.startedAt.getTime() + session.allowedSeconds * 1000 <= now);
}

/** The agent's runtime token (its model calls): the live call it belongs to, or null. */
export async function authorizeRuntimeSession(idOrToken: string, tokenParam?: string) {
  const token = tokenParam || idOrToken;
  if (!token) return null;
  const session = await db.interviewSession.findFirst({
    where: {
      runtimeTokenHash: tokenHash(token),
      ...(tokenParam && idOrToken ? { id: idOrToken } : {}),
      status: { in: ["activating", "active", "closing"] },
    },
    select: {
      id: true,
      orgId: true,
      userId: true,
      agentId: true,
      contextId: true,
      status: true,
      mode: true,
      runtimeTokenHash: true,
      compiledSnapshot: true,
      runtimeState: true,
      runtimeRevision: true,
      lastCompletion: true,
      evidence: true,
      transcript: true,
      livekitRoom: true,
      livekitDispatchId: true,
      videoEgressId: true,
      anonymousId: true,
      startedAt: true,
      allowedSeconds: true,
      deletedAt: true,
    },
  });
  return session && !publicSessionExpired(session) ? session : null;
}
