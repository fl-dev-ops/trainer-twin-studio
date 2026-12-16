"use client";

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { VoiceCall, type CallHandlers, type CallSnapshot } from "@/lib/voice-client";

/** The call a screen is in, for the tiles and controls inside it (lib/voice-client.ts). */
const CallContext = createContext<VoiceCall | null>(null);

export function VoiceCallProvider({ call, children }: { call: VoiceCall; children: ReactNode }) {
  return <CallContext.Provider value={call}>{children}</CallContext.Provider>;
}

export function useVoiceCall(): VoiceCall | null {
  return useContext(CallContext);
}

const IDLE: CallSnapshot = {
  state: "idle",
  room: { learner: "out", agent: "out" },
  agent: "connecting", micOn: false, cameraOn: false, micTrack: null, cameraTrack: null, screenTrack: null,
  agentTrack: null, userSpeaking: false, audioBlocked: false, reconnecting: false,
};
const nothing = () => () => {};

/** What the call is doing now: the agent's state, the learner's mic and camera. Redraws when it changes. */
export function useCallState(call: VoiceCall | null = null): CallSnapshot {
  const fromContext = useVoiceCall();
  const current = call ?? fromContext;
  return useSyncExternalStore(current?.subscribe ?? nothing, current?.getSnapshot ?? (() => IDLE), () => IDLE);
}

/**
 * One call for the life of the screen. `handlers` are read when each event comes, so they may change every render.
 * Leaving the screen leaves the call.
 */
export function useNewVoiceCall(handlers: CallHandlers): VoiceCall {
  const [call] = useState(() => new VoiceCall());
  useEffect(() => {
    call.setHandlers(handlers);
  });
  useEffect(() => () => void call.disconnect(), [call]);
  return call;
}

/** A local video track in a <video>, mirrored like a mirror (the learner's own camera). */
export function LocalVideo({ track, className }: { track: MediaStreamTrack; className?: string }) {
  const element = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!element.current) return;
    element.current.srcObject = new MediaStream([track]);
  }, [track]);
  return <video ref={element} autoPlay muted playsInline className={className} />;
}
