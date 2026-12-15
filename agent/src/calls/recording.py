"""The call's audio: recorded with Pipecat's AudioBufferProcessor, kept on disk, uploaded to S3 when the call is over.

In the call's process, the learner and the agent are mixed into one track and written to disk every few seconds, so a
long call does not grow in memory and a crash loses at most those seconds. A reloaded page continues the same file;
the time it was away is silence, so a second in the file is a second of the call (the web places key moments by it).

The transcript is written beside it, line by line. If the server itself dies, its next start sends the call's report
(ABANDONED) from it, then the recording.

When the call is over, the server compresses the file to AAC (.m4a), uploads it, checks it is there, tells the web its
key, then deletes the local copy. A recording left behind by a crash is uploaded when the server starts again.

Recording is on when an S3 bucket is set (AWS_S3_BUCKET or S3_BUCKET), as it was with LiveKit egress.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from loguru import logger
from pipecat.frames.frames import Frame, InputAudioRawFrame, OutputAudioRawFrame
from pipecat.processors.audio.audio_buffer_processor import AudioBufferProcessor
from pipecat.processors.frame_processor import FrameDirection

from calls.report import post_to_web, report_url
from calls.settings import CallSettings

SAMPLE_RATE = 24_000  # speech; the agent's voice is resampled from 48 kHz
CHUNK_SECONDS = 5  # written to disk this often
MAX_GAP_SECONDS = 15 * 60  # a page away longer than this is not filled with silence
BITRATE = 48_000
PCM, INFO, COMPRESSED = "audio.pcm", "info.json", "audio.m4a"
TRANSCRIPT, REPORTED = "transcript.jsonl", "reported"  # the transcript, kept in case the server dies; its report sent
WAITS = (5, 30, 120)  # between upload attempts; after that the next start of the server tries again


def bucket() -> str:
    return (os.getenv("AWS_S3_BUCKET") or os.getenv("S3_BUCKET") or "").strip()


def enabled() -> bool:
    return bool(bucket())


def folder() -> Path:
    return Path(os.getenv("RECORDINGS_DIR", "recordings")).resolve()


def s3_key(org_id: str, session_id: str, started_at_ms: int) -> str:
    """The layout LiveKit egress used, so the web's own-org check (orgOwnKey) accepts it."""
    prefix = os.getenv("S3_BASE_PREFIX", "trainertwin-dev").strip("/")
    stamp = datetime.fromtimestamp(started_at_ms / 1000, UTC).strftime("%Y%m%d_%H%M%S")
    return f"{prefix}/{org_id}/recordings/{session_id}_{stamp}/{COMPRESSED}"


# ---- in the call's process ----


class CallRecording:
    """One file for the whole call, through any number of connections."""

    def __init__(self, settings: CallSettings) -> None:
        self.settings = settings
        self.directory = folder() / _safe(settings.session_id)
        self._started_at: float | None = None  # wall clock of the file's first sample
        self._file = None

    def recorder(self) -> AudioBufferProcessor:
        """For one connection's pipeline, right after the speaker output."""
        recorder = _Recorder(
            on_first_sound=self._begin,
            sample_rate=SAMPLE_RATE,
            num_channels=1,
            buffer_size=SAMPLE_RATE * 2 * CHUNK_SECONDS,
            auto_start_recording=True,
        )

        @recorder.event_handler("on_audio_data")
        async def on_audio(_recorder, audio: bytes, _rate: int, _channels: int):
            self._write(audio)

        return recorder

    def line(self, line: dict[str, Any]) -> None:
        """A transcript line, as the web gets it."""
        self._write_info()
        with open(self.directory / TRANSCRIPT, "a") as transcript:
            transcript.write(json.dumps(line) + "\n")

    def _write_info(self) -> None:
        if (self.directory / INFO).exists():
            return
        self.directory.mkdir(parents=True, exist_ok=True)
        info = {
            "sessionId": self.settings.session_id,
            "orgId": self.settings.org_id,
            "webhookUrl": self.settings.webhook_url,
            "participantIdentity": self.settings.participant_identity,
            "sampleRate": SAMPLE_RATE,
        }
        (self.directory / INFO).write_text(json.dumps(info))

    def _begin(self) -> None:
        now = time.time()
        if self._started_at is None:
            self._write_info()
            self._started_at = now
            (self.directory / "started").write_text(str(round(now * 1000)))
            self._file = open(self.directory / PCM, "ab")  # kept open for the whole call
            return
        # Back after a reload or a lost network: silence for the time away.
        assert self._file is not None
        written = self._file.tell() / 2 / SAMPLE_RATE
        gap = min(now - self._started_at - written, MAX_GAP_SECONDS)
        if gap > 0.05:
            self._file.write(b"\x00" * (int(gap * SAMPLE_RATE) * 2))

    def _write(self, audio: bytes) -> None:
        if self._file is None or not audio:
            return
        self._file.write(audio)
        self._file.flush()
        os.fsync(self._file.fileno())

    def close(self) -> None:
        if self._file is not None:
            self._file.close()
            self._file = None


class _Recorder(AudioBufferProcessor):
    """Pipecat's recorder, telling us when its first sound arrives: the file's 0:00.

    Not when the connection starts: until the greeting the learner's microphone is held back, so nothing is recorded."""

    def __init__(self, *, on_first_sound, **kwargs) -> None:
        super().__init__(**kwargs)
        self._on_first_sound = on_first_sound
        self._heard = False

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        if not self._heard and isinstance(frame, (InputAudioRawFrame, OutputAudioRawFrame)):
            self._heard = True
            self._on_first_sound()
        await super().process_frame(frame, direction)


def _safe(name: str) -> str:
    return "".join(c if c.isalnum() or c in "-_" else "_" for c in name)[:200]


# ---- in the server, once the call's process is over ----


def mark_reported(session_id: str) -> None:
    """The server delivered the call's report: a later recovery must not send it again."""
    directory = directory_of(session_id)
    if directory.exists():
        (directory / REPORTED).touch()


async def _report_if_lost(directory: Path, info: dict[str, Any]) -> None:
    if (directory / REPORTED).exists() or not (directory / TRANSCRIPT).exists():
        return
    lines = [json.loads(line) for line in (directory / TRANSCRIPT).read_text().splitlines() if line.strip()]
    session_id = info["sessionId"]
    logger.warning("Call {}: its server stopped before the report; sending it now, {} lines", session_id, len(lines))
    body = {
        "session_id": session_id,
        "room_name": session_id,
        "status": "ABANDONED",
        "participant_identity": info.get("participantIdentity") or None,
        "transcript": lines,
    }
    if await post_to_web(session_id, report_url(info.get("webhookUrl", "")), body):
        (directory / REPORTED).touch()


async def upload(directory: Path, *, recovering: bool = False) -> bool:
    """Compress, upload, check, tell the web, delete. False (and the folder kept) if any step failed."""
    info_path, pcm, started = directory / INFO, directory / PCM, directory / "started"
    if not info_path.exists():
        shutil.rmtree(directory, ignore_errors=True)
        return True
    info: dict[str, Any] = json.loads(info_path.read_text())
    if recovering:
        await _report_if_lost(directory, info)
    if not pcm.exists() or pcm.stat().st_size == 0 or not started.exists():
        shutil.rmtree(directory, ignore_errors=True)  # nothing was recorded
        return True
    info["startedAtMs"] = int(started.read_text())
    session_id = info["sessionId"]
    key = s3_key(info["orgId"], session_id, info["startedAtMs"])
    for wait in (*WAITS, None):
        try:
            seconds = await asyncio.to_thread(compress, pcm, directory / COMPRESSED, info["sampleRate"])
            await asyncio.to_thread(_put, directory / COMPRESSED, key)
            break
        except Exception as error:
            if wait is None:
                logger.error("Call {}: recording not uploaded, kept in {}: {}", session_id, directory, error)
                return False
            logger.warning("Call {}: recording upload failed ({}); again in {}s", session_id, error, wait)
            await asyncio.sleep(wait)
    logger.info("Call {}: recording uploaded, {:.0f}s, {}", session_id, seconds, key)
    told = await post_to_web(
        session_id,
        report_url(info.get("webhookUrl", "")),
        # No status and no transcript: this only adds the recording to the session.
        {"session_id": session_id, "audio_s3_key": key, "report": {"recordingStartedAt": info["startedAtMs"]}},
    )
    if not told:
        return False  # kept: the next start of the server uploads it again (same key) and tells the web
    shutil.rmtree(directory, ignore_errors=True)
    return True


def compress(pcm: Path, target: Path, rate: int) -> float:
    """16-bit mono PCM to AAC in an .m4a. Returns its length in seconds, read back from the file."""
    import av
    import numpy as np

    samples = 0
    with av.open(str(target), "w", format="mp4") as output:
        stream = output.add_stream("aac", rate=rate, layout="mono")
        stream.bit_rate = BITRATE
        with open(pcm, "rb") as source:
            while chunk := source.read(rate * 2 * 10):
                chunk = chunk[: len(chunk) - len(chunk) % 2]
                frame = av.AudioFrame.from_ndarray(np.frombuffer(chunk, np.int16)[None], format="s16", layout="mono")
                frame.sample_rate, frame.pts = rate, samples
                samples += frame.samples
                for packet in stream.encode(frame):
                    output.mux(packet)
        for packet in stream.encode(None):
            output.mux(packet)
    with av.open(str(target)) as check:
        length = float(check.duration or 0) / av.time_base
    if abs(length - samples / rate) > 1.0:
        raise ValueError(f"the compressed file is {length:.1f}s, the recording {samples / rate:.1f}s")
    return length


def _put(path: Path, key: str) -> None:
    import boto3

    s3 = boto3.client("s3", region_name=os.getenv("AWS_REGION") or None, endpoint_url=os.getenv("S3_ENDPOINT_URL") or None)
    s3.upload_file(str(path), bucket(), key, ExtraArgs={"ContentType": "audio/mp4"})
    stored = s3.head_object(Bucket=bucket(), Key=key)
    if stored["ContentLength"] != path.stat().st_size:
        raise ValueError(f"S3 has {stored['ContentLength']} bytes, the file {path.stat().st_size}")


async def upload_left_behind(running: set[str]) -> None:
    """At the server's start: recordings of calls that were cut off by a crash or a stop."""
    if not folder().exists():
        return
    for directory in sorted(folder().iterdir()):
        if directory.is_dir() and directory.name not in running:
            logger.info("Uploading a recording left behind: {}", directory.name)
            await upload(directory, recovering=True)


def directory_of(session_id: str) -> Path:
    return folder() / _safe(session_id)
