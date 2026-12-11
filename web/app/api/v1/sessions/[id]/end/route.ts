import { errorResponse, refusals } from "@/lib/errors";
import { db } from "@/lib/db";
import { requireExternalApi, apiRoute } from "@/lib/external-api";
import { closeLiveKitSession } from "@/lib/livekit";
import { closeInterviewSession } from "@/lib/session-lifecycle";

type Params = { params: Promise<{ id: string }> };

/** How long to wait for the voice agent's own end (with its transcript) before ending the call here. */
const AGENT_END_WAIT_MS = 15_000;
const LIVE = ["activating", "active"];

/**
 * End a role-play call started with POST /api/v1/sessions (not in docs/: used by the demo site for now), like the
 * learner's End button. There is no browser to save the transcript, so the call's room is closed first: the voice agent
 * then sends its full transcript and ends the call as completed (api/sessions/webhook), which charges it and writes
 * the report. If the agent doesn't answer in time, the call is ended here. Safe to repeat: an ended call answers with
 * its status.
 */
async function handlePOST(request: Request, { params }: Params) {
  const api = await requireExternalApi(request, "sessions", "write");
  const { id } = await params;
  const where = { id, orgId: api.org.id, deletedAt: null, agent: { kind: "ROLEPLAY" as const } };
  const session = await db.interviewSession.findFirst({
    where,
    select: { id: true, status: true, livekitRoom: true, livekitDispatchId: true, videoEgressId: true },
  });
  if (!session) return errorResponse(refusals.notFound());
  if (!LIVE.includes(session.status)) return Response.json({ session: { id: session.id, status: session.status } });

  await closeLiveKitSession({ room: session.livekitRoom ?? session.id, dispatchId: session.livekitDispatchId, videoEgressId: session.videoEgressId });
  const deadline = Date.now() + AGENT_END_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const current = await db.interviewSession.findFirst({ where, select: { status: true } });
    if (current && !LIVE.includes(current.status)) return Response.json({ session: { id: session.id, status: current.status } });
  }
  const ended = await closeInterviewSession(session.id, "completed");
  return Response.json({ session: { id: session.id, status: ended?.finalStatus ?? "completed" } });
}

export const POST = apiRoute(handlePOST);
