import { createHash } from "node:crypto";
import { AppError } from "@/lib/errors";

/**
 * Voice calls run on our agent server (agent/src/calls/server.py). The web reserves a call there with the call's
 * settings and gets a token for that one call; the browser then connects to the agent directly with it (WebRTC).
 *
 *   VOICE_AGENT_URL         where the web reaches the agent server
 *   VOICE_AGENT_PUBLIC_URL  where browsers reach it (default: VOICE_AGENT_URL)
 *   VOICE_ICE_SERVERS       JSON list of RTCIceServer for browsers (default: a public STUN server)
 */
export type VoiceConfig = { url: string; publicUrl: string; secret: string; iceServers: VoiceIceServer[] };
export type VoiceIceServer = { urls: string | string[]; username?: string; credential?: string };

const DEFAULT_ICE_SERVERS: VoiceIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
const REQUEST_TIMEOUT_MS = 20_000;

function httpUrl(value: string | undefined, name: string): string {
  const url = value?.trim().replace(/\/+$/, "") ?? "";
  if (!/^https?:\/\//.test(url)) throw new Error(`${name} must start with http:// or https://`);
  return url;
}

function iceServers(value: string | undefined): VoiceIceServer[] {
  if (!value?.trim()) return DEFAULT_ICE_SERVERS;
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed) || !parsed.every((item) => item && typeof item === "object" && "urls" in item)) {
    throw new Error("VOICE_ICE_SERVERS must be a JSON list of {urls, username?, credential?}");
  }
  return parsed as VoiceIceServer[];
}

export function getVoiceConfig(env: NodeJS.ProcessEnv = process.env): VoiceConfig {
  const missing = ["VOICE_AGENT_URL", "COPILOT_SERVICE_SECRET"].filter((key) => !env[key]?.trim());
  if (missing.length) throw new Error(`Voice calls are not configured: missing ${missing.join(", ")}`);
  const url = httpUrl(env.VOICE_AGENT_URL, "VOICE_AGENT_URL");
  return {
    url,
    publicUrl: env.VOICE_AGENT_PUBLIC_URL?.trim() ? httpUrl(env.VOICE_AGENT_PUBLIC_URL, "VOICE_AGENT_PUBLIC_URL") : url,
    secret: env.COPILOT_SERVICE_SECRET!.trim(),
    iceServers: iceServers(env.VOICE_ICE_SERVERS),
  };
}

/** Stored instead of the call token: the whiteboard routes check a browser's token against it. */
export function voiceTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The name the call knows the learner by; whiteboard results are signed for it. */
export function participantIdentity(userId: string): string {
  return `user-${userId}`;
}

async function agentRequest(host: string, path: string, body: unknown, secret: string): Promise<Response> {
  return fetch(`${host}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });
}

export type VoiceCall = {
  /** For the browser: this call's token, the address to connect to, and how to get through networks. */
  token: string;
  room: string;
  offerUrl: string;
  iceServers: VoiceIceServer[];
  /** Kept on the session: which agent server has the call, and the hash of its token. */
  voiceHost: string;
  voiceTokenHash: string;
};

/** Reserves the call on the agent server. Asking again for a call it already has returns the same token. */
export async function startVoiceCall(input: {
  sessionId: string;
  userId: string;
  runtimeToken: string;
  orgId: string;
  agentSlug?: string;
  holdOpening?: boolean;
  voice?: string;
  /** Unix seconds when the call must end (the learner's minutes); the agent ends it then. */
  endsAt?: number;
  /** TWIN or ROLEPLAY: which goodbye the agent says before it ends the call at endsAt. */
  agentKind?: string;
  anonymous?: boolean;
  /** The persona this call plays. */
  personaName?: string;
}): Promise<VoiceCall> {
  const config = getVoiceConfig();
  const settings = {
    sessionId: input.sessionId,
    orgId: input.orgId,
    runtimeToken: input.runtimeToken,
    userId: input.anonymous ? "" : input.userId,
    participant_identity: participantIdentity(input.userId),
    hold_opening: Boolean(input.holdOpening),
    ...(input.agentSlug ? { agentSlug: input.agentSlug } : {}),
    ...(input.voice ? { voice: input.voice } : {}),
    ...(input.endsAt ? { ends_at: input.endsAt } : {}),
    ...(input.agentKind ? { agent_kind: input.agentKind } : {}),
    ...(input.anonymous ? { anonymous: true } : {}),
    ...(input.personaName ? { persona_name: input.personaName } : {}),
  };
  const startedAt = Date.now();
  const response = await agentRequest(config.url, "/calls", settings, config.secret);
  if (response.status === 503) {
    throw new AppError("voice_unavailable", "All voice lines are busy right now. Try again in a minute.", 503);
  }
  if (!response.ok) throw new Error(`The voice agent refused the call: HTTP ${response.status}`);
  const answer = await response.json() as { id?: unknown; token?: unknown };
  if (typeof answer.id !== "string" || typeof answer.token !== "string") throw new Error("The voice agent's answer is invalid");
  console.log(`[EXT-API:voice] call reserved session=${input.sessionId} elapsed_ms=${Date.now() - startedAt}`);
  return {
    token: answer.token,
    room: answer.id,
    offerUrl: `${config.publicUrl}/calls/${encodeURIComponent(answer.id)}/offer`,
    iceServers: config.iceServers,
    voiceHost: config.url,
    voiceTokenHash: voiceTokenHash(answer.token),
  };
}

/**
 * Ends the call on its agent server; the agent finishes the sentence it is speaking and reports as usual.
 * A call the agent no longer has counts as ended. Other errors: ignored by default; `strict` throws them so a workflow
 * step retries.
 */
export async function endVoiceCall(
  input: { sessionId: string; voiceHost?: string | null },
  options: { strict?: boolean } = {},
): Promise<void> {
  let host = input.voiceHost;
  try {
    const config = getVoiceConfig();
    host ||= config.url;
    const response = await agentRequest(host, `/calls/${encodeURIComponent(input.sessionId)}/end`, {}, config.secret);
    if (!response.ok && response.status !== 404) throw new Error(`Ending the call failed: HTTP ${response.status}`);
  } catch (error) {
    if (options.strict) throw error;
  }
}
