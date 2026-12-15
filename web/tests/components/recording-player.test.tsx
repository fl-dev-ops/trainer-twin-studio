import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordingPlayer } from "@/components/sessions/recording-player";

test("a Pipecat call's recording is its audio, with the id key moments jump in", () => {
  const html = renderToStaticMarkup(<RecordingPlayer sessionId="s 1" hasVideo={false} hasAudio />);
  expect(html).toContain("<audio");
  expect(html).toContain('id="session-recording"');
  expect(html).toContain('src="/api/sessions/s%201/audio"');
  expect(html).not.toContain("<video");
});

test("an older call with a video shows the video, and a call without either shows nothing", () => {
  const html = renderToStaticMarkup(<RecordingPlayer sessionId="s1" hasVideo hasAudio className="aspect-video" />);
  expect(html).toContain('src="/api/sessions/s1/video"');
  expect(html).not.toContain("<audio");
  expect(renderToStaticMarkup(<RecordingPlayer sessionId="s1" hasVideo={false} hasAudio={false} />)).toBe("");
});
