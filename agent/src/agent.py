"""TrainerTwin LiveKit Voice Agent Worker."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import math
import os
import sys
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from dotenv import load_dotenv
from livekit import agents, api, rtc
from livekit.agents import Agent, room_io
from livekit.plugins import noise_cancellation

import telemetry
from recording import post_completion_webhook
from screen_feedback import ScreenFeedbackRuntime
from session import DEFAULT_LLM_BASE_URL, build_agent_session
from usage import UsageReporter

load_dotenv(override=True)

# Trust the local portless CA for https://*.localhost if present. Use the
# combined bundle (system roots + portless CA) — a CA-only file would break
# TLS to LiveKit/AWS. setup.sh builds the bundle.
_ca_bundle = os.path.expanduser("~/.portless/ca-bundle.pem")
_ca_only = os.path.expanduser("~/.portless/ca.pem")
_default_ca = _ca_bundle if os.path.exists(_ca_bundle) else _ca_only
if os.path.exists(_default_ca) and "SSL_CERT_FILE" not in os.environ:
    os.environ["SSL_CERT_FILE"] = _default_ca

logger = logging.getLogger("trainertwin_agent")
logging.basicConfig(level=logging.INFO)

GOODBYE_PLAYOUT_TIMEOUT = 20.0


async def wait_for_goodbye(session: Any, *, speak: bool = False) -> None:
    """Finish the line already being spoken, then return. No idle wait for another line."""
    del speak
    current = session.current_speech
    if current is None:
        return
    try:
        await asyncio.wait_for(current.wait_for_playout(), GOODBYE_PLAYOUT_TIMEOUT)
    except asyncio.TimeoutError:
        return

# Transport-only prompt. The configured remote brain owns all behavioral and session instructions.
COMMON_VOICE_PROMPT_PATH = Path(__file__).with_name("prompt.md")
COMMON_VOICE_INSTRUCTIONS = COMMON_VOICE_PROMPT_PATH.read_text(encoding="utf-8").strip()

AGENT_NAME = os.getenv("AGENT_NAME", "intervoo-agent")
WEB_URL = os.getenv("WEB_URL", "http://localhost:3000").rstrip("/")
_sessions: dict[str, dict[str, Any]] = {}

REQUIRED_ENV_VARS = (
    "LIVEKIT_URL",
    "LIVEKIT_API_KEY",
    "LIVEKIT_API_SECRET",
    "AGENT_NAME",
    "WEB_URL",
    "LLM_BASE_URL",
    "DEEPGRAM_API_KEY",
    "OPENROUTER_API_KEY",
    "AWS_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
)


def validate_environment() -> None:
    missing = [k for k in REQUIRED_ENV_VARS if not os.getenv(k, "").strip()]
    if not (os.getenv("AWS_S3_BUCKET", "").strip() or os.getenv("S3_BUCKET", "").strip()):
        missing.append("AWS_S3_BUCKET/S3_BUCKET")
    if missing:
        print(f"Missing required environment variables: {', '.join(missing)}", file=sys.stderr)
        sys.exit(1)


def parse_metadata(raw: str | None) -> dict[str, Any]:
    if not raw or not raw.strip():
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def seconds_until_end(metadata: dict[str, Any], now: float) -> float | None:
    """Learner minutes: seconds left until `ends_at` (unix seconds, set by the web), or None when not metered."""
    ends_at = metadata.get("ends_at")
    if isinstance(ends_at, bool) or not isinstance(ends_at, (int, float)) or not math.isfinite(ends_at) or ends_at <= 0:
        return None
    return max(0.0, float(ends_at) - now)


# Learner minutes: the agent says goodbye this long before the call is cut, then the learner's mic goes off.
# shortcut: fixed English lines in the agent's voice; persona-written or localized goodbyes when needed.
GOODBYE_LEAD_SECONDS = 20.0
GOODBYE_LINE = "We're nearly out of time for today, so let's stop here. Thanks for talking it through with me."
# A role play's client ends the call in character: no mention of minutes or practice.
ROLEPLAY_GOODBYE_LINE = "Sorry, I have to jump to another call now. Let's pick this up another time. Bye for now."


def goodbye_line(metadata: dict[str, Any]) -> str:
    """The goodbye before the minutes run out: the client's own for a role play, the twin's otherwise."""
    return ROLEPLAY_GOODBYE_LINE if metadata.get("agent_kind") == "ROLEPLAY" else GOODBYE_LINE


# A learner silent this long is treated as gone: a short goodbye, then the call ends (counted from the last time
# anyone spoke; "away" itself fires after session.py's user_away_timeout, when the nudge is sent).
SILENCE_CUTOFF_SECONDS = 120.0
USER_AWAY_SECONDS = 60.0
SILENCE_GOODBYE_LINE = "It's gone quiet, so I'll end the call here. Come back any time."
ROLEPLAY_SILENCE_GOODBYE_LINE = "Seems you've stepped away, so I'll let you go. Bye for now."


def silence_goodbye_line(metadata: dict[str, Any]) -> str:
    """The goodbye when the learner has gone quiet: the client's own for a role play, the twin's otherwise."""
    return ROLEPLAY_SILENCE_GOODBYE_LINE if metadata.get("agent_kind") == "ROLEPLAY" else SILENCE_GOODBYE_LINE


def goodbye_delay(limit: float) -> float | None:
    """Seconds from now until the goodbye, or None when the call is too short to fit one before the end."""
    return limit - GOODBYE_LEAD_SECONDS if limit > GOODBYE_LEAD_SECONDS * 2 else None


# Client gated on the intro video: the greeting releases on "begin-opening". The fixed
# 60s cap keeps dead clients (refresh loops, broken video) from stalling sessions; keep
# intro clips comfortably under it.
OPENING_RELEASE_TIMEOUT = 60.0
USER_INACTIVE_SIGNAL = "__TRAINERTWIN_USER_INACTIVE__"
MCQ_SUBMISSION_PREFIX = "__TRAINERTWIN_MCQ_SUBMISSION__:"
CODE_SUBMISSION_PREFIX = "__TRAINERTWIN_CODE_SUBMISSION__:"
WHITEBOARD_SUBMISSION_PREFIX = "__TRAINERTWIN_WHITEBOARD_SUBMISSION__:"
# The common voice prompt lives in prompt.md next to this file and is loaded
# at import time (see COMMON_VOICE_INSTRUCTIONS above).


class TrainerAgent(Agent):
    """Voice transport that delegates conversation flow to the configured TrainerTwin brain."""

    def __init__(
        self,
        *,
        tools: list[Any],
        room_name: str,
        opening_release: asyncio.Event,
        hold_opening: bool = False,
        pending_input: list[str] | None = None,
        input_allowed: Callable[[], bool] = lambda: True,
    ) -> None:
        super().__init__(
            instructions=COMMON_VOICE_INSTRUCTIONS,
            tools=tools,
        )
        self.room_name = room_name
        self.opening_release = opening_release
        self.hold_opening = hold_opening
        self.opening_complete = False
        self.pending_input = pending_input if pending_input is not None else []
        self.input_allowed = input_allowed

    def _resume_user_input(self) -> None:
        """Re-enable the mic and flush user messages buffered during the intro.
        Called only after the opening reply is fully spoken so the trainer
        always speaks first."""
        if not self.input_allowed():
            self.pending_input.clear()
            return
        try:
            self.session.input.set_audio_enabled(True)
        except Exception as exc:
            logger.debug("Mic resume note for room %s: %s", self.room_name, exc)
        for text in self.pending_input:
            asyncio.create_task(self.session.generate_reply(user_input=text))
        self.pending_input.clear()

    async def inject_screen_note(self, text: str) -> None:
        """Add observer context without triggering another model turn."""
        chat_ctx = self.chat_ctx.copy()
        chat_ctx.add_message(
            role="developer",
            content=text,
            extra={"internal_screen_observer": True},
        )
        await self.update_chat_ctx(chat_ctx)

    async def on_enter(self) -> None:
        # When the scenario ships an intro clip (hold_opening room metadata), the client
        # plays it inside the session and sends {"type": "begin-opening"} when it ends so
        # the first speech picks up seamlessly instead of talking over the clip. Without
        # the flag the greeting starts immediately (old-client / rollout-skew safe). A
        # timeout keeps dead clients (refresh loops, broken video) from stalling sessions.
        try:
            if not self.hold_opening:
                await self._generate_opening()
                return
            logger.info("TrainerAgent entered room %s, waiting for opening release", self.room_name)
            try:
                await asyncio.wait_for(self.opening_release.wait(), timeout=OPENING_RELEASE_TIMEOUT)
            except asyncio.TimeoutError:
                logger.warning(
                    "No opening release after %.0fs for room %s; speaking anyway",
                    OPENING_RELEASE_TIMEOUT,
                    self.room_name,
                )
            await self._generate_opening()
            self._resume_user_input()
        finally:
            self.opening_complete = True

    async def _generate_opening(self) -> None:
        if not self.input_allowed():
            return
        try:
            await self.session.generate_reply(instructions="session-start")
        except Exception as exc:
            logger.exception("Failed to generate initial reply: %s", exc)


def register_inactivity_nudge(session: Any, agent: TrainerAgent) -> None:
    @session.on("user_state_changed")
    def on_user_state_changed(event: Any) -> None:
        if event.new_state != "away" or not agent.opening_complete or not agent.input_allowed():
            return
        logger.info("User inactive for 60s in room %s; sending nudge", agent.room_name)
        # generate_reply schedules the reply itself and returns its SpeechHandle (older versions returned a
        # coroutine). Wrapping a handle in create_task raised a TypeError here, which also stopped the session
        # from calling this event's other handlers (the silence cutoff never started).
        reply = session.generate_reply(instructions=USER_INACTIVE_SIGNAL)
        if asyncio.iscoroutine(reply):
            asyncio.create_task(reply)


def register_silence_cutoff(
    session: Any,
    agent: TrainerAgent,
    end_call: Callable[[], Awaitable[None]],
    *,
    goodbye: str,
    wait: float = SILENCE_CUTOFF_SECONDS - USER_AWAY_SECONDS,
) -> None:
    """Ends a call the learner has walked away from (a switched tab, a locked phone): once they've been away (after
    the nudge), a further `wait` of silence brings a goodbye and the end. Only their speaking resets it; the
    twin's own nudge doesn't. A call already ending (its time limit, the learner's own goodbye) is left alone."""
    pending: dict[str, asyncio.Task[None] | None] = {"task": None}

    async def cut() -> None:
        await asyncio.sleep(wait)
        if not agent.input_allowed():
            return
        logger.info("User silent for %ss in room %s; ending the call", SILENCE_CUTOFF_SECONDS, agent.room_name)
        try:
            handle = session.say(goodbye, allow_interruptions=False)
            await asyncio.wait_for(handle.wait_for_playout(), timeout=15)
        except Exception as exc:
            logger.warning("Silence goodbye failed room=%s error=%s", agent.room_name, exc)
        # Another ending (the time limit, the learner's goodbye) may have started while this goodbye played: it owns
        # the end.
        if not agent.input_allowed():
            return
        await end_call()

    @session.on("user_state_changed")
    def on_user_state_changed(event: Any) -> None:
        task = pending["task"]
        if event.new_state == "away":
            if agent.opening_complete and agent.input_allowed() and task is None:
                logger.info("User away in room %s; ending the call in %ss unless they speak", agent.room_name, wait)
                pending["task"] = asyncio.create_task(cut())
        elif event.new_state == "speaking" and task is not None:
            logger.info("User spoke in room %s; silence cutoff cancelled", agent.room_name)
            task.cancel()
            pending["task"] = None

    @session.on("close")
    def on_close(_event: Any) -> None:
        # The session is over by another route: a cutoff still waiting must not speak or end anything.
        task = pending["task"]
        if task is not None:
            task.cancel()
            pending["task"] = None


def register_latency_logging(session: Any, *, session_id: str, room_name: str) -> None:
    turn_index = 0

    @session.on("conversation_item_added")
    def on_conversation_item_added(event: Any) -> None:
        nonlocal turn_index
        item = event.item
        if getattr(item, "type", None) != "message":
            return

        metrics = getattr(item, "metrics", None) or {}
        if not metrics:
            return

        role = getattr(item, "role", "unknown")
        if role == "user":
            turn_index += 1

        payload: dict[str, Any] = {
            "sessionId": session_id,
            "roomName": room_name,
            "turnIndex": turn_index,
            "messageId": getattr(item, "id", None),
            "role": role,
            "interrupted": bool(getattr(item, "interrupted", False)),
            "loggedAtMs": round(time.time() * 1000),
        }
        created_at = getattr(item, "created_at", None)
        if isinstance(created_at, (int, float)):
            payload["createdAtMs"] = round(created_at * 1000)
        for source, target in (
            ("transcription_delay", "transcriptionDelayMs"),
            ("end_of_turn_delay", "endOfTurnDelayMs"),
            ("on_user_turn_completed_delay", "userTurnCallbackDelayMs"),
            ("llm_node_ttft", "llmTtftMs"),
            ("tts_node_ttfb", "ttsTtfbMs"),
            ("playback_latency", "playbackLatencyMs"),
            ("e2e_latency", "e2eLatencyMs"),
        ):
            value = metrics.get(source)
            if isinstance(value, (int, float)):
                payload[target] = round(value * 1000, 1)

        for source, prefix in (("stt_metadata", "stt"), ("llm_metadata", "llm"), ("tts_metadata", "tts")):
            metadata = metrics.get(source) or {}
            if metadata.get("model_provider"):
                payload[f"{prefix}Provider"] = metadata["model_provider"]
            if metadata.get("model_name"):
                payload[f"{prefix}Model"] = metadata["model_name"]

        logger.info("[voice-latency] %s", json.dumps(payload, separators=(",", ":")))


async def entrypoint(ctx: agents.JobContext) -> None:
    # Langfuse: enrich logs and flush buffered spans when the job shuts down
    ctx.log_context_fields.update(telemetry.session_attributes())

    async def flush_trace() -> None:
        telemetry.force_flush()

    ctx.add_shutdown_callback(flush_trace)

    raw_meta = ctx.job.metadata or ctx.job.room.metadata or ctx.room.metadata
    metadata = parse_metadata(raw_meta)
    anonymous = metadata.get("anonymous") is True
    initial_limit = seconds_until_end(metadata, time.time())
    if anonymous and (initial_limit is None or initial_limit <= 0):
        logger.error("Public session missing a live absolute deadline room=%s", ctx.room.name)
        await ctx.api.room.delete_room(api.DeleteRoomRequest(room=ctx.room.name))
        return

    session_id = str(metadata.get("sessionId") or metadata.get("session_id") or ctx.room.name).strip()
    runtime_token = str(metadata.get("runtimeToken") or metadata.get("runtime_token") or "").strip()
    if not runtime_token:
        logger.error("Runtime token missing from job metadata for session %s", session_id)
        return
    configured_llm_base = os.getenv("LLM_BASE_URL", "").strip()
    # The chat service runs every session (session.py); the web's own runtime is gone.
    llm_base = (configured_llm_base or DEFAULT_LLM_BASE_URL).rstrip("/")
    parsed_llm_base = urlsplit(llm_base)
    if anonymous and (
        not configured_llm_base
        or parsed_llm_base.scheme not in ("http", "https")
        or not parsed_llm_base.netloc
        or parsed_llm_base.path.rstrip("/").endswith("/api/v1")
        or not os.getenv("COPILOT_SERVICE_SECRET", "").strip()
    ):
        logger.error("Public sessions require a chat LLM_BASE_URL and service authentication room=%s", ctx.room.name)
        await ctx.api.room.delete_room(api.DeleteRoomRequest(room=ctx.room.name))
        return
    voice = str(metadata.get("voice") or "").strip()
    org_id = str(metadata.get("orgId") or metadata.get("org_id") or "shared").strip()

    # ponytail: webhook path hardcoded; if another endpoint is ever needed, pass it via room metadata
    webhook_raw = str(metadata.get("webhook_url") or "").strip()
    if webhook_raw.startswith("/"):
        webhook_url = f"{WEB_URL}{webhook_raw}"
    else:
        webhook_url = webhook_raw or f"{WEB_URL}/api/sessions/webhook"

    # Client holds the greeting until its intro video finishes; released via data packet. The
    # listener is attached BEFORE connecting: the client publishes "begin-opening" as soon as it
    # sees this participant, so a listener registered after connect can miss the single packet the
    # client sends and leave the session silent until OPENING_RELEASE_TIMEOUT.
    opening_release = asyncio.Event()
    active_session: Any = None
    pending_chat_messages: list[str] = []
    pending_code_submissions: dict[str, dict[str, Any]] = {}
    accepted_whiteboard_signatures: set[str] = set()
    participant_identity: str | None = None
    hold_opening = not anonymous and bool(metadata.get("hold_opening"))
    deadline_expired = False
    call_ending = False

    def input_allowed() -> bool:
        remaining = seconds_until_end(metadata, time.time())
        return not call_ending and not deadline_expired and (remaining is None or remaining > 0)

    async def leave_after_goodbye(speak: bool) -> None:
        session = active_session
        if session is not None:
            session.input.set_audio_enabled(False)
        pending_chat_messages.clear()
        try:
            if session is not None:
                await wait_for_goodbye(session, speak=speak)
        except Exception as exc:
            logger.warning("Goodbye playout failed room=%s error=%s", ctx.room.name, exc)
        try:
            await ctx.room.local_participant.publish_data(
                json.dumps({"type": "session-ended", "status": "completed"}).encode("utf-8"),
                reliable=True,
            )
        except Exception as exc:
            logger.warning("Could not tell the browser the call ended room=%s error=%s", ctx.room.name, exc)
        state = _sessions.setdefault(ctx.room.name, {})
        state["end_status"] = "COMPLETED"
        if session is not None:
            # The one goodbye was already awaited. Do not drain a second speech handle.
            session.shutdown(drain=False)
        else:
            ctx.shutdown(reason="call_ended")

    async def end_at_deadline(limit: float) -> None:
        nonlocal deadline_expired
        notice = goodbye_delay(limit)
        if notice is not None:
            await asyncio.sleep(notice)
            if active_session is not None and input_allowed():
                try:
                    handle = active_session.say(goodbye_line(metadata), allow_interruptions=False)
                    remaining = seconds_until_end(metadata, time.time()) or 0.0
                    await asyncio.wait_for(handle.wait_for_playout(), timeout=min(GOODBYE_LEAD_SECONDS, remaining))
                    active_session.input.set_audio_enabled(False)
                except Exception as exc:
                    logger.warning("Deadline goodbye failed room=%s error=%s", ctx.room.name, exc)
        await asyncio.sleep(seconds_until_end(metadata, time.time()) or 0.0)
        deadline_expired = True
        pending_chat_messages.clear()
        if active_session is not None:
            active_session.input.set_audio_enabled(False)
            active_session.shutdown(drain=False)
        logger.info("Room %s reached its minutes limit; ending session", ctx.room.name)
        await ctx.api.room.delete_room(api.DeleteRoomRequest(room=ctx.room.name))

    deadline_task = asyncio.create_task(end_at_deadline(initial_limit)) if initial_limit is not None else None

    async def cancel_deadline() -> None:
        if deadline_task is not None and not deadline_task.done():
            deadline_task.cancel()
            await asyncio.gather(deadline_task, return_exceptions=True)

    ctx.add_shutdown_callback(cancel_deadline)

    async def hand_over(text: str) -> None:
        """SPIKE, approach A: let the current line finish, take the next voice, pass the brain its message."""
        if active_session is None:
            return
        await wait_for_goodbye(active_session)
        active_session.tts._wrapped_tts.update_voice(str(metadata.get("next_voice") or ""))
        await ctx.room.local_participant.publish_data(
            json.dumps({"type": "handed-over"}).encode("utf-8"), reliable=True
        )
        submit_user_input(text)

    def submit_user_input(text: str) -> None:
        if anonymous or not input_allowed():
            return
        # While the intro video holds the opening, buffer learner input so the
        # trainer still speaks first; flushed by TrainerAgent._resume_user_input.
        if hold_opening and not opening_release.is_set():
            pending_chat_messages.append(text)
            return
        if active_session is not None:
            asyncio.create_task(active_session.generate_reply(user_input=text))
        else:
            pending_chat_messages.append(text)

    def on_data_received(packet: rtc.DataPacket) -> None:
        nonlocal call_ending
        try:
            msg = json.loads(packet.data)
        except Exception:
            return
        if not isinstance(msg, dict):
            return
        msg_type = msg.get("type")
        if msg_type == "end-call":
            if call_ending:
                return
            call_ending = True
            asyncio.create_task(leave_after_goodbye(msg.get("speak") is True))
            return
        if not input_allowed() or (anonymous and msg_type != "begin-opening"):
            return
        if msg_type == "begin-opening":
            opening_release.set()
        elif msg_type == "hand-over":
            asyncio.create_task(hand_over(str(msg.get("text") or "")))
        elif msg_type == "chat-message":
            text = str(msg.get("text") or "").strip()
            if text:
                logger.info("Received chat message from participant: %s", text[:80])
                submit_user_input(text)
        elif msg_type == "mcq-submission" and msg.get("submitted") is True:
            option_id = str(msg.get("optionId") or "").strip()
            option_text = str(msg.get("optionText") or "").strip()
            question_id = str(msg.get("questionId") or "").strip()
            if question_id and option_id and option_text and len(option_text) <= 2_000:
                logger.info("Received MCQ submission question_id=%s option_id=%s", question_id[:80], option_id[:20])
                submit_user_input(
                    MCQ_SUBMISSION_PREFIX
                    + json.dumps(
                        {
                            "questionId": question_id,
                            "optionId": option_id,
                            "optionText": option_text,
                        },
                        separators=(",", ":"),
                    )
                )
        elif msg_type == "whiteboard-evaluation":
            payload = msg.get("payload")
            signature = msg.get("signature")
            if not isinstance(payload, str) or not isinstance(signature, str):
                return
            signing_secret = (
                os.getenv("WHITEBOARD_EVALUATION_SIGNING_SECRET", "").strip()
                or os.getenv("LIVEKIT_API_SECRET", "").strip()
            )
            expected_signature = hmac.new(
                signing_secret.encode("utf-8"),
                payload.encode("utf-8"),
                hashlib.sha256,
            ).hexdigest()
            try:
                assessment = json.loads(payload)
            except Exception:
                return
            if not isinstance(assessment, dict):
                return
            question_id = str(assessment.get("questionId") or "").strip()
            revision = assessment.get("revision")
            evaluated_at = assessment.get("evaluatedAt")
            accepted = (
                bool(signing_secret)
                and hmac.compare_digest(expected_signature, signature)
                and signature not in accepted_whiteboard_signatures
                and assessment.get("version") == 1
                and assessment.get("roomName") == ctx.room.name
                and assessment.get("participantIdentity") == participant_identity
                and bool(question_id)
                and isinstance(revision, int)
                and isinstance(evaluated_at, int)
                and abs(int(time.time() * 1000) - evaluated_at) <= 10 * 60 * 1000
                and assessment.get("evaluationStatus") == "completed"
            )
            if accepted:
                accepted_whiteboard_signatures.add(signature)

            async def acknowledge_whiteboard() -> None:
                await ctx.room.local_participant.publish_data(
                    json.dumps(
                        {
                            "type": "whiteboard_answer_status",
                            "questionId": question_id,
                            "revision": revision if isinstance(revision, int) else 0,
                            "status": "accepted" if accepted else "rejected",
                            **({} if accepted else {"message": "The whiteboard assessment could not be verified."}),
                        }
                    ).encode("utf-8"),
                    reliable=True,
                )
                if accepted:
                    logger.info("Received verified whiteboard assessment question_id=%s", question_id[:80])
                    submit_user_input(WHITEBOARD_SUBMISSION_PREFIX + payload)

            asyncio.create_task(acknowledge_whiteboard())
        elif msg_type == "code-submission":
            submission_id = str(msg.get("submissionId") or "").strip()
            question_id = str(msg.get("questionId") or "").strip()
            language = str(msg.get("language") or "text").strip()[:40]
            index = msg.get("index")
            total = msg.get("total")
            chunk = msg.get("chunk")
            if (
                not submission_id
                or not isinstance(index, int)
                or not isinstance(total, int)
                or total < 1
                or total > 10
                or index < 0
                or index >= total
                or not isinstance(chunk, str)
            ):
                return
            if submission_id not in pending_code_submissions and len(pending_code_submissions) >= 20:
                return
            pending = pending_code_submissions.setdefault(
                submission_id,
                {"question_id": question_id, "language": language, "total": total, "chunks": {}},
            )
            if pending["total"] != total or pending["question_id"] != question_id:
                pending_code_submissions.pop(submission_id, None)
                return
            pending["chunks"][index] = chunk
            if len(pending["chunks"]) == total:
                code = "".join(pending["chunks"][part] for part in range(total))
                pending_code_submissions.pop(submission_id, None)
                if len(code) > 20000:
                    return
                logger.info("Received code submission question_id=%s language=%s chars=%s", question_id[:80], language, len(code))
                submit_user_input(
                    CODE_SUBMISSION_PREFIX
                    + json.dumps(
                        {
                            "questionId": question_id,
                            "language": language,
                            "code": code,
                        },
                        separators=(",", ":"),
                    )
                )

    ctx.room.on("data_received", on_data_received)

    await ctx.connect()
    persona_name = str(metadata.get("persona_name") or "").strip()[:120]
    if persona_name:
        try:
            await ctx.room.local_participant.set_name(persona_name)
        except Exception as exc:
            logger.warning("Could not name agent participant room=%s error=%s", ctx.room.name, exc)
    logger.info("Agent connected to room %s for session %s", ctx.room.name, session_id)

    for _ in range(60):
        if not input_allowed():
            return
        for p in ctx.room.remote_participants.values():
            if p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_AGENT:
                continue  # SPIKE, approach B: the agent being replaced may still be here
            participant_identity = p.identity
            break
        if participant_identity:
            break
        await asyncio.sleep(0.5)

    if not participant_identity:
        participant_identity = f"candidate-{session_id}"

    agent_slug = str(metadata.get("agent_id") or metadata.get("agentSlug") or "").strip()
    extra_headers: dict[str, str] = {
        "x-trainertwin-session-id": session_id,
        "x-trainertwin-org-id": org_id,
        "x-trainertwin-agent-slug": agent_slug,
        "x-trainertwin-mode": "voice",
        "x-trainertwin-runtime-token": runtime_token,
    }
    copilot_secret = os.getenv("COPILOT_SERVICE_SECRET", "").strip()
    # The chat bridge authenticates with Basic org:secret.
    if copilot_secret and org_id:
        import base64
        b64_auth = base64.b64encode(f"{org_id}:{copilot_secret}".encode()).decode()
        extra_headers["Authorization"] = f"Basic {b64_auth}"

    session = build_agent_session(
        api_key=runtime_token,
        voice=voice,
        extra_headers=extra_headers,
    )

    _sessions[ctx.room.name] = {
        "session_id": session_id,
        "runtime_token": runtime_token,
        "webhook_url": webhook_url,
        "participant_identity": participant_identity,
        "session": session,
        "keep_room": metadata.get("keep_room") is True,
    }

    # Live usage: STT/TTS seconds + conversation time, posted every ~10s (LLM tokens come from chat).
    usage_secret = os.getenv("COPILOT_SERVICE_SECRET", "").strip()
    usage: UsageReporter | None = None
    if usage_secret:
        usage = UsageReporter(
            session_id=session_id,
            stream_id=ctx.job.id,
            url=f"{WEB_URL}/api/internal/usage",
            secret=usage_secret,
        )
        session.on("session_usage_updated", lambda ev: usage.on_session_usage(ev.usage))
        ctx.room.on("participant_connected", lambda _p: usage.participants_changed(ctx.room))
        ctx.room.on("participant_disconnected", lambda _p: usage.participants_changed(ctx.room))
        usage.participants_changed(ctx.room)
        usage.start()
        _sessions[ctx.room.name]["usage"] = usage
    else:
        logger.warning("COPILOT_SERVICE_SECRET missing; usage reporting disabled for %s", session_id)

    agent = TrainerAgent(
        tools=[],
        room_name=ctx.room.name,
        opening_release=opening_release,
        hold_opening=hold_opening,
        pending_input=pending_chat_messages,
        input_allowed=input_allowed,
    )
    register_inactivity_nudge(session, agent)

    async def end_for_silence() -> None:
        state = _sessions.get(ctx.room.name)
        if state is not None:
            state["end_status"] = "ABANDONED"
        try:
            await ctx.api.room.delete_room(api.DeleteRoomRequest(room=ctx.room.name))
        except Exception as exc:
            logger.debug("Room teardown note: %s", exc)

    register_silence_cutoff(session, agent, end_for_silence, goodbye=silence_goodbye_line(metadata))
    register_latency_logging(session, session_id=session_id, room_name=ctx.room.name)
    screen_feedback = None if anonymous else ScreenFeedbackRuntime(
        room=ctx.room,
        participant_identity=participant_identity,
        note_sink=agent.inject_screen_note,
        usage_sink=usage.add_llm_usage if usage is not None else None,
    )
    _sessions[ctx.room.name]["screen_feedback"] = screen_feedback

    async def watch_empty_room() -> None:
        """Tab death skips finalize AND the job lingers (close_on_disconnect=False).
        After a 30s grace (page refreshes reconnect), tear the room down so
        on_session_end fires and the session row doesn't stay 'active' forever."""
        while True:
            await asyncio.sleep(5)
            if ctx.room.remote_participants:
                continue
            for _ in range(6):
                await asyncio.sleep(5)
                if ctx.room.remote_participants:
                    break
            else:
                state = _sessions.get(ctx.room.name)
                if state is not None:
                    state["end_status"] = "ABANDONED"
                logger.info("Room %s empty for 30s; ending abandoned session", ctx.room.name)
                try:
                    await ctx.api.room.delete_room(api.DeleteRoomRequest(room=ctx.room.name))
                except Exception as exc:
                    logger.debug("Room teardown note: %s", exc)
                return

    if not input_allowed():
        return
    active_session = session
    await session.start(
        room=ctx.room,
        agent=agent,
        room_options=room_io.RoomOptions(
            text_input=not anonymous,
            video_input=False,
            audio_input=room_io.AudioInputOptions(
                noise_cancellation=noise_cancellation.BVC(),
            ),
            close_on_disconnect=False,
        ),
        session_host=not anonymous,
    )
    if hold_opening:
        # Keep the learner's mic out of the session until the opening has been
        # spoken; otherwise speech during the intro races the greeting.
        session.input.set_audio_enabled(False)
    if not input_allowed():
        session.input.set_audio_enabled(False)
        session.shutdown(drain=False)
        return
    if screen_feedback is not None:
        await screen_feedback.start(session)
    if not (hold_opening and not opening_release.is_set()):
        for pending_text in pending_chat_messages:
            asyncio.create_task(session.generate_reply(user_input=pending_text))
        pending_chat_messages.clear()
    asyncio.create_task(watch_empty_room())


async def on_session_end(ctx: agents.JobContext) -> None:
    logger.info("Session ending for room %s", ctx.room.name)
    state = _sessions.pop(ctx.room.name, None) or {}

    screen_feedback = state.get("screen_feedback")
    if screen_feedback is not None:
        try:
            await asyncio.wait_for(screen_feedback.close(), timeout=5)
        except asyncio.TimeoutError:
            logger.warning("Screen feedback shutdown timed out room=%s", ctx.room.name)

    transcript = []
    session_obj = state.get("session")

    usage = state.get("usage")
    if usage is not None:
        try:
            await asyncio.wait_for(usage.close(session_obj.usage if session_obj is not None else None), timeout=6)
        except Exception as exc:
            logger.warning("Final usage flush failed room=%s error=%s", ctx.room.name, exc)
    if session_obj is not None:
        for item in session_obj.history.items:
            if item.type == "message" and item.role in ("user", "assistant"):
                text = (item.text_content or "").strip()
                if text:
                    line = {"role": "user" if item.role == "user" else "trainer", "text": text}
                    # When the line was spoken (epoch ms): the web places report key moments in the recording with it.
                    spoken = (item.metrics or {}).get("started_speaking_at") or item.created_at
                    if spoken:
                        line["spokenAt"] = round(spoken * 1000)
                    transcript.append(line)

    webhook_url = state.get("webhook_url") or f"{WEB_URL}/api/sessions/webhook"
    payload = {
        "session_id": state.get("session_id") or ctx.room.name,
        "room_name": ctx.room.name,
        "audio_url": state.get("audio_url"),
        "audio_s3_key": state.get("audio_s3_key"),
        "video_url": state.get("video_url"),
        "video_s3_key": state.get("video_s3_key"),
        "status": state.get("end_status") or "COMPLETED",
        "participant_identity": state.get("participant_identity"),
        "transcript": transcript,
    }

    await post_completion_webhook(webhook_url, payload)

    if state.get("keep_room"):
        # SPIKE, approach B: another agent is taking over in this room.
        return

    try:
        await ctx.api.room.delete_room(api.DeleteRoomRequest(room=ctx.room.name))
        logger.info("Room %s gracefully destroyed", ctx.room.name)
    except Exception as exc:
        logger.debug("Room deletion note: %s", exc)


# Runs at import: the cloud/Docker path (`livekit.agents start`) imports this
# module and runs the server without ever calling main(). setup is idempotent.
telemetry.setup_langfuse()

server = agents.AgentServer()
server.rtc_session(agent_name=AGENT_NAME, on_session_end=on_session_end)(entrypoint)


def main() -> None:
    validate_environment()
    agents.cli.run_app(server)


if __name__ == "__main__":
    main()
