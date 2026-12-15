import asyncio

from PIL import Image

from screen_feedback import runtime as runtime_module
from screen_feedback.models import ScreenFeedbackDecision, ScreenFeedbackTrigger
from screen_feedback.vision import frame_to_data_url


class FakeAnalyzer:
    def __init__(self, usage_sink=None) -> None:
        self.usage_sink = usage_sink

    def trigger(self, *_args, **_kwargs):
        return ScreenFeedbackTrigger.DEVIATION

    async def analyze(self, *_args, **_kwargs):
        return ScreenFeedbackDecision(
            should_speak=True,
            confidence=1,
            feedback="Check the highlighted line.",
            reason="test",
            highlight_from_line=1,
            highlight_to_line=1,
        )

    def should_speak(self, *_args, **_kwargs):
        return True


def make_runtime(monkeypatch, *, page_waits: asyncio.Event | None = None):
    monkeypatch.setattr(runtime_module, "ScreenFeedbackAnalyzer", FakeAnalyzer)
    said, notes, page = [], [], []
    page_got = asyncio.Event()

    async def say(text):
        said.append(text)

    async def note(text):
        notes.append(text)

    async def tell_page(data):
        page.append(data)
        page_got.set()
        if page_waits is not None:
            await page_waits.wait()

    runtime = runtime_module.ScreenFeedbackRuntime(name="call", quiet=lambda: True, say=say, tell_page=tell_page, note_sink=note)
    return runtime, said, notes, page, page_got


def code_question(question_id="q1", revision=1):
    return {
        "type": "candidate_surface_state",
        "visible": True,
        "surface": "code",
        "question_id": question_id,
        "question": "Reverse a list.",
        "question_type": "coding",
        "content_revision": revision,
    }


async def test_speaks_highlights_and_notes_a_nudge(monkeypatch) -> None:
    runtime, said, notes, page, _ = make_runtime(monkeypatch)
    assert not runtime.wants_frames
    runtime.surface_state(code_question())
    assert runtime.wants_frames
    runtime.latest_frame = Image.new("RGB", (1920, 1080))
    await runtime._evaluate()
    assert page == [{"type": "screen_feedback_highlight", "questionId": "q1", "fromLine": 1, "toLine": 1}]
    assert said == ["Check the highlighted line."]
    assert "remains active" in notes[0]


async def test_does_not_speak_stale_feedback_after_question_changes(monkeypatch) -> None:
    release = asyncio.Event()
    runtime, said, notes, page, page_got = make_runtime(monkeypatch, page_waits=release)
    runtime.surface_state(code_question())
    runtime.latest_frame = Image.new("RGB", (64, 64))
    evaluation = asyncio.create_task(runtime._evaluate())
    await page_got.wait()
    runtime.surface_state({"type": "candidate_surface_state", "visible": False})  # moved on to a spoken question
    release.set()
    await evaluation
    assert page[0]["questionId"] == "q1"
    assert said == [] and notes == []
    assert not runtime.wants_frames and runtime.latest_frame is None


def test_the_model_sees_the_screen_at_most_1280_by_720():
    import base64
    import io

    url = frame_to_data_url(Image.new("RGB", (2560, 1440)))
    picture = Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1])))
    assert picture.size == (1280, 720) and picture.format == "JPEG"
