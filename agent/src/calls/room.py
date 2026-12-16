"""A call's room, as events: like LiveKit's room and participant events, and its agent dispatch.

SmallWebRTC has no media server, so the learner's connection lands in this call's process: that process is the room.
The room says what happens in it, in order, each event once per connection:

    room.created      the web reserved the call (POST /calls)
    learner.joined    the learner's network connection is up (the agent is not in the room yet)
    agent.dispatched  the dispatcher sent the agent in
    agent.joined      the agent's pipeline is ready: it hears and can speak (the page gets bot-ready)
    agent.first_word  the agent began to speak, the first time in the call
    learner.left      the learner's connection ended (they may come back within the rejoin window)

A dispatch rule decides when the agent joins (AGENT_DISPATCH). Listeners hear every event: the page (status text),
the log ([room] lines) and the call's start span in Langfuse.
"""

from __future__ import annotations

import inspect
import json
import os
import time
from collections.abc import Awaitable, Callable
from typing import Any

from loguru import logger

EVENTS = ("room.created", "learner.joined", "agent.dispatched", "agent.joined", "agent.first_word", "learner.left")
RULES = ("after-learner",)  # the agent joins once the learner is in; others (agent first, on request) can come later

Listener = Callable[[dict[str, Any]], Awaitable[None] | None]


def dispatch_rule() -> str:
    rule = os.getenv("AGENT_DISPATCH", "").strip() or RULES[0]
    if rule not in RULES:
        raise ValueError(f"AGENT_DISPATCH must be one of {', '.join(RULES)}")
    return rule


class Room:
    def __init__(self, session_id: str, *, clock: Callable[[], float] = time.monotonic) -> None:
        self.session_id = session_id
        self._clock = clock
        self._opened: float | None = None
        self._listeners: dict[str, list[Listener]] = {}
        self.timeline: dict[str, int] = {}  # each event's first time, in ms since room.created

    def on(self, event: str, listener: Listener) -> None:
        """Hear one event ("*" for all)."""
        if event != "*" and event not in EVENTS:
            raise ValueError(f"Unknown room event {event}")
        self._listeners.setdefault(event, []).append(listener)

    def mark(self, event: str, **details: Any) -> dict[str, Any]:
        """Records the event now; listeners hear it from notify(). For code that cannot wait (a frame observer)."""
        if event not in EVENTS:
            raise ValueError(f"Unknown room event {event}")
        now = self._clock()
        if self._opened is None:
            self._opened = now
        at_ms = round((now - self._opened) * 1000)
        self.timeline.setdefault(event, at_ms)
        record = {"event": event, "atMs": at_ms, **details}
        logger.info("[room] {}", json.dumps({"sessionId": self.session_id, **record}))
        return record

    async def notify(self, record: dict[str, Any]) -> None:
        # Those hearing every event (the page, the log) first: one acting on it (the dispatcher) emits the next event,
        # and they must hear this one before that one.
        for listener in [*self._listeners.get("*", []), *self._listeners.get(record["event"], [])]:
            try:
                result = listener(record)
                if inspect.isawaitable(result):
                    await result
            except Exception as error:  # one listener's failure must not stop the others, or the call
                logger.opt(exception=error).error("Room {}: a listener of {} failed", self.session_id, record["event"])

    async def emit(self, event: str, **details: Any) -> dict[str, Any]:
        record = self.mark(event, **details)
        await self.notify(record)
        return record

    def steps(self) -> dict[str, int]:
        """The time each step took (ms): room to learner, learner to agent, agent to its first word."""
        t = self.timeline
        pairs = {
            "roomToLearnerMs": ("room.created", "learner.joined"),
            "learnerToAgentMs": ("learner.joined", "agent.joined"),
            "agentToFirstWordMs": ("agent.joined", "agent.first_word"),
        }
        return {name: t[end] - t[start] for name, (start, end) in pairs.items() if start in t and end in t}
