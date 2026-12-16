"""One voice call: the learner's audio in, the brain's answers out, and our rules for starting and ending it.

A call outlives its connection. A refreshed page is a new connection: it gets a new pipeline, and the call goes on."""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Any

from av import VideoFrame
from loguru import logger
from openai import AsyncOpenAI
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    ErrorFrame,
    Frame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMMessagesAppendFrame,
    TTSSpeakFrame,
)
from pipecat.observers.base_observer import BaseObserver, FramePushed
from pipecat.observers.user_bot_latency_observer import UserBotLatencyObserver
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.processors.frame_processor import FrameProcessor
from pipecat.processors.frameworks.rtvi import RTVIProcessor
from pipecat.processors.frameworks.rtvi.models import ServerMessage
from pipecat.services.deepgram.flux.stt import DeepgramFluxSTTService
from pipecat.services.openai.llm import OpenAILLMService
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.turns.user_mute import BaseUserMuteStrategy
from pipecat.turns.user_start import MinWordsUserTurnStartStrategy
from pipecat.turns.user_stop import ExternalUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from calls.answers import SUBMISSION_PREFIX, CodeParts, Whiteboards, multiple_choice
from calls.recording import CallRecording
from calls.recording import enabled as recording_enabled
from calls.room import Room, dispatch_rule
from calls.rules import (
    GOODBYE_LEAD_SECONDS,
    SILENCE_CUTOFF_SECONDS,
    USER_AWAY_SECONDS,
    goodbye_delay,
    goodbye_line,
    seconds_until_end,
    silence_goodbye_line,
)
from calls.sentence_release import SentenceRelease
from calls.settings import CallResult, CallSettings
from calls.start_timing import StartTiming
from calls.tracing import call_attributes, record_start, start_tracing
from calls.turn_detector import FinishedSpeaking, TurnDetector
from calls.usage_meter import UsageMeter
from calls.voice import build_voice
from screen_feedback.runtime import SURFACE_STATE_TYPE, ScreenFeedbackRuntime
from usage import UsageReporter

OPENING_SIGNAL = "session-start"
USER_INACTIVE_SIGNAL = "__TRAINERTWIN_USER_INACTIVE__"
# A page that never says it is ready must not stall the call.
OPENING_RELEASE_TIMEOUT = 60.0
# The learner is heard once the opening was spoken. If no opening comes at all, they are heard after this.
OPENING_SPOKEN_TIMEOUT = 30.0
GOODBYE_PLAYOUT_TIMEOUT = 20.0
UNUSED_CALL_SECONDS = 120.0  # a call whose browser never arrives ends by itself
DISCONNECT_SECONDS = 5.0  # longest wait to close a connection; see let_go
REJOIN_SECONDS = 30.0  # a refreshed page, or a lost network, has this long to come back
MAX_TYPED_CHARACTERS = 8_000
# When the brain fails for good (after its own retries), the learner hears this instead of silence.
BRAIN_FAILED_LINE = "Sorry, I lost you for a second there. Could you say that again?"
BRAIN_GAVE_UP_LINE = "Sorry, I'm having trouble on my side. Let's try this again in a little while."
BRAIN_FAILURES_TO_END = 3  # in a row; LiveKit's session also closes after three
BRAIN_ERROR_BURST_SECONDS = 3.0  # errors this close together are one failure


async def connection_state(connection: SmallWebRTCConnection, wanted: set[str]) -> str:
    """Waits until the peer connection reaches one of these states (aiortc's, seen before Pipecat attaches)."""
    pc = connection.pc
    if pc.connectionState in wanted:
        return pc.connectionState
    reached = asyncio.Event()

    def changed() -> None:
        if pc.connectionState in wanted:
            reached.set()

    pc.on("connectionstatechange", changed)
    try:
        await reached.wait()
    finally:
        pc.remove_listener("connectionstatechange", changed)
    return pc.connectionState


async def let_go(connection: SmallWebRTCConnection, session_id: str) -> None:
    """Close a connection, but never wait on it for long. Pipecat 1.18's own timeout for a browser that never
    finished connecting cancels itself while closing, so aiortc's close never completes and every later
    disconnect() waits for it forever: the call would then never end, nor report, nor free its place."""
    try:
        async with asyncio.timeout(DISCONNECT_SECONDS):
            await connection.disconnect()
    except TimeoutError:
        logger.warning("Call {}: its connection did not close in {}s; leaving it", session_id, DISCONNECT_SECONDS)


class BrainLLM(OpenAILLMService):
    """The chat service can take tens of seconds before its first word (reasoning, retrieval)."""

    def create_client(self, api_key=None, base_url=None, default_headers=None, **_kwargs):
        return AsyncOpenAI(api_key=api_key, base_url=base_url, default_headers=default_headers, timeout=60.0, max_retries=3)


class CallMessages(RTVIProcessor):
    """Pipecat's browser messages, minus the ones that would write to the conversation around our own rules."""

    BLOCKED = frozenset({"send-text", "send-file", "raw-audio", "raw-audio-batch", "dtmf", "llm-function-call-result"})

    async def _handle_message(self, message, user_id=None):
        if message.type not in self.BLOCKED:
            await super()._handle_message(message, user_id)


class ListeningGate(BaseUserMuteStrategy):
    """The learner isn't heard until the opening was spoken, nor once the call is ending."""

    def __init__(self, closed: Callable[[], bool]) -> None:
        super().__init__()
        self._closed = closed

    async def process_frame(self, frame: Frame) -> bool:
        return self._closed()


class SpeechTracker(BaseObserver):
    """Is the agent speaking, or about to? A reply counts from the brain's first word until its audio has played."""

    def __init__(self, llm: FrameProcessor, assistants: FrameProcessor, on_speaking: Callable[[], None] | None = None) -> None:
        super().__init__()
        self._on_speaking = on_speaking  # each time the agent starts to speak
        self._llm = llm
        self._after_speaker = assistants  # it sits right after the speaker, and keeps the end marker to itself
        self.speaking = False
        self.replying = False
        self.last_started_at: float | None = None

    @property
    def quiet(self) -> bool:
        return not self.speaking and not self.replying

    async def on_push_frame(self, data: FramePushed) -> None:
        frame = data.frame
        if isinstance(frame, BotStartedSpeakingFrame):
            if not self.speaking:
                self.last_started_at = time.time()
                if self._on_speaking is not None:
                    self._on_speaking()
            self.speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self.speaking = False
        elif isinstance(frame, InterruptionFrame):
            self.replying = False
        elif isinstance(frame, LLMFullResponseStartFrame) and data.source is self._llm:
            self.replying = True
        elif isinstance(frame, LLMFullResponseEndFrame) and data.destination is self._after_speaker:
            self.replying = False


class Call:
    def __init__(
        self,
        settings: CallSettings,
        *,
        on_line: Callable[[dict[str, Any]], None] | None = None,
        usage: UsageReporter | None = None,
    ) -> None:
        self.settings = settings
        self.result = CallResult()
        self._on_line = on_line
        self._usage = usage
        self._context = LLMContext()  # kept when the learner reconnects
        self._code = CodeParts()
        self._whiteboards = Whiteboards(settings)
        self._opening_release = asyncio.Event()
        self._opening: asyncio.Task[None] | None = None
        self._opening_asked = False
        self._opening_spoken = not settings.hold_opening
        self._ending = False
        self._over = asyncio.Event()
        self._typed_before_opening: list[str] = []
        self._tasks: set[asyncio.Task[Any]] = set()
        self._silence: asyncio.Task[None] | None = None
        self._away: asyncio.Task[None] | None = None
        self._connection: asyncio.Task[None] | None = None
        self._joining = asyncio.Lock()
        # Of the current connection; None while the learner is away.
        self._worker: PipelineWorker | None = None
        self._speech: SpeechTracker | None = None
        self._turn = 0
        self._brain_failed_at = 0.0
        self._brain_failures = 0
        self._learner_speaking = False
        self._learner_started_at: float | None = None
        self._recording = CallRecording(settings) if recording_enabled() else None
        # The room (calls.room): its events in order, and the dispatcher that sends the agent in.
        self.room = Room(settings.session_id)
        self._rule = dispatch_rule()
        self._present: SmallWebRTCConnection | None = None  # the learner's connection in the room
        self._agent_sent: asyncio.Event | None = None  # set by the dispatcher, for the present connection
        self.room.on("learner.joined", self._dispatch)
        self.room.on("*", self._tell_room)
        self._start = StartTiming()
        self._screen = None if settings.anonymous else ScreenFeedbackRuntime(
            name=settings.session_id,
            quiet=lambda: self._worker is not None and self._quiet() and not self._learner_speaking,
            say=self._say_nudge,
            tell_page=self._tell_browser,
            note_sink=self._note_for_brain,
            usage_sink=usage.add_llm_usage if usage is not None else None,
        )

    # ---- rules ----

    def seconds_left(self) -> float | None:
        return seconds_until_end(self.settings.rules(), time.time())

    def input_allowed(self) -> bool:
        left = self.seconds_left()
        return not self._ending and (left is None or left > 0)

    # ---- running ----

    async def run(self) -> CallResult:
        """Lasts until the call is over, through any number of connections."""
        if self.settings.anonymous and not self.seconds_left():
            raise ValueError("A public call needs a deadline in the future")
        await self.room.emit("room.created")
        if self.seconds_left() is not None:
            self._spawn(self._end_at_deadline())
        if self._usage is not None:
            self._usage.start()
        if self._screen is not None:
            self._screen.start()
        self._away = self._spawn(self._wait_for_learner(UNUSED_CALL_SECONDS, "learner never joined"))
        try:
            await self._over.wait()
        finally:
            self._ending = True
            if self._connection is not None:
                await asyncio.gather(self._connection, return_exceptions=True)
            await self._stop_tasks()
            if self._screen is not None:
                await self._screen.close()
            if self._recording is not None:
                self._recording.close()
            logger.info("Call {} finished: {} ({})", self.settings.session_id, self.result.status, self.result.reason)
        return self.result

    async def join(self, connection: SmallWebRTCConnection) -> None:
        """The learner's page connected: for the first time, after a refresh, or in another tab, which replaces this one."""
        async with self._joining:
            previous, worker = self._connection, self._worker
            if worker is not None:
                await self._tell_browser({"type": "session-moved"})
                await self._disconnected(worker)
            elif previous is not None:
                previous.cancel()  # still in the room without the agent: the new page takes its place
            if previous is not None:
                await asyncio.gather(previous, return_exceptions=True)
            if self._over.is_set():
                await connection.disconnect()
                return
            self._connection = asyncio.create_task(self._attend(connection))
            self._connection.add_done_callback(self._connection_over)

    def _connection_over(self, finished: asyncio.Task[None]) -> None:
        if not finished.cancelled() and finished.exception() is not None:
            logger.opt(exception=finished.exception()).error("Call {}: its connection failed", self.settings.session_id)

    async def _connected(self) -> None:
        self._start.connected(time.monotonic(), held=self.settings.hold_opening)
        if self._away is not None:
            self._away.cancel()
            self._away = None
        if self._usage is not None:
            self._usage.learner_present(True)
        if not self._opening_asked:
            if self._opening is None or self._opening.done():
                self._opening = self._spawn(self._open())
        else:  # the opening was cut short by the reconnect: listen now
            await self._opening_done()

    async def _disconnected(self, worker: PipelineWorker) -> None:
        if worker is not self._worker:
            return
        self._worker = self._speech = None
        if self._usage is not None:
            self._usage.learner_present(False)
        if not self._opening_asked and self._opening is not None:
            self._opening.cancel()
            self._opening = None
        self._cancel_silence()
        if not self._over.is_set() and self._away is None:
            self._away = self._spawn(self._wait_for_learner(REJOIN_SECONDS, "learner left"))
        await worker.cancel(reason="learner disconnected")

    async def _wait_for_learner(self, seconds: float, reason: str) -> None:
        await asyncio.sleep(seconds)
        await self._finish("ABANDONED", reason)

    async def _attend(self, connection: SmallWebRTCConnection) -> None:
        """One learner connection in the room: the learner joins, the dispatcher sends the agent in, and the agent
        leaves with them. Pipecat holds the page's messages (its client-ready) until the agent attaches."""
        self._present, self._agent_sent, joined, served = connection, asyncio.Event(), False, False
        try:
            if await connection_state(connection, {"connected", "failed", "closed"}) != "connected":
                return
            joined = True
            await self.room.emit("learner.joined")
            left = asyncio.ensure_future(connection_state(connection, {"failed", "closed"}))
            sent = asyncio.ensure_future(self._agent_sent.wait())
            try:
                await asyncio.wait({left, sent}, return_when=asyncio.FIRST_COMPLETED)
            finally:
                left.cancel()
                sent.cancel()
            if not self._agent_sent.is_set():
                return
            served = True
            await self._serve(connection)
        finally:
            if self._present is connection:
                self._present = self._agent_sent = None
            if not served:
                await let_go(connection, self.settings.session_id)
            if joined:
                await self.room.emit("learner.left")

    async def _dispatch(self, _record: dict[str, Any]) -> None:
        """The dispatch rule (AGENT_DISPATCH). after-learner: the agent joins as soon as the learner is in."""
        if self._rule == "after-learner" and self._agent_sent is not None and not self._agent_sent.is_set():
            await self.room.emit("agent.dispatched", rule=self._rule)
            self._agent_sent.set()

    async def _tell_room(self, record: dict[str, Any]) -> None:
        """Every room event to the page, straight on the connection: it arrives before the agent is in."""
        if self._present is not None:
            self._present.send_app_message(ServerMessage(data={"type": "room", **record}).model_dump(exclude_none=True))

    async def _serve(self, connection: SmallWebRTCConnection) -> None:
        """One connection, from its pipeline's start to its end."""
        transport = SmallWebRTCTransport(
            webrtc_connection=connection,
            params=TransportParams(audio_in_enabled=True, audio_out_enabled=True),
        )
        stt = DeepgramFluxSTTService(
            api_key=os.environ["DEEPGRAM_API_KEY"],
            settings=DeepgramFluxSTTService.Settings(model="flux-general-en"),
            # Only writes down the words. We decide when the turn ends and ask for the rest of the text then.
            vad_force_turn_endpoint=self.settings.turn_detector == "own",
        )
        own = self.settings.turn_detector == "own"
        llm = BrainLLM(
            api_key=self.settings.runtime_token,
            base_url=os.environ["LLM_BASE_URL"],
            default_headers=self.settings.brain_headers(),
            settings=BrainLLM.Settings(model=os.getenv("LLM_MODEL", "").strip() or "trainertwin-runtime"),
        )
        users, assistants = LLMContextAggregatorPair(
            self._context,
            user_params=LLMUserAggregatorParams(
                # Over the agent's voice it takes two words to interrupt.
                user_turn_strategies=UserTurnStrategies(
                    start=[MinWordsUserTurnStartStrategy(min_words=2)],
                    stop=[FinishedSpeaking(TurnDetector()) if own else ExternalUserTurnStopStrategy()],
                ),
                user_mute_strategies=[ListeningGate(lambda: not self._opening_spoken or not self.input_allowed())],
                user_idle_timeout=USER_AWAY_SECONDS,
                vad_analyzer=SileroVADAnalyzer(),  # reports each silence, which the turn detector then judges
            ),
        )
        release = SentenceRelease(idle_s=float(os.getenv("TTS_IDLE_FLUSH_MS", "200")) / 1000)
        voice = build_voice(self.settings.voice)
        recorder = [self._recording.recorder()] if self._recording is not None else []
        pipeline = Pipeline([
            transport.input(), stt, users, llm, release, voice, transport.output(), *recorder, assistants,
        ])
        speech, latency = SpeechTracker(llm, assistants, self._first_word), UserBotLatencyObserver()
        observers = [speech, latency]
        if self._usage is not None:
            observers.append(UsageMeter(self._usage, stt=stt, voice=voice))
        worker = PipelineWorker(
            pipeline,
            params=PipelineParams(
                audio_in_sample_rate=16_000, audio_out_sample_rate=48_000, enable_metrics=True, enable_usage_metrics=True,
            ),
            rtvi_processor=CallMessages(),
            observers=observers,
            idle_timeout_secs=None,  # our own silence and deadline rules end calls
            enable_tracing=start_tracing(),
            conversation_id=self.settings.session_id,  # a rejoined page continues the same conversation
            additional_span_attributes=call_attributes(self.settings),
        )
        self._worker, self._speech = worker, speech
        self._bind(transport, worker, llm, users, assistants, speech, latency)
        runner = WorkerRunner(handle_sigint=False)
        await runner.add_workers(worker)
        screen = self._spawn(self._read_screen(connection)) if self._screen is not None else None
        try:
            await runner.run()
        finally:
            if screen is not None:
                screen.cancel()
            await self._disconnected(worker)  # it also ends by itself when a service fails for good
            await let_go(connection, self.settings.session_id)

    async def _read_screen(self, connection: SmallWebRTCConnection) -> None:
        """Keeps the latest frame of the learner's screen share, while the observer wants one.

        Frames are decoded only while read, and turned into a picture only when the observer looks at one."""
        assert self._screen is not None
        track = None
        while True:
            if not self._screen.wants_frames or not connection.is_connected():
                await asyncio.sleep(0.5)
                continue
            track = track or connection.screen_video_input_track()
            if track is None:
                await asyncio.sleep(2)
                continue
            try:
                frame = await asyncio.wait_for(track.recv(), 2)
            except TimeoutError:
                continue
            except Exception as error:  # the track ended; a new share comes with a renegotiation
                logger.debug("Call {}: screen share stopped: {}", self.settings.session_id, error)
                track = None
                await asyncio.sleep(1)
                continue
            if isinstance(frame, VideoFrame):
                self._screen.latest_frame = frame
            else:
                await asyncio.sleep(0.2)

    def _bind(self, transport, worker, llm, users, assistants, speech, latency) -> None:
        @worker.event_handler("on_pipeline_started")
        async def on_started(_worker, _frame):
            await self.room.emit("agent.joined")

        @transport.event_handler("on_client_connected")
        async def on_connected(_transport, _client):
            await self._connected()

        @transport.event_handler("on_client_disconnected")
        async def on_disconnected(_transport, _client):
            await self._disconnected(worker)

        @worker.rtvi.event_handler("on_client_message")
        async def on_message(_rtvi, message):
            await self._on_message(message.type, message.data if isinstance(message.data, dict) else {})

        @users.event_handler("on_user_turn_started")
        async def on_user_started(*_args):
            self._learner_speaking = True
            self._learner_started_at = time.time()
            self._cancel_silence()

        @users.event_handler("on_user_turn_stopped")
        async def on_user_stopped(_aggregator, _strategy, message):
            self._learner_speaking = False
            if message.content:
                self._turn += 1
                # When they began to speak: the web places key moments in the recording by it.
                began = self._learner_started_at or _epoch(message.timestamp)
                await self._say_transcript("user", message.content, began)
            self._learner_started_at = None

        @users.event_handler("on_user_turn_idle")
        async def on_idle(_aggregator):
            if self._silence is None and self._opening_spoken and self.input_allowed():
                self._silence = self._spawn(self._silence_cutoff())
                await self._ask_brain("developer", USER_INACTIVE_SIGNAL)

        @assistants.event_handler("on_assistant_turn_stopped")
        async def on_assistant_stopped(_aggregator, message):
            if message.content and message.content.strip() not in (BRAIN_FAILED_LINE, BRAIN_GAVE_UP_LINE):
                self._brain_failures = 0
            if message.content:
                # When its sound started, not when the brain started writing.
                started = max(_epoch(message.timestamp) or 0, speech.last_started_at or 0) or None
                await self._say_transcript("trainer", message.content, started, interrupted=message.interrupted)
            await self._opening_done()

        @worker.event_handler("on_pipeline_error")
        async def on_error(_worker, frame: ErrorFrame):
            logger.error("Call {}: {}", self.settings.session_id, frame.error)
            if frame.processor is llm:
                await self._brain_failed()
            await self._opening_done()  # a failed opening must not leave the learner unheard

        @latency.event_handler("on_latency_breakdown")
        async def on_latency(_observer, breakdown):
            if not self._turn:
                return
            parts = {item.processor.split("#")[0]: round(item.duration_secs * 1000) for item in breakdown.ttfb}
            line = {
                "sessionId": self.settings.session_id,
                "turnIndex": self._turn,
                "e2eLatencyMs": round(breakdown.total_secs * 1000),
                "endOfTurnDelayMs": round(breakdown.user_turn_secs * 1000) if breakdown.user_turn_secs else None,
                "llmTtftMs": parts.get("BrainLLM"),
                "ttsTtfbMs": parts.get("VoxCPM2Voice"),
            }
            logger.info("[voice-latency] {}", json.dumps(line))
            await self._tell_browser({"type": "latency", **line})

    async def _on_message(self, kind: str, data: dict[str, Any]) -> None:
        if kind == "end-call":
            self._spawn(self.end_after_goodbye())
        elif kind == "begin-opening":
            self._opening_release.set()
            self._start.released(time.monotonic())
        elif kind == "call-timing":
            self._start.page_said(data, time.monotonic())
        elif kind == SURFACE_STATE_TYPE:
            if self._screen is not None:
                self._screen.surface_state(data)
        elif self.settings.anonymous or not self.input_allowed():
            return
        elif kind == "chat-message":
            await self._take(str(data.get("text") or "").strip()[:MAX_TYPED_CHARACTERS])
        elif kind == "mcq-submission":
            await self._take(multiple_choice(data))
        elif kind == "code-submission":
            await self._take(self._code.add(data))
        elif kind == "whiteboard-evaluation":
            text, reply = self._whiteboards.check(data)
            if reply is not None:
                await self._tell_browser(reply)
            await self._take(text)

    async def _take(self, text: str | None) -> None:
        """Something the learner typed or submitted. The agent still speaks first."""
        if text and not self._opening_spoken:
            self._typed_before_opening.append(text)
        elif text:
            await self._submit(text)

    # ---- opening ----

    async def _open(self) -> None:
        if self.settings.hold_opening:
            try:
                await asyncio.wait_for(self._opening_release.wait(), OPENING_RELEASE_TIMEOUT)
            except TimeoutError:
                logger.warning("Call {}: the page never released the opening; speaking anyway", self.settings.session_id)
        if not self.input_allowed():
            return
        self._opening_asked = True
        await self._ask_brain("developer", OPENING_SIGNAL)
        await asyncio.sleep(OPENING_SPOKEN_TIMEOUT)
        while not self._quiet():
            await asyncio.sleep(0.2)
        await self._opening_done()

    async def _opening_done(self) -> None:
        if self._opening_spoken:
            return
        self._opening_spoken = True
        waiting, self._typed_before_opening = self._typed_before_opening, []
        for text in waiting:
            if self.input_allowed():
                await self._submit(text)

    # ---- speaking ----

    def _quiet(self) -> bool:
        return self._speech is None or self._speech.quiet

    async def _ask_brain(self, role: str, content: str) -> None:
        if self._worker is None:
            return
        await self._worker.queue_frame(LLMMessagesAppendFrame([{"role": role, "content": content}], run_llm=True))

    async def _submit(self, text: str) -> None:
        """A typed message: stops the agent, then counts as the learner's turn."""
        self._cancel_silence()
        if self._worker is not None:
            await self._worker.rtvi.interrupt_bot()
        self._turn += 1
        await self._say_transcript("user", text, time.time())
        await self._ask_brain("user", text)

    async def _say_nudge(self, text: str) -> None:
        """The screen observer's nudge: spoken, but kept out of the conversation; the brain gets a note instead."""
        if self._worker is not None:
            await self._worker.queue_frame(TTSSpeakFrame(text, append_to_context=False))

    async def _note_for_brain(self, text: str) -> None:
        if self._worker is not None:
            await self._worker.queue_frame(LLMMessagesAppendFrame([{"role": "developer", "content": text}], run_llm=False))

    async def _brain_failed(self) -> None:
        """Say so instead of going quiet; after several failures in a row, end the call."""
        now = time.monotonic()
        if not self.input_allowed() or now - self._brain_failed_at < BRAIN_ERROR_BURST_SECONDS or self._worker is None:
            return
        self._brain_failed_at = now
        self._brain_failures += 1
        if self._brain_failures < BRAIN_FAILURES_TO_END:
            await self._worker.queue_frame(TTSSpeakFrame(BRAIN_FAILED_LINE))
            return
        self._ending = True
        self._spawn(self._give_up())

    async def _give_up(self) -> None:
        await self._speak_line(BRAIN_GAVE_UP_LINE, 15)
        await self._finish("FAILED", "brain unavailable")

    async def _speak_line(self, line: str, timeout: float) -> None:
        """One of our fixed lines, heard to the end: nothing the learner does cuts it off."""
        worker, speech = self._worker, self._speech
        if worker is None or speech is None:
            return  # nobody is there to hear it
        frame = TTSSpeakFrame(line)
        frame.interruptible = False
        before = speech.last_started_at
        await worker.queue_frame(frame)
        try:
            async with asyncio.timeout(timeout):
                while speech.last_started_at == before and self._worker is worker:
                    await asyncio.sleep(0.05)
                await self._until_quiet()
        except TimeoutError:
            logger.warning("Call {}: a closing line did not finish in {}s", self.settings.session_id, timeout)

    async def _until_quiet(self) -> None:
        still = 0
        while still < 3:  # sentences have tiny gaps between them
            still = still + 1 if self._quiet() else 0
            await asyncio.sleep(0.05)

    # ---- ending ----

    async def stop(self, reason: str) -> None:
        """At once, without a goodbye."""
        await self._finish("ABANDONED", reason)

    async def end_after_goodbye(self) -> None:
        """The learner, or the brain, ended the call: finish the line being spoken, then leave."""
        if self._ending:
            return
        self._ending = True
        try:
            await asyncio.wait_for(self._until_quiet(), GOODBYE_PLAYOUT_TIMEOUT)
        except TimeoutError:
            pass
        await self._finish("COMPLETED", "ended")

    async def _end_at_deadline(self) -> None:
        notice = goodbye_delay(self.seconds_left() or 0.0)
        if notice is not None:
            await asyncio.sleep(notice)
            if self.input_allowed():
                left = self.seconds_left() or 0.0
                await self._speak_line(goodbye_line(self.settings.rules()), min(GOODBYE_LEAD_SECONDS, left))
                self._ending = True
        await asyncio.sleep(self.seconds_left() or 0.0)
        await self._finish("COMPLETED", "time limit")

    async def _silence_cutoff(self) -> None:
        await asyncio.sleep(SILENCE_CUTOFF_SECONDS - USER_AWAY_SECONDS)
        if not self.input_allowed():
            return
        self._ending = True
        await self._speak_line(silence_goodbye_line(self.settings.rules()), 15)
        await self._finish("ABANDONED", "silence")

    def _cancel_silence(self) -> None:
        # Once the goodbye has begun the call is ending; speaking no longer brings it back.
        if self._silence is not None and not self._ending:
            self._silence.cancel()
            self._silence = None

    async def _finish(self, status: str, reason: str) -> None:
        if self.result.reason:
            return
        self._ending = True
        self.result.status, self.result.reason = status, reason
        self._over.set()
        if self._worker is not None:
            # Every ending, so the page can say why: "completed", "abandoned" or "failed", and the reason.
            await self._tell_browser({"type": "session-ended", "status": status.lower(), "reason": reason})
            await self._worker.cancel(reason=reason)

    # ---- small things ----

    def _first_word(self) -> None:
        """The agent started to speak: the first time, the call's start delay is known."""
        timing = self._start.first_word(time.monotonic())
        if timing is None:
            return
        self._spawn(self.room.notify(self.room.mark("agent.first_word")))
        timing.update(self.room.steps())
        line = {"sessionId": self.settings.session_id, **timing}
        logger.info("[voice-start] {}", json.dumps(line))
        record_start(self.settings, timing)
        self._spawn(self._tell_browser({"type": "start-timing", **timing}))

    async def _say_transcript(self, role: str, text: str, spoken_at: float | None, **extra: Any) -> None:
        line: dict[str, Any] = {"role": role, "text": text.strip()}
        if spoken_at:
            line["spokenAt"] = round(spoken_at * 1000)
        self.result.transcript.append(line)
        if self._recording is not None:
            self._recording.line(line)
        if self._on_line is not None:
            self._on_line(line)
        if not text.startswith(SUBMISSION_PREFIX):  # the page already shows its own answer
            await self._tell_browser({"type": "transcript", **line, **extra})

    async def _tell_browser(self, data: dict[str, Any]) -> None:
        if self._worker is None:
            return
        try:
            await self._worker.rtvi.send_server_message(data)
        except Exception as error:  # the page may be gone already
            logger.debug("Could not send {} to the page: {}", data.get("type"), error)

    def _spawn(self, work: Awaitable[Any]) -> asyncio.Task[Any]:
        task = asyncio.ensure_future(work)
        self._tasks.add(task)

        def done(finished: asyncio.Task[Any]) -> None:
            self._tasks.discard(finished)
            if not finished.cancelled() and finished.exception() is not None:
                logger.opt(exception=finished.exception()).error("Call {}: a background task failed", self.settings.session_id)

        task.add_done_callback(done)
        return task

    async def _stop_tasks(self) -> None:
        current = asyncio.current_task()
        tasks = [task for task in self._tasks if task is not current]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def _epoch(timestamp: str | None) -> float | None:
    try:
        return datetime.fromisoformat(timestamp).timestamp() if timestamp else None
    except ValueError:
        return None
