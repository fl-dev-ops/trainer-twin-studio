import type { FakeTrack } from "./fake-voice-call";
export { drawCallWaves, MIC_NOISE_GATE, nextLevel } from "../../../shared/call-waves";

/** The fake call's tracks have the level the test set (window.__widgetRoom.levels), not real audio. */
export function trackLevel(track: MediaStreamTrack) {
  const context = new AudioContext();
  return {
    context,
    volume: () => (track.enabled ? (track as FakeTrack).volume : 0),
    stop: () => void context.close().catch(() => {}),
  };
}
