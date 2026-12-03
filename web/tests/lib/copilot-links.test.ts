import { expect, test } from "bun:test";
import { studioPath } from "@/lib/copilot-links";

const origin = "https://dash.trainertwin.com";

test("the studio's own pages stay links", () => {
  expect(studioPath("/twin/olga/calibration", origin)).toBe("/twin/olga/calibration");
  expect(studioPath("https://dash.trainertwin.com/sessions/abc?x=1#t", origin)).toBe("/sessions/abc?x=1#t");
});

test("anything else is not a link", () => {
  for (const href of [
    "https://evil.example/login", "//evil.example/x", "/\\evil.example", "http://dash.trainertwin.com/x",
    "https://dash.trainertwin.com.evil.example/x", "javascript:alert(1)", "mailto:a@b.c", "data:text/html,hi", "", undefined, "not a url",
  ]) expect(studioPath(href, origin)).toBeNull();
});
