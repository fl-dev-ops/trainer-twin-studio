"""How long a learner waits for the agent's first word, from their click.

Two clocks, never compared: the page measures click to connected (it sends `call-timing` once connected), and the
agent measures from that message's arrival to the first word. The total is their sum. The page counts as connected only
once the agent is ready, later than the network connection, so the agent's own connected time would count that
stretch twice; it is reported on its own (`connectedToFirstWordMs`), with the wait after the opening's release
(`begin-opening`, after the page's countdown or intro)."""

from __future__ import annotations

from typing import Any

LONGEST_MS = 10 * 60 * 1000  # a page's number past this is not believed


class StartTiming:
    def __init__(self) -> None:
        self._connected: float | None = None
        self._released: float | None = None
        self._click_to_connected_ms: int | None = None
        self._page_connected: float | None = None  # when the page's call-timing arrived: its "connected"
        self._done = False

    def connected(self, now: float, *, held: bool) -> None:
        if self._connected is None:
            self._connected = now
            if not held:  # nothing to wait for: the opening is asked for at once
                self._released = now

    def released(self, now: float) -> None:
        if self._released is None:
            self._released = now

    def page_said(self, data: dict[str, Any], now: float) -> None:
        value = data.get("clickToConnectedMs")
        if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= LONGEST_MS:
            self._click_to_connected_ms = round(value)
            self._page_connected = now

    def first_word(self, now: float) -> dict[str, int] | None:
        """The timings, the first time the agent speaks after connecting; None after that."""
        if self._done or self._connected is None:
            return None
        self._done = True
        timing = {"connectedToFirstWordMs": round((now - self._connected) * 1000)}
        if self._released is not None:
            timing["releaseToFirstWordMs"] = round((now - self._released) * 1000)
        if self._click_to_connected_ms is not None and self._page_connected is not None and self._page_connected <= now:
            timing["clickToConnectedMs"] = self._click_to_connected_ms
            timing["clickToFirstWordMs"] = self._click_to_connected_ms + round((now - self._page_connected) * 1000)
        return timing
