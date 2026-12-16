import { expect, test } from "bun:test";
import { roomAfter, type RoomState } from "@/lib/voice-client";

test("the room follows its events: learner in, then the agent joining, then in; both out when the learner leaves", () => {
  let room: RoomState = { learner: "out", agent: "out" };
  const seen: RoomState[] = [];
  for (const event of ["room.created", "learner.joined", "agent.dispatched", "agent.joined", "learner.left"]) {
    room = roomAfter(room, { type: "room", event }) ?? room;
    seen.push(room);
  }
  expect(seen).toEqual([
    { learner: "out", agent: "out" },
    { learner: "in", agent: "out" },
    { learner: "in", agent: "joining" },
    { learner: "in", agent: "in" },
    { learner: "out", agent: "out" },
  ]);
  expect(roomAfter(room, { type: "transcript", role: "assistant" })).toBeNull();
});
