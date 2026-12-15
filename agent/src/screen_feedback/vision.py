"""Vision-model adapter for one shared-screen frame, through OpenRouter's OpenAI-style API."""

from __future__ import annotations

import base64
import io
import logging
import os
import time
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

from openai import AsyncOpenAI

from screen_feedback.models import ScreenFeedbackDecision, ScreenSnapshot

logger = logging.getLogger(__name__)

OPENROUTER_URL = "https://openrouter.ai/api/v1"
IMAGE_SIZE = (1280, 720)  # what the model is shown, as on LiveKit
JPEG_QUALITY = 85


def frame_to_data_url(frame: Any) -> str:
    """A video frame (or a PIL picture), shrunk to fit 1280x720, as a JPEG data URL."""
    picture = frame.to_image() if hasattr(frame, "to_image") else frame
    picture = picture.convert("RGB")
    picture.thumbnail(IMAGE_SIZE)
    buffer = io.BytesIO()
    picture.save(buffer, format="JPEG", quality=JPEG_QUALITY)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode()


class ScreenVisionClient:
    def __init__(self, usage_sink: Callable[[str, str, Any], None] | None = None) -> None:
        self._model = os.getenv("SCREEN_VISION_MODEL", "openai/gpt-5.5").strip()
        self._client: AsyncOpenAI | None = None  # made on first use: most calls never share a screen
        self._usage_sink = usage_sink  # (provider, model, usage) -> None

    async def analyze(
        self,
        snapshot: ScreenSnapshot,
        *,
        system_prompt: str,
        last_feedback: str,
    ) -> ScreenFeedbackDecision:
        started = time.monotonic()
        question_id = snapshot.question.get("id")
        logger.info(
            "[LLM:screen-feedback] start model=%s question_id=%s revision=%d", self._model, question_id, snapshot.revision
        )
        text = (
            f"Question: {snapshot.question.get('text', '')}\n"
            f"Question type: {snapshot.question.get('questionType', '')}\n"
            f"Surface: {snapshot.question.get('surface', '')}\n"
            f"Seconds without progress: {snapshot.inactive_seconds:.0f}\n"
            f"Last visual nudge: {last_feedback or 'none'}\n"
            "Assess this current screen snapshot."
        )
        try:
            if self._client is None:
                self._client = AsyncOpenAI(
                    api_key=os.getenv("OPENROUTER_API_KEY"),
                    base_url=os.getenv("OPENROUTER_BASE_URL", OPENROUTER_URL),
                    timeout=60.0,
                    max_retries=2,
                )
            response = await self._client.chat.completions.parse(
                model=self._model,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": text},
                            {"type": "image_url", "image_url": {"url": frame_to_data_url(snapshot.frame), "detail": "high"}},
                        ],
                    },
                ],
                response_format=ScreenFeedbackDecision,
            )
            if self._usage_sink is not None and response.usage is not None:
                self._usage_sink("openrouter", self._model, _usage(response.usage))
            decision = response.choices[0].message.parsed
            if decision is None:
                raise ValueError("the model returned no decision")
        except Exception as exc:
            logger.exception(
                "[LLM:screen-feedback] failed model=%s question_id=%s revision=%d elapsed_ms=%d error_type=%s",
                self._model,
                question_id,
                snapshot.revision,
                round((time.monotonic() - started) * 1000),
                type(exc).__name__,
            )
            raise
        logger.info(
            "[LLM:screen-feedback] complete model=%s question_id=%s revision=%d elapsed_ms=%d",
            self._model,
            question_id,
            snapshot.revision,
            round((time.monotonic() - started) * 1000),
        )
        return decision


def _usage(usage: Any) -> Any:
    """Our usage counter reads LiveKit's names; OpenAI keeps cached tokens one level down."""
    details = getattr(usage, "prompt_tokens_details", None)
    return SimpleNamespace(
        prompt_tokens=usage.prompt_tokens or 0,
        completion_tokens=usage.completion_tokens or 0,
        prompt_cached_tokens=getattr(details, "cached_tokens", 0) or 0,
    )
