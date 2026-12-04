from __future__ import annotations

import asyncio
import json
import logging
from types import SimpleNamespace

import pytest

import agent


def test_validate_environment_exits_with_missing_vars(monkeypatch, capsys):
    for key in agent.REQUIRED_ENV_VARS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.delenv("AWS_S3_BUCKET", raising=False)
    monkeypatch.delenv("S3_BUCKET", raising=False)

    with pytest.raises(SystemExit) as exc:
        agent.validate_environment()

    assert exc.value.code == 1
    err = capsys.readouterr().err
    assert "LIVEKIT_URL" in err and "DEEPGRAM_API_KEY" in err
    assert "AWS_S3_BUCKET/S3_BUCKET" in err


def test_validate_environment_passes_with_all_vars(monkeypatch):
    for key in agent.REQUIRED_ENV_VARS:
        monkeypatch.setenv(key, "x")
    monkeypatch.setenv("AWS_S3_BUCKET", "bucket")
    agent.validate_environment()  # must not raise SystemExit


class _Speech:
    def __init__(self) -> None:
        self.played = False

    async def wait_for_playout(self) -> None:
        self.played = True


class _Session:
    def __init__(self, current=None) -> None:
        self.current_speech = current
        self.events: dict[str, list] = {}

    def on(self, name, callback) -> None:
        self.events.setdefault(name, []).append(callback)

    def off(self, name, callback) -> None:
        self.events[name].remove(callback)

    def start_speech(self):
        speech = _Speech()
        for callback in self.events.get("speech_created", []):
            callback(SimpleNamespace(speech_handle=speech))
        return speech


async def test_goodbye_does_not_wait_for_a_line_that_has_not_started():
    session = _Session()
    await asyncio.wait_for(agent.wait_for_goodbye(session, speak=True), timeout=0.2)
    speech = session.start_speech()
    assert speech.played is False


async def test_goodbye_without_a_new_line_does_not_wait():
    session = _Session()
    await asyncio.wait_for(agent.wait_for_goodbye(session, speak=False), timeout=0.2)


async def test_inactivity_nudge_only_runs_after_opening():
    class Session:
        callback = None

        def __init__(self):
            self.replies: list[str] = []

        def on(self, _event):
            def register(callback):
                self.callback = callback
                return callback
            return register

        async def generate_reply(self, *, instructions):
            self.replies.append(instructions)

    session = Session()
    trainer = SimpleNamespace(opening_complete=False, room_name="room-1", input_allowed=lambda: True)
    agent.register_inactivity_nudge(session, trainer)

    session.callback(SimpleNamespace(new_state="away"))
    await asyncio.sleep(0)
    assert session.replies == []

    trainer.opening_complete = True
    session.callback(SimpleNamespace(new_state="listening"))
    session.callback(SimpleNamespace(new_state="away"))
    await asyncio.sleep(0)
    assert session.replies == [agent.USER_INACTIVE_SIGNAL]


def test_latency_logging_emits_structured_turn_metrics(caplog):
    class Session:
        def __init__(self):
            self.callbacks = {}

        def on(self, event):
            def register(callback):
                self.callbacks[event] = callback
                return callback
            return register

    session = Session()
    agent.register_latency_logging(session, session_id="s1", room_name="room-1")

    with caplog.at_level(logging.INFO, logger="trainertwin_agent"):
        session.callbacks["conversation_item_added"](
            SimpleNamespace(
                item=SimpleNamespace(
                    type="message",
                    id="user-1",
                    role="user",
                    created_at=1791880000.5,
                    metrics={
                        "transcription_delay": 0.12,
                        "end_of_turn_delay": 0.65,
                        "stt_metadata": {"model_provider": "deepgram", "model_name": "flux-general-en"},
                    },
                )
            )
        )
        session.callbacks["conversation_item_added"](
            SimpleNamespace(
                item=SimpleNamespace(
                    type="message",
                    id="assistant-1",
                    role="assistant",
                    interrupted=True,
                    metrics={
                        "llm_node_ttft": 1.25,
                        "tts_node_ttfb": 0.18,
                        "playback_latency": 0.03,
                        "e2e_latency": 2.23,
                        "llm_metadata": {"model_provider": "groq", "model_name": "gpt-oss-120b"},
                        "tts_metadata": {"model_provider": "voxcpm2", "model_name": "voxcpm2"},
                    },
                )
            )
        )

    records = [record.message for record in caplog.records if record.message.startswith("[voice-latency]")]
    assert len(records) == 2
    user = json.loads(records[0].removeprefix("[voice-latency] "))
    assistant = json.loads(records[1].removeprefix("[voice-latency] "))
    assert isinstance(user.pop("loggedAtMs"), int)
    assert user == {
        "sessionId": "s1",
        "roomName": "room-1",
        "turnIndex": 1,
        "messageId": "user-1",
        "role": "user",
        "interrupted": False,
        "createdAtMs": 1791880000500,
        "transcriptionDelayMs": 120.0,
        "endOfTurnDelayMs": 650.0,
        "sttProvider": "deepgram",
        "sttModel": "flux-general-en",
    }
    assert assistant["turnIndex"] == 1
    assert assistant["interrupted"] is True
    assert "createdAtMs" not in assistant
    assert assistant["llmTtftMs"] == 1250.0
    assert assistant["ttsTtfbMs"] == 180.0
    assert assistant["playbackLatencyMs"] == 30.0
    assert assistant["e2eLatencyMs"] == 2230.0
    assert assistant["llmProvider"] == "groq"
    assert assistant["ttsProvider"] == "voxcpm2"


async def test_on_session_end_sends_transcript(monkeypatch):
    class Item:
        type = "message"
        role = "assistant"
        text_content = "Tell me about a project.  "
        created_at = 1234.0

        def __init__(self):
            self.metrics = {"started_speaking_at": 1234.5}

    class History:
        def __init__(self):
            self.items = [Item()]

    class Session:
        history = History()

    class Ctx:
        class room:
            name = "session-s1"
        api = None

    agent._sessions["session-s1"] = {"session": Session(), "webhook_url": "http://x", "session_id": "s1"}
    sent = {}

    async def fake_post(url, payload):
        sent.update(payload)

    monkeypatch.setattr(agent, "post_completion_webhook", fake_post)
    await agent.on_session_end(Ctx())
    assert sent["transcript"] == [{"role": "trainer", "text": "Tell me about a project.", "spokenAt": 1234500}]


async def test_silence_cutoff_says_goodbye_then_ends_and_speaking_resets_it():
    class Handle:
        async def wait_for_playout(self):
            return None

    class Session:
        def __init__(self):
            self.handlers = {}
            self.said: list[str] = []

        def on(self, event):
            def register(callback):
                self.handlers[event] = callback
                return callback
            return register

        def callback(self, event):
            self.handlers["user_state_changed"](event)

        def say(self, text, *, allow_interruptions):
            self.said.append(text)
            return Handle()

    ended: list[bool] = []

    async def end_call():
        ended.append(True)

    session = Session()
    trainer = SimpleNamespace(opening_complete=True, room_name="room-1", input_allowed=lambda: True)
    agent.register_silence_cutoff(session, trainer, end_call, goodbye="bye", wait=0.05)

    # Away, then the learner speaks before the cutoff: nothing ends.
    session.callback(SimpleNamespace(new_state="away"))
    await asyncio.sleep(0.01)
    session.callback(SimpleNamespace(new_state="speaking"))
    await asyncio.sleep(0.08)
    assert session.said == [] and ended == []

    # Away again; the twin's nudge (listening) doesn't reset it: goodbye, then the end.
    session.callback(SimpleNamespace(new_state="away"))
    session.callback(SimpleNamespace(new_state="listening"))
    await asyncio.sleep(0.08)
    assert session.said == ["bye"] and ended == [True]


def test_silence_goodbye_matches_the_agent():
    assert agent.silence_goodbye_line({"agent_kind": "ROLEPLAY"}) == agent.ROLEPLAY_SILENCE_GOODBYE_LINE
    assert agent.silence_goodbye_line({"agent_kind": "TWIN"}) == agent.SILENCE_GOODBYE_LINE
    assert agent.SILENCE_CUTOFF_SECONDS == 120.0 and agent.USER_AWAY_SECONDS == 60.0


async def test_nudge_with_a_speech_handle_lets_the_silence_cutoff_run_too():
    """generate_reply returns a SpeechHandle (no coroutine): the nudge mustn't raise, so later handlers still run."""
    class Handle:
        async def wait_for_playout(self):
            return None

    class Session:
        def __init__(self):
            self.callbacks: dict[str, list] = {}
            self.replies: list[str] = []
            self.said: list[str] = []

        def on(self, event):
            def register(callback):
                self.callbacks.setdefault(event, []).append(callback)
                return callback
            return register

        def emit(self, event):
            for callback in self.callbacks.get("user_state_changed", []):
                callback(event)  # as livekit's emitter: one raising stops the rest

        def generate_reply(self, *, instructions):
            self.replies.append(instructions)
            return Handle()

        def say(self, text, *, allow_interruptions):
            self.said.append(text)
            return Handle()

    ended: list[bool] = []

    async def end_call():
        ended.append(True)

    session = Session()
    trainer = SimpleNamespace(opening_complete=True, room_name="room-1", input_allowed=lambda: True)
    agent.register_inactivity_nudge(session, trainer)
    agent.register_silence_cutoff(session, trainer, end_call, goodbye="bye", wait=0.02)
    session.emit(SimpleNamespace(new_state="away"))
    await asyncio.sleep(0.05)
    assert session.replies == [agent.USER_INACTIVE_SIGNAL]
    assert session.said == ["bye"] and ended == [True]


class _CutoffSession:
    """A session stub for the silence cutoff: handlers by event, a goodbye that can run a hook while it plays."""

    def __init__(self, during_goodbye=None):
        self.handlers = {}
        self.said: list[str] = []
        self.during_goodbye = during_goodbye

    def on(self, event):
        def register(callback):
            self.handlers[event] = callback
            return callback
        return register

    def say(self, text, *, allow_interruptions):
        self.said.append(text)
        hook = self.during_goodbye

        class Handle:
            async def wait_for_playout(self):
                if hook:
                    hook()

        return Handle()


async def test_silence_cutoff_leaves_the_end_to_another_ending_that_started_during_its_goodbye():
    allowed = {"value": True}
    trainer = SimpleNamespace(opening_complete=True, room_name="room-1", input_allowed=lambda: allowed["value"])
    session = _CutoffSession(during_goodbye=lambda: allowed.update(value=False))  # e.g. the time limit hits
    ended: list[bool] = []

    async def end_call():
        ended.append(True)

    agent.register_silence_cutoff(session, trainer, end_call, goodbye="bye", wait=0.01)
    session.handlers["user_state_changed"](SimpleNamespace(new_state="away"))
    await asyncio.sleep(0.05)
    assert session.said == ["bye"] and ended == []


async def test_silence_cutoff_is_cancelled_when_the_session_closes():
    trainer = SimpleNamespace(opening_complete=True, room_name="room-1", input_allowed=lambda: True)
    session = _CutoffSession()
    ended: list[bool] = []

    async def end_call():
        ended.append(True)

    agent.register_silence_cutoff(session, trainer, end_call, goodbye="bye", wait=0.03)
    session.handlers["user_state_changed"](SimpleNamespace(new_state="away"))
    await asyncio.sleep(0.01)
    session.handlers["close"](SimpleNamespace())
    await asyncio.sleep(0.06)
    assert session.said == [] and ended == []
