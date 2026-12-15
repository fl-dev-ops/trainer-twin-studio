import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { verifyCallRequest } from "@/lib/whiteboard-submission";
import { voiceTokenHash } from "@/lib/voice";
import { localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";

const asked = (token?: string) => new Request("http://web.test/api/whiteboard-upload", {
  method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {},
});

// The browser of a live call proves itself with that call's token (lib/voice.ts); the web keeps only its hash.
describe.skipIf(!localMinutesDb)("whiteboard requests carry the call's token (real database)", () => {
  let f: MinutesFixture;
  beforeEach(async () => { f = minutesFixture(); await f.create(); });
  afterEach(async () => { await f?.clean(); });

  test("only this live call's token passes, and it names the learner the agent knows", async () => {
    const session = await f.session({ status: "active", endedAt: null, voiceTokenHash: voiceTokenHash("call-token") });
    expect(await verifyCallRequest(asked("call-token"), session.id)).toBe(`user-${f.learner.id}`);
    expect(await verifyCallRequest(asked("another-token"), session.id)).toBeNull();
    expect(await verifyCallRequest(asked(), session.id)).toBeNull();
    const other = await f.session({ status: "active", endedAt: null, voiceTokenHash: voiceTokenHash("other-call") });
    expect(await verifyCallRequest(asked("call-token"), other.id)).toBeNull();
  });

  test("an ended call, or one that never reached the agent, accepts nothing", async () => {
    const ended = await f.session({ status: "completed", voiceTokenHash: voiceTokenHash("call-token") });
    expect(await verifyCallRequest(asked("call-token"), ended.id)).toBeNull();
    const unconnected = await f.session({ status: "active", endedAt: null });
    expect(await verifyCallRequest(asked("call-token"), unconnected.id)).toBeNull();
  });
});
