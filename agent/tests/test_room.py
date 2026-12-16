"""The call's room: its events in order, the dispatcher, and the learner waiting for the agent."""

import asyncio

import pytest
from pyee.asyncio import AsyncIOEventEmitter

from calls import call as call_module
from calls.room import Room, dispatch_rule
from calls.settings import CallSettings

SETTINGS = CallSettings(sessionId="s1", orgId="org", runtimeToken="agent-only", participant_identity="user-1")


class Clock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now


async def test_events_are_timed_from_the_room_and_each_step_measured():
    clock = Clock()
    room = Room("s1", clock=clock)
    heard = []
    room.on("*", lambda record: heard.append((record["event"], record["atMs"])))
    for event, at in (("room.created", 100.0), ("learner.joined", 100.6), ("agent.joined", 101.0), ("agent.first_word", 103.5)):
        clock.now = at
        await room.emit(event)
    assert heard == [("room.created", 0), ("learner.joined", 600), ("agent.joined", 1000), ("agent.first_word", 3500)]
    assert room.steps() == {"roomToLearnerMs": 600, "learnerToAgentMs": 400, "agentToFirstWordMs": 2500}


async def test_a_failing_listener_does_not_stop_the_others():
    room, heard = Room("s1"), []

    def broken(_record):
        raise RuntimeError("page gone")

    room.on("learner.joined", broken)
    room.on("learner.joined", lambda record: heard.append(record["event"]))
    await room.emit("learner.joined")
    assert heard == ["learner.joined"]
    with pytest.raises(ValueError):
        await room.emit("learner.danced")


def test_the_dispatch_rule_defaults_to_after_the_learner(monkeypatch):
    monkeypatch.delenv("AGENT_DISPATCH", raising=False)
    assert dispatch_rule() == "after-learner"
    monkeypatch.setenv("AGENT_DISPATCH", "whenever")
    with pytest.raises(ValueError):
        dispatch_rule()


class Connection:
    """The parts of Pipecat's SmallWebRTCConnection the room uses: aiortc's peer connection, and the data channel."""

    def __init__(self) -> None:
        self.pc = AsyncIOEventEmitter()
        self.pc.connectionState = "connecting"
        self.sent: list[dict] = []
        self.closed = False

    def to(self, state: str) -> None:
        self.pc.connectionState = state
        self.pc.emit("connectionstatechange")

    def send_app_message(self, message: dict) -> None:
        self.sent.append(message)

    async def disconnect(self) -> None:
        self.closed = True


def room_events(connection: Connection) -> list[str]:
    return [m["data"]["event"] for m in connection.sent if m.get("type") == "server-message" and m["data"]["type"] == "room"]


async def until(condition, seconds: float = 2.0) -> None:
    async with asyncio.timeout(seconds):
        while not condition():
            await asyncio.sleep(0.01)


async def test_room_then_learner_then_agent(monkeypatch):
    call = call_module.Call(SETTINGS)
    served = []

    async def serve(connection):
        served.append(connection)
        await call.room.emit("agent.joined")  # the pipeline's start, in the real call

    monkeypatch.setattr(call, "_serve", serve)
    await call.room.emit("room.created")
    connection = Connection()
    await call.join(connection)
    await asyncio.sleep(0.05)
    assert not served  # the learner is not in yet: no agent
    connection.to("connected")
    await until(lambda: served)
    assert served == [connection]
    order = ["room.created", "learner.joined", "agent.dispatched", "agent.joined"]
    assert list(call.room.timeline)[:4] == order  # then learner.left: this stand-in pipeline ends at once
    # The page heard the room's events from the learner's arrival on, before the agent was in.
    assert room_events(connection)[:3] == ["learner.joined", "agent.dispatched", "agent.joined"]


async def test_a_learner_who_never_connects_gets_no_agent(monkeypatch):
    call = call_module.Call(SETTINGS)
    served = []

    async def serve(connection):
        served.append(connection)

    monkeypatch.setattr(call, "_serve", serve)
    connection = Connection()
    await call.join(connection)
    connection.to("failed")
    await until(lambda: connection.closed)
    assert not served and "learner.joined" not in call.room.timeline
