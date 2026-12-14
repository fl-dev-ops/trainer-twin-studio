"""When has the learner finished? Scores are faked here; plans/pipecat-turn-detection.md has the measurements."""

import hashlib
import io
import time

import numpy as np
import pytest
from pipecat.audio.turn.base_turn_analyzer import EndOfTurnState

from calls import turn_detector, turn_model
from calls.turn_detector import (
    FinishedSpeaking,
    TurnDetector,
    TurnDetectorParams,
    combined,
)

FRAME = np.full(320, 1000, np.int16).tobytes()  # 20 ms


class FakeTurn1:
    score = 0.5

    def reset(self): ...
    def push(self, audio): ...
    def now(self):
        return lambda: FakeTurn1.score


@pytest.fixture
def detector(monkeypatch):
    monkeypatch.setattr(turn_detector, "Turn1Mini", FakeTurn1)
    monkeypatch.setattr(turn_detector, "_smart_turn_score", lambda audio: FakeTurn1.score)
    yield TurnDetector(TurnDetectorParams(threshold=0.7))
    FakeTurn1.score = 0.5


def wait(detector, seconds):
    """Silence, as VAD passes it on; returns after how much of it the turn was called finished."""
    for count in range(1, round(seconds / 0.02) + 1):
        if detector.append_audio(FRAME, False) is EndOfTurnState.COMPLETE:
            return round(0.2 + count * 0.02, 2)
        if detector._check is not None:
            detector._check.exception(timeout=1)
    return None


def speak(detector):
    for _ in range(20):
        assert detector.append_audio(FRAME, True) is EndOfTurnState.INCOMPLETE


def test_sure_models_end_the_turn_at_once_and_unsure_ones_wait(detector):
    speak(detector)
    FakeTurn1.score = 0.95
    assert wait(detector, 1) < 0.3
    detector.clear()
    speak(detector)
    FakeTurn1.score = 0.02
    assert wait(detector, 1.5) is None


def test_the_longest_wait_ends_any_turn(detector):
    speak(detector)
    FakeTurn1.score = 0.0001
    assert wait(detector, 4) == pytest.approx(2.5, abs=0.03)


def test_silence_before_anyone_spoke_is_not_a_turn(detector):
    FakeTurn1.score = 0.99
    assert wait(detector, 4) is None


def test_speaking_again_forgets_the_earlier_judgement(detector):
    speak(detector)
    FakeTurn1.score = 0.95
    detector.append_audio(FRAME, False)  # a check is now running
    FakeTurn1.score = 0.02
    speak(detector)
    assert wait(detector, 0.6) is None
    assert not detector.complete


@pytest.mark.parametrize(
    ("text", "hanging"),
    [("I think the main problem is", True), ("a small group and.", True), ("So, um...", True), ("thank you", False), ("I like that.", False), ("Six months.", False)],
)
def test_a_hanging_sentence_is_given_more_time(detector, text, hanging):
    detector.heard(text)
    assert detector._hanging is hanging
    assert combined(0.5, 0.5, 0.8, True) < 0.7 < combined(0.5, 0.5, 0.8)


def test_a_failing_model_falls_back_to_waiting(detector, monkeypatch):
    def broken(_audio):
        raise RuntimeError("no model")

    monkeypatch.setattr(turn_detector, "_smart_turn_score", broken)
    speak(detector)
    assert wait(detector, 4) == pytest.approx(2.5, abs=0.03)


async def test_a_short_answer_written_down_late_still_ends_its_turn(detector):
    strategy = FinishedSpeaking(detector)
    detector.complete = True  # judged before any word of "Yes." had arrived
    await strategy.handle_user_turn_started()
    assert strategy._turn_complete


def test_only_the_tested_model_file_is_accepted(monkeypatch, tmp_path):
    monkeypatch.setattr(turn_model, "FOLDER", tmp_path)
    monkeypatch.setattr(turn_model.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(b"something else"))
    with pytest.raises(RuntimeError, match="not the file we tested"):
        turn_model.download()
    assert not list(tmp_path.iterdir())
    with pytest.raises(RuntimeError, match="turn model is missing"):
        turn_model.model_path()


@pytest.mark.skipif(not (turn_model.FOLDER / "turn-1-mini.step.onnx").exists(), reason="run `python -m calls.turn_model` first")
def test_the_real_models_score_audio_and_streaming_in_pieces_changes_nothing():
    assert hashlib.sha256(turn_model.model_path().read_bytes()).hexdigest() == turn_model.FILES["turn-1-mini.step.onnx"][1]
    audio = np.random.default_rng(0).normal(0, 0.05, 16_000).astype(np.float32)
    whole, pieces = turn_detector.Turn1Mini(), turn_detector.Turn1Mini()
    whole.push(audio)
    for start in range(0, len(audio), 320):
        pieces.push(audio[start : start + 320])
    assert 0 <= whole.now()() <= 1
    assert pieces.now()() == pytest.approx(whole.now()(), abs=1e-5)
    began = time.perf_counter()
    assert 0 <= turn_detector._smart_turn_score(audio) <= 1
    assert time.perf_counter() - began < 2
