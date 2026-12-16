import {
  DeviceError,
  PipecatClient,
  type BotOutputData,
  type Participant,
  type PipecatClientOptions,
  type RTVIEventCallbacks,
  type RTVIMessage,
  type Tracks,
  type TransportState,
} from "@pipecat-ai/client-js";
import { SmallWebRTCTransport } from "@pipecat-ai/small-webrtc-transport";

/**
 * The browser's side of a voice call, for every call screen (learner session, calibration/twin call, widget).
 *
 * It joins the call on our agent server (agent/src/calls) with Pipecat's client over SmallWebRTC: the learner's mic,
 * camera and screen go up, the agent's voice comes down, and messages go both ways (`send`, `onMessage`). The page
 * gets the address, the token and the ICE servers from the session start (lib/voice.ts on the server).
 */

/** What POST /api/sessions (and the widget and v1 starts) give the browser for a voice call. */
export type CallLaunch = { voiceUrl: string; participantToken: string; iceServers?: RTCIceServer[]; room?: string };

/** The agent, as the page shows it: what it is doing now. */
export type AgentState = "connecting" | "listening" | "thinking" | "speaking";

/** Who is in the call's room (agent/src/calls/room.py): the learner joins first, then the agent is sent in. */
export type RoomState = { learner: "out" | "in"; agent: "out" | "joining" | "in" };

export type CallSnapshot = {
  state: "idle" | "connecting" | "connected" | "ended";
  room: RoomState;
  agent: AgentState;
  micOn: boolean;
  cameraOn: boolean;
  micTrack: MediaStreamTrack | null;
  cameraTrack: MediaStreamTrack | null;
  screenTrack: MediaStreamTrack | null;
  /** The agent's voice as it arrives. */
  agentTrack: MediaStreamTrack | null;
  /** The learner is speaking, as the agent hears it (its turn detection). */
  userSpeaking: boolean;
  /** The browser blocked the agent's audio until the learner interacts with the page. */
  audioBlocked: boolean;
  /** The network dropped; the call is being joined again. */
  reconnecting: boolean;
};

/** The room after one of its events; null for any other message. */
export function roomAfter(room: RoomState, message: Record<string, unknown>): RoomState | null {
  if (message.type !== "room") return null;
  switch (message.event) {
    case "learner.joined":
      return { ...room, learner: "in" };
    case "agent.dispatched":
      return { ...room, agent: "joining" };
    case "agent.joined":
      return { ...room, agent: "in" };
    case "learner.left":
      return { learner: "out", agent: "out" }; // the agent leaves with the learner's connection
    default:
      return null;
  }
}

export type CallHandlers = {
  /** Every message the agent sends: transcript, session-ended, session-moved, latency, whiteboard and screen replies. */
  onMessage?: (message: Record<string, unknown>) => void;
  /** The agent's words as it speaks them (for captions), with whether a new reply has begun. */
  onAgentWords?: (text: string, newReply: boolean) => void;
  /** The learner started speaking. */
  onUserSpeaking?: () => void;
  /** The connection is gone for good (not a brief network drop, which the transport rejoins by itself). */
  onDisconnected?: () => void;
  onError?: (message: string) => void;
};

type MediaManager = NonNullable<NonNullable<ConstructorParameters<typeof SmallWebRTCTransport>[0]>["mediaManager"]>;

/**
 * What an agent message means for the page's call: it ended (completed, or anything else: the learner silent or
 * gone, the brain unavailable), or it moved to another tab, where it goes on (a resume, practice rule 18); null otherwise.
 */
export function callEnding(message: Record<string, unknown>): "completed" | "ended" | "moved" | null {
  if (message.type === "session-moved") return "moved";
  if (message.type !== "session-ended") return null;
  return message.status === "completed" ? "completed" : "ended";
}

const LOCAL: Participant = { id: "local", name: "", local: true };

/**
 * Pipecat sets aside a browser message when the connection's last keep-alive ping is over 3 s old, and may never deliver
 * it. Background tabs slow the transport's own 1 s pings down, so each message goes right after a fresh ping.
 */
type TransportInternals = {
  attemptReconnection(recreatePeerConnection?: boolean): Promise<void>;
  handleReconnectionCompleted(): void;
};

class CallTransport extends SmallWebRTCTransport {
  /** Told when the network dropped and the transport is joining the call again (true), and when it has (false). */
  onReconnecting?: (reconnecting: boolean) => void;

  async attemptReconnection(recreatePeerConnection = false) {
    this.onReconnecting?.(true);
    await (SmallWebRTCTransport.prototype as unknown as TransportInternals).attemptReconnection.call(this, recreatePeerConnection);
  }

  handleReconnectionCompleted() {
    (SmallWebRTCTransport.prototype as unknown as TransportInternals).handleReconnectionCompleted.call(this);
    this.onReconnecting?.(false);
  }

  sendMessage(message: RTVIMessage) {
    const channel = (this as unknown as { dc?: RTCDataChannel | null }).dc;
    if (channel?.readyState === "open") channel.send(`ping: ${Date.now()}`);
    super.sendMessage(message);
  }
}

type TrackKind = "audio" | "video" | "screenVideo";

/**
 * Mic, camera and screen from the browser's own APIs. Pipecat's default media manager runs on Daily's library, which
 * loads a further script; this one gives the transport the same calls.
 */
class BrowserMedia {
  private options?: PipecatClientOptions;
  private callbacks: Partial<RTVIEventCallbacks> = {};
  private onStarted?: (track: MediaStreamTrack, type: TrackKind) => void;
  private onStopped?: (track: MediaStreamTrack, type: TrackKind) => void;
  private mic: MediaStreamTrack | null = null;
  private camera: MediaStreamTrack | null = null;
  private screen: MediaStreamTrack | null = null;
  private micWanted = true;
  private cameraWanted = false;
  private micDevice: MediaDeviceInfo | Record<string, never> = {};
  private cameraDevice: MediaDeviceInfo | Record<string, never> = {};
  private speakerDevice: MediaDeviceInfo | Record<string, never> = {};
  /** The page is told of every change, to redraw its controls. */
  changed: () => void = () => {};

  setClientOptions(options: PipecatClientOptions, override = false) {
    if (this.options && !override) return;
    this.options = options;
    this.callbacks = options.callbacks ?? {};
    this.micWanted = options.enableMic ?? true;
    this.cameraWanted = options.enableCam ?? false;
  }

  registerTrackCallbacks(onStarted: (track: MediaStreamTrack, type: TrackKind) => void, onStopped: (track: MediaStreamTrack, type: TrackKind) => void) {
    this.onStarted = onStarted;
    this.onStopped = onStopped;
  }

  setUserAudioCallback() {}

  get supportsScreenShare() {
    return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
  }

  get mediaSupport() {
    return { mic: true, cam: true, screenShare: this.supportsScreenShare };
  }

  async initialize() {
    await this.start();
  }

  async connect() {
    await this.start();
  }

  async disconnect() {
    for (const track of [this.mic, this.camera, this.screen]) track?.stop();
    this.mic = this.camera = this.screen = null;
    this.changed();
  }

  async interruptBotAudio() {}
  bufferBotAudio() {}

  private async devices(kind: MediaDeviceKind) {
    return (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === kind);
  }
  getAllMics() { return this.devices("audioinput"); }
  getAllCams() { return this.devices("videoinput"); }
  getAllSpeakers() { return this.devices("audiooutput"); }

  async updateMic(deviceId: string) {
    this.micDevice = (await this.getAllMics()).find((device) => device.deviceId === deviceId) ?? {};
    if (this.mic) await this.acquire("audio", true);
  }

  async restartMic() {
    this.micWanted = true;
    await this.acquire("audio", true);
  }

  updateCam(deviceId: string) {
    void this.getAllCams().then(async (cams) => {
      this.cameraDevice = cams.find((device) => device.deviceId === deviceId) ?? {};
      if (this.camera) await this.acquire("video", true);
    });
  }

  updateSpeaker(deviceId: string) {
    this.speakerDevice = { deviceId } as MediaDeviceInfo;
    this.callbacks.onSpeakerUpdated?.(this.speakerDevice as MediaDeviceInfo);
  }

  get selectedMic() { return this.micDevice; }
  get selectedCam() { return this.cameraDevice; }
  get selectedSpeaker() { return this.speakerDevice; }

  /** The last mic change (the client starts it without waiting): VoiceCall.setMic waits on it, and sees its error. */
  micChange: Promise<void> = Promise.resolve();

  enableMic(enable: boolean) {
    this.micWanted = enable;
    this.micChange = (async () => {
      if (enable && !this.mic) await this.acquire("audio");
      if (this.mic) this.mic.enabled = enable; // muted, not stopped: unmuting is immediate
      this.changed();
    })();
    return this.micChange;
  }

  enableCam(enable: boolean) {
    this.cameraWanted = enable;
    if (enable && !this.camera) void this.acquire("video");
    if (!enable && this.camera) this.release("video");
  }

  async enableScreenShare(enable: boolean) {
    if (!enable) {
      if (this.screen) this.release("screenVideo");
      return;
    }
    if (this.screen) return;
    // 1080p at 15 frames a second: enough to read code, and what the recording and the screen observer need.
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15, max: 15 } },
      audio: false,
    });
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error("The screen share has no video");
    track.contentHint = "detail";
    track.addEventListener("ended", () => {
      if (this.screen === track) this.release("screenVideo");
    });
    this.screen = track;
    this.onStarted?.(track, "screenVideo");
    this.callbacks.onScreenTrackStarted?.(track, LOCAL);
    this.changed();
  }

  /**
   * Sound for the call before the mic is on (the scenario's intro video), so the recording has it. It goes up as the
   * mic would: the agent doesn't listen to the learner until its opening has been spoken, which comes after the intro.
   */
  sendBeforeMic(track: MediaStreamTrack) {
    if (!this.mic) this.onStarted?.(track, "audio");
  }

  get isCamEnabled() { return Boolean(this.camera); }
  get isMicEnabled() { return Boolean(this.mic?.enabled); }
  get isSharingScreen() { return Boolean(this.screen); }

  tracks(): Tracks {
    return { local: { audio: this.mic ?? undefined, video: this.camera ?? undefined, screenVideo: this.screen ?? undefined } };
  }

  private async start() {
    if (this.micWanted && !this.mic) await this.acquire("audio");
    if (this.cameraWanted && !this.camera) await this.acquire("video");
  }

  /** Starts (or, `replace`, restarts with the chosen device) the mic or camera and hands it to the transport. */
  private async acquire(type: "audio" | "video", replace = false) {
    const device = type === "audio" ? this.micDevice : this.cameraDevice;
    const deviceId = "deviceId" in device && device.deviceId ? { deviceId: { exact: device.deviceId } } : {};
    let track: MediaStreamTrack | undefined;
    try {
      const stream = await navigator.mediaDevices.getUserMedia(
        type === "audio"
          ? { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...deviceId } }
          : { video: { width: { ideal: 1280 }, height: { ideal: 720 }, ...deviceId } },
      );
      track = type === "audio" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      const kind = name === "NotAllowedError" ? "permissions" : name === "NotFoundError" ? "not-found" : name === "NotReadableError" ? "in-use" : "unknown";
      this.callbacks.onDeviceError?.(new DeviceError([type === "audio" ? "mic" : "cam"], kind, error instanceof Error ? error.message : String(error)));
      throw error;
    }
    if (!track) return;
    const previous = type === "audio" ? this.mic : this.camera;
    if (type === "audio") {
      track.enabled = this.micWanted;
      this.mic = track;
    } else {
      this.camera = track;
    }
    if (previous && replace) previous.stop();
    track.addEventListener("ended", () => {
      if ((type === "audio" ? this.mic : this.camera) === track) this.release(type);
    });
    this.onStarted?.(track, type);
    this.callbacks.onTrackStarted?.(track, LOCAL);
    const settings = track.getSettings();
    const chosen = (await (type === "audio" ? this.getAllMics() : this.getAllCams())).find((item) => item.deviceId === settings.deviceId);
    if (chosen) {
      if (type === "audio") this.callbacks.onMicUpdated?.(chosen);
      else this.callbacks.onCamUpdated?.(chosen);
    }
    this.changed();
  }

  private release(type: TrackKind) {
    const track = type === "audio" ? this.mic : type === "video" ? this.camera : this.screen;
    if (!track) return;
    track.stop();
    if (type === "audio") this.mic = null;
    else if (type === "video") this.camera = null;
    else this.screen = null;
    this.onStopped?.(track, type);
    if (type === "screenVideo") this.callbacks.onScreenTrackStopped?.(track, LOCAL);
    else this.callbacks.onTrackStopped?.(track, LOCAL);
    this.changed();
  }
}

export class VoiceCall {
  private readonly media = new BrowserMedia();
  private readonly client: PipecatClient;
  private readonly audio: HTMLAudioElement | null;
  private snapshot: CallSnapshot = {
    state: "idle", room: { learner: "out", agent: "out" }, agent: "connecting", micOn: false, cameraOn: false, micTrack: null, cameraTrack: null, screenTrack: null,
    agentTrack: null, userSpeaking: false, audioBlocked: false, reconnecting: false,
  };
  private readonly listeners = new Set<() => void>();
  private readonly messageListeners = new Set<(message: Record<string, unknown>) => void>();
  private replyOpen = false;
  private replyDone = "";
  private segment: number | undefined;
  private segmentText = "";
  private leaving = false;
  private clickedAt: number | null = null;

  constructor(private handlers: CallHandlers = {}) {
    this.media.changed = () => this.syncMedia();
    this.audio = typeof document === "undefined" ? null : document.createElement("audio");
    if (this.audio) this.audio.autoplay = true;
    const transport = new CallTransport({ mediaManager: this.media as unknown as MediaManager });
    transport.onReconnecting = (reconnecting) => this.update({ reconnecting });
    this.client = new PipecatClient({
      transport,
      enableMic: false,
      enableCam: false,
      callbacks: {
        onTransportStateChanged: (state) => this.transportState(state),
        onServerMessage: (data) => {
          if (!data || typeof data !== "object") return;
          const room = roomAfter(this.snapshot.room, data as Record<string, unknown>);
          if (room) this.update({ room });
          this.handlers.onMessage?.(data as Record<string, unknown>);
          for (const listener of this.messageListeners) listener(data as Record<string, unknown>);
        },
        onTrackStarted: (track, participant) => {
          if (!participant?.local && track.kind === "audio") this.playAgent(track);
        },
        onBotStartedSpeaking: () => this.update({ agent: "speaking" }),
        onBotStoppedSpeaking: () => {
          this.replyOpen = false;
          this.update({ agent: "listening" });
        },
        onBotLlmStarted: () => {
          if (this.snapshot.agent !== "speaking") this.update({ agent: "thinking" });
        },
        onUserStartedSpeaking: () => {
          this.replyOpen = false;
          this.update({ userSpeaking: true });
          this.handlers.onUserSpeaking?.();
        },
        onUserStoppedSpeaking: () => this.update({ userSpeaking: false, agent: this.snapshot.agent === "speaking" ? "speaking" : "thinking" }),
        onBotOutput: (data: BotOutputData) => this.agentSaid(data),
        onBotDisconnected: () => this.gone(),
        onError: (message) => this.handlers.onError?.(String((message.data as { message?: unknown } | undefined)?.message ?? "Call error")),
      },
    });
  }

  /** Replaces the handlers (a screen's latest callbacks). */
  setHandlers(handlers: CallHandlers) {
    this.handlers = handlers;
  }

  /** For React: useSyncExternalStore(call.subscribe, call.getSnapshot). */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  /** Every message from the agent, for as long as the returned function isn't called. */
  listen(listener: (message: Record<string, unknown>) => void) {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  /** The learner asked for the call (their click): the agent reports the wait from here to its first word. */
  markClicked() {
    this.clickedAt = performance.now();
  }

  async connect(launch: CallLaunch) {
    this.leaving = false; // a screen mounted twice (React's development check) left once before connecting
    this.update({ state: "connecting", room: { learner: "out", agent: "out" } });
    try {
      await this.client.connect({
        webrtcRequestParams: {
          endpoint: launch.voiceUrl,
          headers: new Headers({ Authorization: `Bearer ${launch.participantToken}` }),
        },
        iceConfig: { iceServers: launch.iceServers ?? [] },
      });
    } catch (error) {
      if (!this.leaving) this.update({ state: "idle" });
      throw error;
    }
    this.update({ state: "connected", agent: this.snapshot.agent === "connecting" ? "listening" : this.snapshot.agent });
    // The page's part of the start delay, on its own clock (agent/src/calls/start_timing.py adds the agent's part).
    if (this.clickedAt !== null) {
      this.send("call-timing", { clickToConnectedMs: Math.round(performance.now() - this.clickedAt) });
      this.clickedAt = null;
    }
  }

  /** A message for the agent (calls.call._on_message): begin-opening, end-call, chat-message, answers, surface state. */
  send(type: string, data: Record<string, unknown> = {}) {
    if (this.snapshot.state !== "connected") return false;
    this.client.sendClientMessage(type, data);
    return true;
  }

  /** Resolves once the mic is on (or off), and rejects when the browser refused it. */
  async setMic(enabled: boolean, deviceId?: string) {
    if (deviceId) await this.media.updateMic(deviceId);
    this.client.enableMic(enabled);
    await this.media.micChange;
  }

  /** A fresh mic from this click, when the browser stopped or paused the old one (Safari does); the mic stays on. */
  async restartMic() {
    await this.media.restartMic();
    this.client.enableMic(true);
    await this.media.micChange;
  }

  async setCamera(enabled: boolean, deviceId?: string) {
    if (deviceId) this.media.updateCam(deviceId);
    this.client.enableCam(enabled);
  }

  async setSpeaker(deviceId: string) {
    const element = this.audio as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    await element?.setSinkId?.(deviceId);
  }

  /** Asks to share the screen; resolves with what was shared ("monitor" is a whole screen). */
  async shareScreen(): Promise<string | undefined> {
    await this.media.enableScreenShare(true);
    return this.snapshot.screenTrack?.getSettings().displaySurface;
  }

  async stopScreenShare() {
    await this.media.enableScreenShare(false);
  }

  /** The intro video's sound, into the call until the mic is turned on (BrowserMedia.sendBeforeMic). */
  playIntoCall(track: MediaStreamTrack) {
    this.media.sendBeforeMic(track);
  }

  /** After a click: browsers play audio only once the page has been interacted with. */
  async resumeAudio() {
    await this.audio?.play().then(() => this.update({ audioBlocked: false })).catch(() => {});
  }

  /** Leaves the call (the agent keeps it for a rejoin until it ends it). */
  async disconnect() {
    this.leaving = true;
    await this.client.disconnect().catch(() => {});
    await this.media.disconnect();
    if (this.audio) this.audio.srcObject = null;
    this.update({ state: "ended", agentTrack: null });
  }

  private transportState(state: TransportState) {
    if ((state === "disconnected" || state === "error") && this.snapshot.state === "connected") this.gone();
  }

  private gone() {
    if (this.snapshot.state === "ended") return;
    const unexpected = !this.leaving;
    void this.media.disconnect();
    this.update({ state: "ended", agent: "listening", userSpeaking: false });
    if (unexpected) this.handlers.onDisconnected?.();
  }

  private playAgent(track: MediaStreamTrack) {
    if (!this.audio) return;
    this.update({ agentTrack: track });
    this.audio.srcObject = new MediaStream([track]);
    void this.audio.play().then(() => this.update({ audioBlocked: false })).catch(() => this.update({ audioBlocked: true }));
  }

  /**
   * Words as the voice speaks them (the agent gives each sentence's word times): Pipecat reports each sentence as a
   * segment, its spoken part growing word by word. The caption is the reply so far.
   */
  private agentSaid(data: BotOutputData) {
    if (!data.will_be_spoken || data.spoken_status === "new") return;
    const spoken = data.spoken_progress?.accumulated_text ?? data.text;
    const newReply = !this.replyOpen;
    if (newReply) {
      this.replyOpen = true;
      this.replyDone = this.segmentText = "";
      this.segment = data.segment_id;
    }
    if (data.segment_id !== this.segment) {
      this.replyDone = `${this.replyDone} ${this.segmentText}`.trim();
      this.segment = data.segment_id;
    }
    this.segmentText = spoken;
    this.handlers.onAgentWords?.(`${this.replyDone} ${spoken}`.trim(), newReply);
  }

  private syncMedia() {
    const tracks = this.media.tracks().local;
    this.update({
      micOn: this.media.isMicEnabled,
      micTrack: tracks.audio ?? null,
      cameraOn: this.media.isCamEnabled,
      cameraTrack: tracks.video ?? null,
      screenTrack: tracks.screenVideo ?? null,
    });
  }

  private update(change: Partial<CallSnapshot>) {
    const next = { ...this.snapshot, ...change };
    if (Object.entries(change).every(([key, value]) => this.snapshot[key as keyof CallSnapshot] === value)) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}
