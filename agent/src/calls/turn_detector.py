"""Decides when the learner has finished speaking. Runs on our own CPU; speech-to-text has no say in it.

Two small models listen to the learner's audio: turn-1-mini (p99lab) and Smart Turn v3.2 (bundled with Pipecat). Their
scores and the length of the silence make one probability, checked ten times a second while the learner is quiet.
A sentence left hanging ("the main problem is ...") makes it more patient: the models hear sound, not words.
Weights and threshold come from the 2,288 English turns of LiveKit's public eot-bench (plans/pipecat-turn-detection.md).
"""

from __future__ import annotations

import math
import os
from concurrent.futures import Future, ThreadPoolExecutor
from functools import cache
from typing import Any

import numpy as np
from loguru import logger
from pipecat.audio.turn.base_turn_analyzer import (
    BaseTurnAnalyzer,
    BaseTurnParams,
    EndOfTurnState,
)
from pipecat.frames.frames import Frame, InterimTranscriptionFrame, TranscriptionFrame
from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy

from calls.turn_model import model_path

RATE = 16_000
STEP = 2_560  # turn-1-mini takes 160 ms at a time and gives one score per 20 ms
FRAME = 320
SMART_TURN_WINDOW = 8 * RATE
PRE_SPEECH = RATE // 2
CHECK_EVERY = 0.1
SMART_TURN_UNTIL = 1.0  # past this much silence its last score is kept: it was measured that way, and it costs 45 ms

WEIGHT_TURN1, WEIGHT_SMART, WEIGHT_SILENCE, BIAS = 0.607, 0.156, 2.527, -0.845
SILENCE_CAP = 2.0

# Words that end almost no turn (1% of real endings, 25% of thinking pauses). "You", "that" and "this" do end turns.
HANGING = frozenset(
    """a an the my your our their its and n but or because if when while although unless since than
    to of for with from into about um uh er erm umm uhh i'm you're we're they're it's that's there's he's she's i we they
    is are was were am be been has had would should will""".split()
)
HANGING_PENALTY = 2.0


def combined(turn1: float, smart: float, silence: float, hanging: bool = False) -> float:
    """P(finished) from both models, the silence so far in seconds, and whether the last word leaves more to come."""

    def logit(p: float) -> float:
        p = min(max(p, 1e-4), 1 - 1e-4)
        return math.log(p / (1 - p))

    score = -HANGING_PENALTY if hanging else 0.0
    score += WEIGHT_TURN1 * logit(turn1) + WEIGHT_SMART * logit(smart) + WEIGHT_SILENCE * min(silence, SILENCE_CAP) + BIAS
    return 1 / (1 + math.exp(-score))


class Turn1Mini:
    """One stream of turn-1-mini. The loaded model is shared; each stream carries its own state."""

    def __init__(self) -> None:
        self._session = _turn1_session()
        self._outputs = ["probs"] + [f"new_{item.name}" for item in self._session.get_inputs() if item.name != "audio"]
        self.reset()

    def reset(self) -> None:
        self._state = {i.name: np.zeros(i.shape, np.float32) for i in self._session.get_inputs() if i.name != "audio"}
        self._pending = np.zeros(0, np.float32)
        self._last = 0.0

    def _run(self, audio: np.ndarray, state: dict[str, np.ndarray]) -> tuple[np.ndarray, dict[str, np.ndarray]]:
        scores, *new = self._session.run(self._outputs, {"audio": audio[None], **state})
        return scores, {name.removeprefix("new_"): value for name, value in zip(self._outputs[1:], new, strict=True)}

    def push(self, audio: np.ndarray) -> None:
        self._pending = np.concatenate([self._pending, audio])
        while len(self._pending) >= STEP:
            scores, self._state = self._run(self._pending[:STEP], self._state)
            self._pending = self._pending[STEP:]
            self._last = float(scores[-1])

    def now(self) -> Any:
        """A function giving the score at this moment, safe to call from another thread while the stream goes on."""
        pending, state, last = self._pending, self._state, self._last

        def score() -> float:
            frames = len(pending) // FRAME
            if frames == 0:
                return last
            scores, _ = self._run(np.pad(pending, (0, STEP - len(pending))), state)
            return float(scores[frames - 1])

        return score


@cache
def _turn1_session() -> Any:
    import onnxruntime

    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    return onnxruntime.InferenceSession(str(model_path()), options, providers=["CPUExecutionProvider"])


@cache
def _smart_turn() -> Any:
    from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import (
        LocalSmartTurnAnalyzerV3,
    )

    analyzer = LocalSmartTurnAnalyzerV3()
    analyzer.set_sample_rate(RATE)
    return analyzer


def _smart_turn_score(audio: np.ndarray) -> float:
    return float(_smart_turn()._predict_endpoint(audio)["probability"])


def load() -> None:
    """Loads both models, so the first call doesn't wait for them."""
    _turn1_session()
    _smart_turn()


class TurnDetectorParams(BaseTurnParams):
    threshold: float = 0.70  # higher: more patient. 0.62 waits 0.63 s on average, 0.70 0.73 s, 0.81 0.91 s
    longest_wait: float = 2.5
    vad_stop_secs: float = 0.2  # the silence that has already passed when VAD reports it


class TurnDetector(BaseTurnAnalyzer):
    def __init__(self, params: TurnDetectorParams | None = None) -> None:
        super().__init__(sample_rate=RATE)
        self._params = params or TurnDetectorParams(threshold=float(os.getenv("TURN_THRESHOLD") or 0.70))
        self._turn1 = Turn1Mini()
        self._worker = ThreadPoolExecutor(1, thread_name_prefix="turn-detector")
        self._audio = np.zeros(0, np.int16)
        self._check: Future[tuple[float, float, float]] | None = None
        self._spoke = False  # the learner has said something this turn
        self._hanging = False
        self._quiet()
        self.complete = False

    def _quiet(self) -> None:
        self._silence = 0.0
        self._next_check = 0.0
        self._smart_score: float | None = None
        self._check = None  # a check still running belongs to an earlier pause: its answer is dropped

    @property
    def speech_triggered(self) -> bool:
        return self._spoke

    @property
    def params(self) -> TurnDetectorParams:
        return self._params

    def clear(self) -> None:
        """The turn is over: the next one starts from nothing."""
        self._quiet()
        self._audio = np.zeros(0, np.int16)
        self._turn1.reset()
        self._spoke = self.complete = self._hanging = False

    def heard(self, text: str) -> None:
        """The learner's words so far, from speech-to-text."""
        words = text.lower().replace("\u2019", "'").split()
        if words:
            self._hanging = words[-1].strip(".,?!;:-\u2026\"") in HANGING

    async def cleanup(self) -> None:
        self._worker.shutdown(wait=False, cancel_futures=True)

    async def analyze_end_of_turn(self) -> tuple[EndOfTurnState, None]:
        # Called when VAD hears silence begin. The answer comes from append_audio, as the silence goes on.
        return (EndOfTurnState.COMPLETE if self.complete else EndOfTurnState.INCOMPLETE), None

    def append_audio(self, buffer: bytes, is_speech: bool) -> EndOfTurnState:
        samples = np.frombuffer(buffer, np.int16)
        self._audio = np.concatenate([self._audio, samples])[-SMART_TURN_WINDOW:]
        self._turn1.push(samples.astype(np.float32) / 32768)
        if is_speech:
            self._quiet()
            self._spoke, self.complete = True, False
            return EndOfTurnState.INCOMPLETE
        if not self._spoke:
            self._audio = self._audio[-PRE_SPEECH:]
            return EndOfTurnState.INCOMPLETE
        if self.complete:
            return EndOfTurnState.INCOMPLETE  # already reported

        self._silence = (self._silence or self._params.vad_stop_secs) + len(samples) / RATE
        if self._answer() or self._silence >= self._params.longest_wait:
            self.complete = True
            return EndOfTurnState.COMPLETE
        if self._check is None and self._silence >= self._next_check:
            self._next_check = self._silence + CHECK_EVERY
            self._check = self._worker.submit(self._score, self._turn1.now(), self._audio, self._silence, self._smart_score)
        return EndOfTurnState.INCOMPLETE

    def _answer(self) -> bool:
        if self._check is None or not self._check.done():
            return False
        check, self._check = self._check, None
        try:
            turn1, self._smart_score, silence = check.result()
        except Exception:
            logger.exception("Turn detection failed; waiting out the silence")
            return False
        probability = combined(turn1, self._smart_score, silence, self._hanging)
        logger.debug("turn: silence={:.2f} turn1={:.2f} smart={:.2f} hanging={} finished={:.2f}", silence, turn1, self._smart_score, self._hanging, probability)
        return probability > self._params.threshold

    @staticmethod
    def _score(turn1: Any, audio: np.ndarray, silence: float, smart: float | None) -> tuple[float, float, float]:
        if smart is None or silence <= SMART_TURN_UNTIL:
            smart = _smart_turn_score(audio.astype(np.float32) / 32768)
        return turn1(), smart, silence


class FinishedSpeaking(TurnAnalyzerUserTurnStopStrategy):
    """Pipecat's strategy around a turn model: ends the turn once the model says so and the last words have arrived."""

    def __init__(self, detector: TurnDetector) -> None:
        super().__init__(turn_analyzer=detector)
        self._detector = detector

    async def process_frame(self, frame: Frame) -> None:
        if isinstance(frame, (InterimTranscriptionFrame, TranscriptionFrame)):
            self._detector.heard(frame.text)
        await super().process_frame(frame)

    async def handle_user_turn_started(self) -> None:
        # A short answer ("Yes.") may be written down only after its silence was judged. The turn opens then, which
        # normally forgets the judgement and waits about a second more.
        await super().handle_user_turn_started()
        self._turn_complete = self._detector.complete
        self._vad_stopped = not self._vad_user_speaking
