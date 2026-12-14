"""What a call uses, measured from the pipeline, for usage.UsageReporter. The brain's tokens are counted by chat/."""

from __future__ import annotations

import os

from pipecat.frames.frames import InputAudioRawFrame, MetricsFrame, TTSAudioRawFrame
from pipecat.metrics.metrics import TTSUsageMetricsData
from pipecat.observers.base_observer import BaseObserver, FramePushed
from pipecat.processors.frame_processor import FrameProcessor

from usage import UsageReporter

SPEECH_TO_TEXT = ("Deepgram", "flux-general-en")  # the names the ledger already has
VOICE = ("voxcpm2", "voxcpm2")


def build_reporter(session_id: str, stream_id: str) -> UsageReporter | None:
    web, secret = os.getenv("WEB_URL", "").strip().rstrip("/"), os.getenv("COPILOT_SERVICE_SECRET", "").strip()
    if not web or not secret:
        return None
    return UsageReporter(
        session_id=session_id, stream_id=stream_id, url=f"{web}/api/internal/usage", secret=secret, connection=("pipecat", "webrtc")
    )


class UsageMeter(BaseObserver):
    def __init__(self, reporter: UsageReporter, *, stt: FrameProcessor, voice: FrameProcessor) -> None:
        super().__init__()
        self._reporter, self._stt, self._voice = reporter, stt, voice

    async def on_push_frame(self, data: FramePushed) -> None:
        # Each frame is seen once per step it passes; counting it at one step counts it once.
        frame = data.frame
        if isinstance(frame, InputAudioRawFrame) and data.destination is self._stt:
            self._reporter.add((*SPEECH_TO_TEXT, "stt_seconds"), _seconds(frame))
        elif isinstance(frame, TTSAudioRawFrame) and data.source is self._voice:
            self._reporter.add((*VOICE, "tts_seconds"), _seconds(frame))
        elif isinstance(frame, MetricsFrame) and data.source is self._voice:
            for item in frame.data:
                if isinstance(item, TTSUsageMetricsData) and item.processor == self._voice.name:
                    self._reporter.add((*VOICE, "tts_characters"), item.value)


def _seconds(frame: InputAudioRawFrame | TTSAudioRawFrame) -> float:
    return frame.num_frames / frame.sample_rate
