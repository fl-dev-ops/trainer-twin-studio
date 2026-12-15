import { db } from "@/lib/db";
import { closeInterviewSession } from "@/lib/session-lifecycle";
import { endVoiceCall } from "@/lib/voice";

export async function expirePublicCall(sessionId: string) {
  "use step";
  const row = await db.interviewSession.findFirst({
    where: { id: sessionId, anonymousId: { not: null } },
    select: { id: true, startedAt: true, allowedSeconds: true, voiceHost: true },
  });
  if (!row?.startedAt || row.allowedSeconds == null) return;
  if (row.startedAt.getTime() + row.allowedSeconds * 1000 > Date.now()) throw new Error("Public call deadline has not arrived");
  await endVoiceCall({ sessionId: row.id, voiceHost: row.voiceHost }, { strict: true });
  await closeInterviewSession(row.id, "abandoned");
}
expirePublicCall.maxRetries = 5;
