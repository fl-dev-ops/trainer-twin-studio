/**
 * Stands in for Daily's library (@daily-co/daily-js; see next.config.ts and widgets/build.ts). Pipecat's SmallWebRTC
 * transport imports it for its default media manager, which our calls never use: they pass their own
 * (lib/voice-client.ts). This keeps Daily out of the browser bundles.
 */
const daily = {
  getCallInstance() {
    return undefined;
  },
  createCallObject(): never {
    throw new Error("Daily's library is not part of this app: pass a media manager to the transport");
  },
};

export default daily;
