import type { CallHandlers, CallLaunch, CallSnapshot } from "../../lib/voice-client";

/** As lib/voice-client.ts callEnding (copied: importing it would bring the real call into the test bundle). */
export function callEnding(message: Record<string, unknown>): "completed" | "ended" | "moved" | null {
  if (message.type === "session-moved") return "moved";
  if (message.type !== "session-ended") return null;
  return message.status === "completed" ? "completed" : "ended";
}

/**
 * Stands in for lib/voice-client.ts in the hosted widget's browser tests (widgets/e2e/build-hosted.ts): no call is
 * made, and the test drives what the agent does through window.__widgetRoom.
 */
export type WidgetRoomDriver = {
  connects: number;
  disconnects: number;
  microphone: boolean[];
  audioStarts: number;
  levels: (agent: number, microphone: number) => void;
  blockPlayback: () => void;
  caption: (id: string, text: string, speaker?: "agent" | "visitor", final?: boolean) => void;
  agentState: (state: "listening" | "thinking" | "speaking") => void;
  attachAudio: () => void;
  detachAudio: () => void;
  reconnecting: () => void;
  reconnected: () => void;
  dropConnection: () => void;
  resolveConnect: () => void;
};

export type WidgetFetch = { path: string; credentials: RequestCredentials };

declare global {
  interface Window {
    __widgetRoom?: WidgetRoomDriver;
    __widgetConnectPending?: boolean;
    __widgetFetches?: WidgetFetch[];
    __widgetMicrophoneRequests?: number;
    __widgetMessages?: unknown[];
  }
}

/** A track the fake call reports, at the level the test sets (fake-call-waves.ts reads it). */
export type FakeTrack = MediaStreamTrack & { volume: number };

function fakeTrack(): FakeTrack {
  return { kind: "audio", enabled: true, readyState: "live", volume: 0 } as unknown as FakeTrack;
}

export class VoiceCall {
  private handlers: CallHandlers = {};
  private readonly listeners = new Set<() => void>();
  private releaseConnect: (() => void) | undefined;
  private audio: HTMLAudioElement | null = null;
  private readonly agent = fakeTrack();
  private readonly mic = fakeTrack();
  private lastCaption = "";
  private snapshot: CallSnapshot = {
    state: "idle", room: { learner: "in", agent: "in" }, agent: "listening", micOn: false, cameraOn: false, micTrack: null, cameraTrack: null,
    screenTrack: null, agentTrack: null, userSpeaking: false, audioBlocked: false, reconnecting: false,
  };
  private readonly driver: WidgetRoomDriver = {
    connects: 0,
    disconnects: 0,
    microphone: [],
    audioStarts: 0,
    levels: (agent, microphone) => {
      this.agent.volume = agent;
      this.mic.volume = microphone;
    },
    blockPlayback: () => this.update({ audioBlocked: true }),
    caption: (id, text, speaker = "agent", final = true) => {
      if (speaker === "visitor") {
        this.handlers.onMessage?.({ type: "transcript", role: "user", text });
        return;
      }
      // The same id again is the same reply, growing (as the agent's words do while it speaks).
      const newReply = id !== this.lastCaption;
      this.lastCaption = id;
      this.handlers.onAgentWords?.(text, newReply);
      if (final) this.handlers.onMessage?.({ type: "transcript", role: "trainer", text });
    },
    agentState: (state) => this.update({ agent: state }),
    attachAudio: () => {
      this.audio = document.createElement("audio");
      this.audio.dataset.widgetFixture = "remote-audio";
      document.body.append(this.audio);
      this.update({ agentTrack: this.agent });
    },
    detachAudio: () => {
      this.audio?.remove();
      this.audio = null;
      this.update({ agentTrack: null });
    },
    reconnecting: () => this.update({ reconnecting: true }),
    reconnected: () => this.update({ reconnecting: false }),
    dropConnection: () => {
      this.update({ state: "ended" });
      this.handlers.onDisconnected?.();
    },
    resolveConnect: () => this.releaseConnect?.(),
  };

  constructor(handlers: CallHandlers = {}) {
    this.handlers = handlers;
    window.__widgetRoom = this.driver;
  }

  setHandlers(handlers: CallHandlers) {
    this.handlers = handlers;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  listen() {
    return () => {};
  }

  markClicked() {}

  async connect(launch: CallLaunch) {
    void launch;
    this.driver.connects++;
    if (window.__widgetConnectPending) {
      await new Promise<void>((resolve) => { this.releaseConnect = resolve; });
    }
    this.update({ state: "connected" });
  }

  send() {
    return this.snapshot.state === "connected";
  }

  async setMic(enabled: boolean) {
    this.driver.microphone.push(enabled);
    this.mic.enabled = enabled;
    this.update({ micOn: enabled, micTrack: this.mic });
  }

  async resumeAudio() {
    this.driver.audioStarts++;
    this.update({ audioBlocked: false });
  }

  async disconnect() {
    this.driver.disconnects++;
    this.releaseConnect?.();
    this.audio?.remove();
    this.audio = null;
    this.update({ state: "ended", agentTrack: null });
  }

  private update(change: Partial<CallSnapshot>) {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}
