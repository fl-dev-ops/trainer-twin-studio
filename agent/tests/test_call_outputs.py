"""Answers from the page, and what a call hands to the web: its report and its usage."""

import hashlib
import hmac
import json
import time
from types import SimpleNamespace

import pytest
from aiohttp import web
from pipecat.frames.frames import InputAudioRawFrame, MetricsFrame, TTSAudioRawFrame
from pipecat.metrics.metrics import TTSUsageMetricsData

from calls import answers, report
from calls.answers import CodeParts, Whiteboards, multiple_choice
from calls.report import report_url, send_report
from calls.settings import CallSettings
from calls.usage_meter import UsageMeter
from usage import UsageReporter

SETTINGS = CallSettings(sessionId="s1", orgId="org", runtimeToken="agent-only", participant_identity="user-1")


def test_the_brain_gets_the_same_answer_messages_as_from_livekit():
    # The markers the LiveKit agent sent; the brain's prompts are written for them.
    assert answers.MCQ_SUBMISSION_PREFIX == "__TRAINERTWIN_MCQ_SUBMISSION__:"
    assert answers.CODE_SUBMISSION_PREFIX == "__TRAINERTWIN_CODE_SUBMISSION__:"
    assert answers.WHITEBOARD_SUBMISSION_PREFIX == "__TRAINERTWIN_WHITEBOARD_SUBMISSION__:"
    for name in ("MCQ_SUBMISSION_PREFIX", "CODE_SUBMISSION_PREFIX", "WHITEBOARD_SUBMISSION_PREFIX"):
        assert getattr(answers, name).startswith(answers.SUBMISSION_PREFIX)


def test_only_a_submitted_choice_counts():
    choice = {"submitted": True, "questionId": "q1", "optionId": "b", "optionText": "Six months"}
    assert multiple_choice(choice) == '__TRAINERTWIN_MCQ_SUBMISSION__:{"questionId":"q1","optionId":"b","optionText":"Six months"}'
    for wrong in ({"submitted": "yes"}, {"questionId": ""}, {"optionText": "x" * 2001}):
        assert multiple_choice({**choice, **wrong}) is None


def part(number, text, **other):
    return {"submissionId": "a", "questionId": "q1", "language": "python", "index": number, "total": 2, "chunk": text, **other}


def test_code_is_joined_in_order_whatever_order_it_arrives_in():
    code = CodeParts()
    assert code.add(part(1, "print(2)")) is None
    assert json.loads(code.add(part(0, "print(1)\n")).split(":", 1)[1])["code"] == "print(1)\nprint(2)"


def test_broken_or_huge_code_is_refused():
    code = CodeParts()
    for wrong in ({"total": 11}, {"index": 2}, {"index": True}, {"chunk": None}, {"submissionId": ""}):
        assert code.add(part(0, "x", **wrong)) is None
    code.add(part(0, "x"))
    assert code.add(part(1, "y", questionId="other")) is None
    code.add(part(0, "x" * 20_000))
    assert code.add(part(1, "y")) is None


def signed(secret="signing", **changes):
    payload = json.dumps({
        "version": 1, "evaluationStatus": "completed", "roomName": "s1", "participantIdentity": "user-1",
        "questionId": "q1", "revision": 3, "evaluatedAt": int(time.time() * 1000), **changes,
    })
    return {"payload": payload, "signature": hmac.new(secret.encode(), payload.encode(), hashlib.sha256).hexdigest()}


def test_a_signed_whiteboard_counts_once(monkeypatch):
    monkeypatch.setenv("WHITEBOARD_EVALUATION_SIGNING_SECRET", "signing")
    boards, result = Whiteboards(SETTINGS), signed()
    text, reply = boards.check(result)
    assert text == answers.WHITEBOARD_SUBMISSION_PREFIX + result["payload"]
    assert reply == {"type": "whiteboard_answer_status", "questionId": "q1", "revision": 3, "status": "accepted"}
    assert boards.check(result)[0] is None


@pytest.mark.parametrize("wrong", [
    {"secret": "guess"}, {"roomName": "another-call"}, {"participantIdentity": "user-2"}, {"evaluatedAt": 1}, {"evaluationStatus": "failed"},
])
def test_any_other_whiteboard_is_rejected(monkeypatch, wrong):
    monkeypatch.setenv("WHITEBOARD_EVALUATION_SIGNING_SECRET", "signing")
    text, reply = Whiteboards(SETTINGS).check(signed(**wrong))
    assert (text, reply["status"]) == (None, "rejected")


def test_without_a_signing_secret_no_whiteboard_is_accepted(monkeypatch):
    monkeypatch.delenv("WHITEBOARD_EVALUATION_SIGNING_SECRET", raising=False)
    assert Whiteboards(SETTINGS).check(signed(secret=""))[0] is None


# ---- report ----


@pytest.fixture
async def website(monkeypatch):
    seen, statuses = [], []

    async def webhook(request):
        seen.append((request.headers["Authorization"], await request.json()))
        return web.Response(status=statuses.pop(0) if statuses else 200)

    app = web.Application()
    app.router.add_post("/api/sessions/webhook", webhook)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    monkeypatch.setenv("WEB_URL", f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}/")
    monkeypatch.setenv("COPILOT_SERVICE_SECRET", "service")
    monkeypatch.setattr(report, "WAITS", (0, 0))
    yield SimpleNamespace(seen=seen, statuses=statuses)
    await runner.cleanup()


async def test_the_report_is_repeated_until_the_web_takes_it(website):
    website.statuses += [503, 502]
    line = {"role": "user", "text": "Hi", "spokenAt": 1}
    assert await send_report(SETTINGS, "COMPLETED", [line])
    assert len(website.seen) == 3
    assert website.seen[-1] == ("Bearer service", {
        "session_id": "s1", "room_name": "s1", "status": "COMPLETED", "participant_identity": "user-1", "transcript": [line],
    })


async def test_a_refused_report_is_not_repeated(website):
    website.statuses += [400]
    assert not await send_report(SETTINGS, "COMPLETED", [])
    assert len(website.seen) == 1


async def test_a_web_that_is_down_is_tried_again(website, monkeypatch):
    monkeypatch.setenv("WEB_URL", "http://127.0.0.1:1")
    assert not await send_report(SETTINGS, "COMPLETED", [])


def test_the_report_goes_where_the_web_said(monkeypatch):
    monkeypatch.setenv("WEB_URL", "https://dash.example/")
    assert report_url(SETTINGS) == "https://dash.example/api/sessions/webhook"
    assert report_url(SETTINGS.model_copy(update={"webhook_url": "/other"})) == "https://dash.example/other"
    assert report_url(SETTINGS.model_copy(update={"webhook_url": "https://x.example/y"})) == "https://x.example/y"


# ---- usage ----


async def test_usage_is_counted_once_per_frame_under_the_names_the_ledger_has():
    usage = UsageReporter(session_id="s1", stream_id="p1", url="", secret="", connection=("pipecat", "webrtc"))
    stt, voice, other = object(), SimpleNamespace(name="voice"), object()
    meter = UsageMeter(usage, stt=stt, voice=voice)
    second, speech = InputAudioRawFrame(b"\0\0" * 16_000, 16_000, 1), TTSAudioRawFrame(b"\0\0" * 24_000, 48_000, 1)
    characters = MetricsFrame(data=[TTSUsageMetricsData(processor="voice", value=12)])
    for frame, source, destination in (
        (second, other, stt), (second, stt, other), (speech, voice, other), (speech, other, other),
        (characters, voice, other), (characters, other, other),
    ):
        await meter.on_push_frame(SimpleNamespace(frame=frame, source=source, destination=destination))
    usage.learner_present(True)
    usage.learner_present(False)
    assert usage.totals == {
        ("Deepgram", "flux-general-en", "stt_seconds"): 1.0,
        ("voxcpm2", "voxcpm2", "tts_seconds"): 0.5,
        ("voxcpm2", "voxcpm2", "tts_characters"): 12.0,
    }


def test_word_times_cover_the_sentence_in_order():
    from calls.voice import estimate_word_times

    times = estimate_word_times("I run our sales team.", start=2.0, duration=1.5)
    assert [word for word, _, _ in times] == ["I", "run", "our", "sales", "team."]
    assert times[0][1] == 2.0 and times[-1][2] == 3.5
    assert all(begin < end for _, begin, end in times)
    assert all(times[i][2] == times[i + 1][1] for i in range(len(times) - 1))
    assert estimate_word_times("", 0, 1) == [] and estimate_word_times("Hi.", 0, 0) == []
