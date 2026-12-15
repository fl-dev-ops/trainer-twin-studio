import { AppError, errorResponse, refusals } from "@/lib/errors";
import { z } from "zod";
import { db } from "@/lib/db";
import { findOrgLearner, paginationFromUrl, requireExternalApi, apiRoute } from "@/lib/external-api";
import { runSessionStart } from "@/lib/run-session-start";
import { sessionPersonaView } from "@/lib/persona-media";

const querySchema = z.object({
  status: z.enum(["assigned", "activating", "active", "closing", "completed", "abandoned", "failed", "revoked"]).optional(),
  userId: z.string().min(1).optional(),
  scenario: z.string().min(1).optional(),
  assignmentId: z.string().min(1).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
}).strict().refine((value) => !value.from || !value.to || new Date(value.from) <= new Date(value.to), "from must not be later than to");

/** List the organization's role-play sessions. */
async function handleGET(request: Request) {
  const api = await requireExternalApi(request, "sessions", "read");
  const url = new URL(request.url);
  const parsed = querySchema.safeParse({
    status: url.searchParams.get("status") ?? undefined,
    userId: url.searchParams.get("userId") ?? undefined,
    scenario: url.searchParams.get("scenario") ?? undefined,
    assignmentId: url.searchParams.get("assignmentId") ?? undefined,
    from: url.searchParams.get("from") ?? undefined,
    to: url.searchParams.get("to") ?? undefined,
  });
  if (!parsed.success) return errorResponse(refusals.invalidInput("Invalid session filters"));
  const page = paginationFromUrl(url);
  const startedAtRange = [
    parsed.data.from ? { gte: new Date(parsed.data.from) } : {},
    parsed.data.to ? { lte: new Date(parsed.data.to) } : {},
  ].filter((range) => Object.keys(range).length > 0);
  const where = {
    orgId: api.org.id,
    deletedAt: null,
    agent: { kind: "ROLEPLAY" as const }, // the public API serves role plays only
    ...(parsed.data.status ? { status: parsed.data.status } : {}),
    ...(parsed.data.userId ? { userId: parsed.data.userId } : {}),
    ...(parsed.data.scenario ? { agentSlug: parsed.data.scenario } : {}),
    // Every practice of one assignment (a role play link starts a new session each time).
    ...(parsed.data.assignmentId ? { assignmentId: parsed.data.assignmentId } : {}),
    ...(startedAtRange.length > 0 ? { startedAt: Object.assign({}, ...startedAtRange) } : {}),
  };
  const [sessions, total] = await Promise.all([
    db.interviewSession.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: page.offset,
      take: page.limit,
      select: {
        id: true,
        userId: true,
        personaSlug: true,
        personaVersion: true,
        agentSlug: true,
        agentVersion: true,
        assignmentId: true,
        status: true,
        mode: true,
        chargesOrg: true,
        contextName: true,
        createdAt: true,
        startedAt: true,
        endedAt: true,
      },
    }),
    db.interviewSession.count({ where }),
  ]);
  return Response.json({ sessions, pagination: { ...page, total } });
}

export const GET = apiRoute(handleGET);

const startSchema = z.object({
  scenario: z.string().trim().min(1),
  /** A learner with an open assignment for this role play; omitted: the call runs as the key's trainer (org pays). */
  userId: z.string().trim().min(1).optional(),
  /** The name of the person talking, given back as participantName. */
  name: z.string().trim().min(1).max(80).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
}).strict();

/**
 * Start a role-play voice call and get what a browser needs to join it (not in docs/: used by the demo site for now). Runs the
 * same start as the studio (lib/run-session-start.ts): with `userId`, as that learner through their open assignment
 * (their credits); without, as the trainer who created the key (a studio preview, the org's balance, 30 minutes max).
 * Like every call, one live call per person: a new start ends that person's previous call.
 */
async function handlePOST(request: Request) {
  const api = await requireExternalApi(request, "sessions", "write");
  const parsed = startSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return errorResponse(refusals.invalidInput("Send scenario (a role-play slug), and optionally userId, name and idempotencyKey."));
  const { scenario, userId, name, idempotencyKey } = parsed.data;

  const agent = await db.agent.findFirst({ where: { orgId: api.org.id, slug: scenario, kind: "ROLEPLAY", archivedAt: null }, select: { id: true } });
  if (!agent) return errorResponse(refusals.notFound());

  let person: { userId: string; name: string; email: string };
  let shareCode: string | undefined;
  if (userId) {
    const learner = await findOrgLearner(api.org.id, { id: userId });
    if (!learner) return errorResponse(refusals.notFound());
    const assignment = await db.rolePlayAssignment.findFirst({
      where: { orgId: api.org.id, status: { in: ["pending", "used"] }, member: { userId: learner.userId }, deployment: { agentId: agent.id } },
      select: { shareCode: true },
    });
    if (!assignment) return errorResponse(new AppError("assignment_missing", "That learner has no open assignment for this role play. Assign it first.", 409));
    person = { userId: learner.userId, name: learner.name, email: learner.email };
    shareCode = assignment.shareCode;
  } else {
    person = { userId: api.trainer.userId, name: api.trainer.name, email: api.trainer.email };
  }

  const started = await runSessionStart({
    orgId: api.org.id,
    userId: person.userId,
    userName: name ?? person.name,
    userEmail: person.email,
    shareCode,
    agentSlug: shareCode ? undefined : scenario,
    mode: "voice",
    idempotencyKey,
  });
  if (!started.ok) {
    return Response.json({ error: started.error, code: started.code ?? "start_refused" }, { status: started.status });
  }
  if (!started.participantToken || !started.room || !started.voiceUrl) throw new Error("Voice session started without call details");
  const { id, agentSlug, status, secondsLeft } = started.session;
  const persona = await sessionPersonaView(api.org.id, id).catch(() => null);
  return Response.json({
    session: { id, agentSlug, status, secondsLeft, persona },
    // POST the SDP offer to voiceUrl with "Authorization: Bearer <participantToken>" (Pipecat SmallWebRTC).
    voiceUrl: started.voiceUrl,
    iceServers: started.iceServers,
    roomName: started.room,
    participantName: name ?? person.name,
    participantToken: started.participantToken,
  }, { status: 201 });
}

export const POST = apiRoute(handlePOST);
