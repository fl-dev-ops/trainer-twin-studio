"""Splits the brain's text into sentences for the voice, without holding the last one back.

Pipecat sends a sentence on only once the next one starts or the reply ends. The brain can keep its stream open for
seconds after the spoken text is complete (it waits for a highlight, or makes a final silent call), so a finished
sentence is released once no new text has arrived for ``idle_s``. Same rule as tts/sentence_flush.py on LiveKit.
"""

from __future__ import annotations

import asyncio
import re

from pipecat.frames.frames import (
    Frame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMTextFrame,
)
from pipecat.processors.aggregators.llm_text_processor import LLMTextProcessor
from pipecat.processors.frame_processor import FrameDirection

DEFAULT_IDLE_S = 0.2
_SENTENCE_END = re.compile(r"[.?!][\"')\]]*\s*$")


class SentenceRelease(LLMTextProcessor):
    def __init__(self, *, idle_s: float = DEFAULT_IDLE_S, **kwargs) -> None:
        super().__init__(**kwargs)
        self._idle_s = idle_s
        self._timer: asyncio.Task[None] | None = None

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        if isinstance(frame, (LLMTextFrame, LLMFullResponseEndFrame, InterruptionFrame)):
            await self._cancel_timer()
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMTextFrame) and self._idle_s > 0:
            self._timer = self.create_task(self._release_when_idle(), "sentence-release")

    async def cleanup(self) -> None:
        await self._cancel_timer()
        await super().cleanup()

    async def _cancel_timer(self) -> None:
        timer, self._timer = self._timer, None
        if timer is not None:
            await self.cancel_task(timer)

    async def _release_when_idle(self) -> None:
        await asyncio.sleep(self._idle_s)
        # Mid-sentence pause: keep waiting for more text.
        if not _SENTENCE_END.search(self._text_aggregator.text.text):
            return
        # From here the sentence is leaving: a token arriving now must not cancel the release halfway.
        self._timer = None
        await self._handle_llm_end()
