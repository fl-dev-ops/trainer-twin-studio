import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as next from "next/server";
import { POST } from "@/app/api/sessions/finalize/route";
import { LearnerMemoryService } from "@/lib/learner-memory";
import * as usage from "@/lib/schedule-org-credits";
import * as ending from "@/lib/session-end";
import * as identity from "@/lib/session-user";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";

describe.skipIf(!localMinutesDb)("calibration session finalize (real PostgreSQL)", () => {
  let f: MinutesFixture;
  let getCollection: ReturnType<typeof spyOn<typeof LearnerMemoryService, "getCollection">>;
  let addMemory: ReturnType<typeof spyOn<typeof LearnerMemoryService, "addMemory">>;
  const spies: { mockRestore(): void }[] = [];
  const callbacks: (() => unknown)[] = [];
  const transcript = [
    { speaker: "learner", text: "How should I follow up with the buyer?" },
    { speaker: "twin", text: "Ask when they have time to talk." },
  ];

  beforeEach(async () => {
    f = minutesFixture();
    await f.create();
    getCollection = spyOn(LearnerMemoryService, "getCollection").mockResolvedValue(null as never);
    addMemory = spyOn(LearnerMemoryService, "addMemory").mockResolvedValue(undefined);
    spies.push(
      getCollection,
      addMemory,
      spyOn(identity, "resolveSessionUser").mockResolvedValue({
        org: { ...f.org, accentColor: null }, user: f.trainer, signInUrl: "/sign-in",
      }),
      spyOn(next, "after").mockImplementation((task) => {
        if (typeof task !== "function") throw new Error("Expected an after callback");
        callbacks.push(task);
      }),
      spyOn(ending, "startSessionEnd").mockResolvedValue(undefined),
      spyOn(usage, "scheduleOrgUsage").mockResolvedValue(undefined),
    );
  });

  afterEach(async () => {
    for (const spy of spies.splice(0).reverse()) spy.mockRestore();
    callbacks.length = 0;
    await f.clean();
  });

  const visit = (mode: "chat" | "voice") => db.$transaction(async (tx) => {
    const run = mode === "chat" ? await tx.calibrationRun.create({ data: {
      orgId: f.org.id, agentId: f.twin.id, createdByUserId: f.trainer.id, createdByRole: "coach", method: "cards",
    } }) : null;
    const session = await tx.interviewSession.create({ data: {
      orgId: f.org.id, userId: f.trainer.id, agentId: f.twin.id, agentSlug: f.twin.slug, agentVersion: 1,
      personaSlug: f.org.slug, personaVersion: 1, shareCode: randomUUID(), mode, status: "active",
      startedAt: new Date(), allowedSeconds: null, chargesOrg: false,
    } });
    await tx.twinCalibration.create({ data: { sessionId: session.id, createdByUserId: f.trainer.id, runId: run?.id } });
    return session;
  });

  const finalize = async (sessionId: string) => {
    const response = await POST(new Request("http://test/api/sessions/finalize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, status: "completed", transcript }),
    }));
    for (const callback of callbacks.splice(0)) await callback();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    return db.interviewSession.findUniqueOrThrow({ where: { id: sessionId } });
  };

  test("finalizes a cards visit without saving its supplied transcript or calling learner memory", async () => {
    const session = await visit("chat");
    expect(await finalize(session.id)).toMatchObject({ status: "completed", transcript: null });
    expect(getCollection).not.toHaveBeenCalled();
    expect(addMemory).not.toHaveBeenCalled();
  });

  test("finalizing a voice calibration still saves its supplied transcript", async () => {
    const session = await visit("voice");
    expect(await finalize(session.id)).toMatchObject({ status: "completed", transcript });
  });
});
