import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { callEnding } from "@/lib/voice-client";

// The page's side of a call ending (lib/voice-client.ts callEnding), and where the session screen uses it.
const source = readFileSync(new URL("../../components/session-view.tsx", import.meta.url), "utf8");

test("a call taken over by another tab moves there; it is never ended from the old tab", () => {
  expect(callEnding({ type: "session-moved" })).toBe("moved");
  expect(source).toContain('if (ending === "moved") movedAway = true;');
  expect(source).toContain("if (endingRef.current || movedAway) return;");
});

test.each([
  ["completed", "completed"],
  ["abandoned", "ended"],
  ["failed", "ended"],
])("an agent ending with status %s ends the page's call as %s", (status, expected) => {
  expect(callEnding({ type: "session-ended", status, reason: "x" })).toBe(expected as "completed" | "ended");
});

test("other messages don't end anything", () => {
  for (const type of ["transcript", "latency", "whiteboard_answer_status", undefined]) expect(callEnding({ type })).toBeNull();
});

test("only the browser still connected to the call consumes workspace commands or reports UI state", () => {
  expect(source).toContain('const workspaceConnected = callState.state === "connected"');
  expect(source).toContain("active={workspaceConnected && (introSrc ? introDone : true)}");
  expect(source).toContain("if (!connection || ended || !workspaceConnected) return");
});
