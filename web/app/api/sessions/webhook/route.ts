import { orgOwnKey } from "@/lib/s3";
import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { finalizeInterviewSession, type SessionEndStatus } from "@/lib/interview-sessions";
import { closeInterviewSession } from "@/lib/session-lifecycle";
import { Prisma } from "@/lib/generated/prisma/client";
import { db } from "@/lib/db";
import { usesAgentTranscript } from "@/lib/session-after";

/** Only the voice agent may call this: it holds the shared service secret. */
function authorized(request: Request) {
  const expected = process.env.COPILOT_SERVICE_SECRET;
  const actual = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!expected || !actual) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

const text = z.string().max(2000).nullish();
const payloadSchema = z.object({
  session_id: z.string().max(200).nullish(),
  sessionId: z.string().max(200).nullish(),
  room_name: z.string().max(200).nullish(),
  status: z.string().max(40).nullish(),
  // spokenAt: when the line was spoken (epoch ms); key moments are placed in the recording with it.
  transcript: z.array(z.object({ role: z.string().max(40), text: z.string().max(50_000), spokenAt: z.number().nonnegative().nullish() }).passthrough()).max(10_000).nullish(),
  report: z.record(z.string(), z.unknown()).nullish(),
  metrics: z.unknown().optional(),
  video_url: text,
  video_s3_key: text,
  audio_url: text,
  audio_s3_key: text,
  participant_identity: text,
});

/**
 * The voice agent's reports (agent/src/calls/report.py, recording.py): the final status and transcript when a call ends,
 * then, separately, the audio recording's key with `report.recordingStartedAt` (epoch ms of its 0:00) once uploaded.
 */
export async function POST(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = payloadSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid webhook payload", issues: parsed.error.issues.slice(0, 5) }, { status: 400 });
  }
  const body = parsed.data;

  let rawSessionId = String(body.session_id || body.sessionId || body.room_name || "").trim();
  if (!rawSessionId) {
    return NextResponse.json({ error: "Missing session_id or room_name" }, { status: 400 });
  }

  // Normalize room name "session-<id>" to id
  if (rawSessionId.startsWith("session-")) {
    rawSessionId = rawSessionId.slice("session-".length);
  }

  const session = await db.interviewSession.findFirst({
    where: {
      OR: [{ id: rawSessionId }, { shareCode: rawSessionId }],
    },
    select: { id: true, orgId: true, agent: { select: { kind: true, data: true } } },
  });

  if (!session) {
    return NextResponse.json({ error: `Session not found: ${rawSessionId}` }, { status: 404 });
  }
  // Twins and new role plays: their report waits for this transcript (the whole conversation), which replaces the browser's.
  const agentTranscript = usesAgentTranscript(session.agent.data, session.agent.kind);

  const requestedStatus: SessionEndStatus | undefined =
    body.status === "COMPLETED"
      ? "completed"
      : body.status === "FAILED" || body.status === "ABANDONED"
        ? "abandoned"
        : undefined;

  const updatedEvidence = {
    ...(body.report ?? {}),
    ...(body.video_url ? { videoUrl: body.video_url } : {}),
    // Only a file under this call's org is kept (practice rule 27).
    ...(orgOwnKey(session.orgId, body.video_s3_key) ? { videoS3Key: body.video_s3_key } : {}),
    ...(body.audio_url ? { audioUrl: body.audio_url } : {}),
    ...(orgOwnKey(session.orgId, body.audio_s3_key) ? { audioS3Key: body.audio_s3_key } : {}),
    ...(body.metrics ? { metrics: body.metrics } : {}),
    ...(agentTranscript ? { transcriptFinal: true } : {}),
  };

  const payload = {
    transcript: body.transcript?.length ? body.transcript as Prisma.InputJsonValue : undefined,
    evidence: updatedEvidence as Prisma.InputJsonValue,
    // Only a file under this call's org is kept (practice rule 27).
    s3AudioKey: orgOwnKey(session.orgId, body.audio_s3_key) ? String(body.audio_s3_key) : undefined,
    replaceTranscript: agentTranscript,
  };
  const finalized = requestedStatus
    ? await closeInterviewSession(session.id, requestedStatus, payload)
    : await finalizeInterviewSession({ sessionId: session.id, ...payload });
  // An end starts the session's end workflow (lib/session-lifecycle.ts); a later final transcript is picked up by the
  // report it is waiting to write.
  if (!finalized) return NextResponse.json({ error: "Session not found" }, { status: 404 });

  return NextResponse.json({ ok: true, sessionId: session.id, status: finalized.finalStatus });
}
