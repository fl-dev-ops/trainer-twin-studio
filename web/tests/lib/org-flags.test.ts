import { describe, expect, test } from "bun:test";
import { parseHideRoleplay, parseHideTwin } from "@/lib/org";

describe("parseHideRoleplay", () => {
  test("only an explicit true hides role play", () => {
    expect(parseHideRoleplay('{"hideRoleplay":true,"accentColor":"#000"}')).toBe(true);
    expect(parseHideRoleplay('{"hideRoleplay":"true"}')).toBe(false);
    expect(parseHideRoleplay('{"accentColor":"#000"}')).toBe(false);
    expect(parseHideRoleplay(null)).toBe(false);
    expect(parseHideRoleplay("not json")).toBe(false);
  });
});

describe("parseHideTwin", () => {
  test("only an explicit true hides twin", () => {
    expect(parseHideTwin('{"hideTwin":true,"accentColor":"#000"}')).toBe(true);
    expect(parseHideTwin('{"hideTwin":"true"}')).toBe(false);
    expect(parseHideTwin('{"hideRoleplay":true}')).toBe(false);
    expect(parseHideTwin(null)).toBe(false);
    expect(parseHideTwin("not json")).toBe(false);
  });
});
