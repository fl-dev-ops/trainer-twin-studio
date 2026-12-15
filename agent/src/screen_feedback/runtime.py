"""Background feedback on the learner's shared screen, while they code or draw.

It knows nothing of the connection: the call gives it the page's surface state and the latest screen frame, and
says, highlights and notes things for it."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any

from screen_feedback.analyzer import ScreenFeedbackAnalyzer
from screen_feedback.config import SCREEN_FEEDBACK_INTERVAL_SECONDS, SUPPORTED_SURFACES
from screen_feedback.models import ScreenFeedbackTrigger, ScreenSnapshot

logger = logging.getLogger(__name__)

SURFACE_STATE_TYPE = "candidate_surface_state"


class ScreenFeedbackRuntime:
    def __init__(
        self,
        *,
        name: str,
        quiet: Callable[[], bool],
        say: Callable[[str], Awaitable[None]],
        tell_page: Callable[[dict[str, Any]], Awaitable[None]],
        note_sink: Callable[[str], Awaitable[None]],
        usage_sink: Callable[..., None] | None = None,
    ) -> None:
        self._name = name
        self._quiet = quiet  # neither side is speaking
        self._say = say
        self._tell_page = tell_page
        self._note_sink = note_sink
        self._analyzer = ScreenFeedbackAnalyzer(usage_sink=usage_sink)
        self._question: dict[str, str] | None = None
        self._surface_visible = False
        self._surface: str | None = None
        self._revision = 0
        self._last_evaluated_revision = 0
        self._stall_evaluated_revision: int | None = None
        self._unchanged_since = time.monotonic()
        self._last_feedback = ""
        self._last_spoken_at = 0.0
        self._timer_task: asyncio.Task[None] | None = None
        self._analysis_lock = asyncio.Lock()
        self.latest_frame: Any = None

    @property
    def wants_frames(self) -> bool:
        """Screen frames are only read while a code or whiteboard question is on screen."""
        return self._surface_visible and self._question is not None

    def start(self) -> None:
        if self._timer_task is None:
            self._timer_task = asyncio.create_task(self._run_timer(), name=f"screen-feedback:{self._name}")
            logger.info("[JOB:screen-feedback] started call=%s interval_seconds=%d", self._name, SCREEN_FEEDBACK_INTERVAL_SECONDS)

    async def close(self) -> None:
        if self._timer_task is not None:
            self._timer_task.cancel()
            await asyncio.gather(self._timer_task, return_exceptions=True)
            self._timer_task = None
            logger.info("[JOB:screen-feedback] stopped call=%s", self._name)
        self.latest_frame = None

    def surface_state(self, payload: dict[str, Any]) -> None:
        """What the page shows: {type: candidate_surface_state, visible, surface, question_id, question, ...}."""
        surface = payload.get("surface")
        visible = payload.get("visible") is True and surface in SUPPORTED_SURFACES
        revision = payload.get("content_revision")
        if not isinstance(revision, int) or isinstance(revision, bool) or revision < 0:
            revision = 0
        question_id = payload.get("question_id")
        question = (
            {
                "id": str(question_id),
                "text": str(payload.get("question") or ""),
                "questionType": str(payload.get("question_type") or ""),
                "surface": str(surface),
            }
            if visible and question_id
            else None
        )
        changed_surface = (
            not self._surface_visible
            or not visible
            or self._surface != surface
            or self._question is None
            or question is None
            or self._question.get("id") != question.get("id")
        )
        now = time.monotonic()
        self._surface_visible = visible
        self._surface = str(surface) if visible else None
        self._question = question
        if not self.wants_frames:
            self.latest_frame = None
        if changed_surface:
            self._revision = revision
            self._last_evaluated_revision = revision
            self._stall_evaluated_revision = None
            self._unchanged_since = now
            self._last_feedback = ""
            self._last_spoken_at = 0.0
        elif revision != self._revision:
            self._revision = revision
            self._stall_evaluated_revision = None
            self._unchanged_since = now

    def _snapshot(self) -> ScreenSnapshot | None:
        if self._question is None or not self._surface_visible or self.latest_frame is None:
            return None
        return ScreenSnapshot(
            frame=self.latest_frame,
            question=self._question,
            revision=self._revision,
            inactive_seconds=max(0.0, time.monotonic() - self._unchanged_since),
        )

    def _can_evaluate(self) -> bool:
        return self._snapshot() is not None and self._quiet()

    def _snapshot_is_current(self, snapshot: ScreenSnapshot) -> bool:
        return bool(
            self._question is not None
            and self._surface_visible
            and self._question.get("id") == snapshot.question.get("id")
            and self._surface == snapshot.question.get("surface")
            and self._revision == snapshot.revision
        )

    async def _run_timer(self) -> None:
        while True:
            await asyncio.sleep(SCREEN_FEEDBACK_INTERVAL_SECONDS)
            try:
                await self._evaluate()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Screen feedback evaluation failed call=%s", self._name)

    async def _evaluate(self) -> None:
        if not self._can_evaluate():
            return
        snapshot = self._snapshot()
        if snapshot is None:
            return
        trigger = self._analyzer.trigger(
            snapshot,
            last_evaluated_revision=self._last_evaluated_revision,
            stall_evaluated_revision=self._stall_evaluated_revision,
        )
        if trigger is None:
            return
        async with self._analysis_lock:
            decision = await self._analyzer.analyze(snapshot, trigger, self._last_feedback)
        if not self._snapshot_is_current(snapshot) or not self._can_evaluate():
            return

        self._last_evaluated_revision = snapshot.revision
        if trigger is ScreenFeedbackTrigger.STALL:
            self._stall_evaluated_revision = snapshot.revision
        should_speak = self._analyzer.should_speak(decision, last_spoken_at=self._last_spoken_at)
        logger.info(
            "Screen feedback decision call=%s question_id=%s trigger=%s should_speak=%s confidence=%.2f",
            self._name,
            snapshot.question.get("id"),
            trigger.value,
            should_speak,
            decision.confidence,
        )
        if not should_speak:
            return

        from_line, to_line = decision.highlight_from_line, decision.highlight_to_line
        if snapshot.question.get("surface") == "code" and from_line is not None and to_line is not None and from_line <= to_line:
            await self._tell_page(
                {
                    "type": "screen_feedback_highlight",
                    "questionId": snapshot.question.get("id"),
                    "fromLine": from_line,
                    "toLine": to_line,
                }
            )

        if not self._snapshot_is_current(snapshot) or not self._can_evaluate():
            return

        feedback = decision.feedback.strip()
        await self._say(feedback)
        self._last_feedback = feedback
        self._last_spoken_at = time.monotonic()
        await self._note_sink(
            "[SCREEN OBSERVER NOTE] A separate visual observer said aloud: "
            f'"{feedback}" This was a work-in-progress nudge, not a submitted answer. '
            f"Question {snapshot.question.get('id')} remains active."
        )
