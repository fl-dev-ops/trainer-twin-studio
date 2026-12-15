import json
import time

import av
import numpy as np

from calls import recording
from calls.settings import CallSettings

SETTINGS = CallSettings(sessionId="s1", orgId="org-1", runtimeToken="t", participant_identity="user-1")


def tone(seconds: float, rate: int = recording.SAMPLE_RATE) -> bytes:
    t = np.arange(int(seconds * rate)) / rate
    return (np.sin(2 * np.pi * 220 * t) * 8000).astype(np.int16).tobytes()


def test_the_key_is_under_the_org_as_the_web_requires(monkeypatch):
    monkeypatch.setenv("S3_BASE_PREFIX", "trainertwin-prod")
    key = recording.s3_key("org-1", "s1", 1_797_314_810_088)
    assert key.startswith("trainertwin-prod/org-1/recordings/s1_") and key.endswith("/audio.m4a")


def test_a_rejoined_call_is_one_file_with_silence_for_the_time_away(monkeypatch, tmp_path):
    monkeypatch.setenv("RECORDINGS_DIR", str(tmp_path))
    clock = [1000.0]
    monkeypatch.setattr(recording.time, "time", lambda: clock[0])
    call = recording.CallRecording(SETTINGS)
    call._begin()
    call._write(tone(2))
    clock[0] += 10  # the page was reloaded 8 s after the audio ended
    call._begin()
    call._write(tone(1))
    call.line({"role": "user", "text": "Hello"})
    call.close()
    pcm = (tmp_path / "s1" / recording.PCM).read_bytes()
    assert len(pcm) / 2 / recording.SAMPLE_RATE == 11  # 2 s, 8 s of silence, 1 s
    assert json.loads((tmp_path / "s1" / recording.INFO).read_text())["orgId"] == "org-1"
    assert (tmp_path / "s1" / "started").read_text() == "1000000"


def test_compressed_audio_keeps_its_length(tmp_path):
    (tmp_path / "audio.pcm").write_bytes(tone(30.5))
    seconds = recording.compress(tmp_path / "audio.pcm", tmp_path / "audio.m4a", recording.SAMPLE_RATE)
    assert abs(seconds - 30.5) < 0.2
    with av.open(str(tmp_path / "audio.m4a")) as check:
        assert check.streams.audio[0].codec_context.name == "aac"
    assert (tmp_path / "audio.m4a").stat().st_size < 30.5 * recording.BITRATE / 8 * 1.2


def _left_behind(tmp_path, *, reported: bool):
    call = recording.CallRecording(SETTINGS)
    call._begin()
    call._write(tone(1))
    call.line({"role": "trainer", "text": "Hi there."})
    call.close()
    if reported:
        recording.mark_reported("s1")
    return tmp_path / "s1"


async def test_a_call_cut_off_by_a_crash_is_reported_once_then_uploaded(monkeypatch, tmp_path):
    monkeypatch.setenv("RECORDINGS_DIR", str(tmp_path))
    monkeypatch.setenv("AWS_S3_BUCKET", "bucket")
    sent, put = [], []

    async def post(session_id, url, body):
        sent.append(body)
        return True

    monkeypatch.setattr(recording, "post_to_web", post)
    monkeypatch.setattr(recording, "_put", lambda path, key: put.append(key))
    _left_behind(tmp_path, reported=False)
    await recording.upload_left_behind(running=set())
    assert sent[0]["status"] == "ABANDONED" and sent[0]["transcript"] == [{"role": "trainer", "text": "Hi there."}]
    assert sent[1]["audio_s3_key"] == put[0] and "status" not in sent[1] and "transcript" not in sent[1]
    assert sent[1]["report"]["recordingStartedAt"] > 0
    assert not (tmp_path / "s1").exists()

    sent.clear()
    _left_behind(tmp_path, reported=True)  # the report went out before the crash: only the audio is left to send
    await recording.upload_left_behind(running=set())
    assert [("audio_s3_key" in body) for body in sent] == [True]


async def test_a_failed_upload_keeps_the_files_for_the_next_start(monkeypatch, tmp_path):
    monkeypatch.setenv("RECORDINGS_DIR", str(tmp_path))
    monkeypatch.setattr(recording, "WAITS", ())

    def fail(path, key):
        raise OSError("S3 is down")

    monkeypatch.setattr(recording, "_put", fail)
    directory = _left_behind(tmp_path, reported=True)
    assert await recording.upload(directory) is False
    assert (directory / recording.PCM).exists()


def test_a_running_call_is_left_alone(monkeypatch, tmp_path):
    monkeypatch.setenv("RECORDINGS_DIR", str(tmp_path))
    _left_behind(tmp_path, reported=True)
    started = time.monotonic()
    import asyncio

    asyncio.run(recording.upload_left_behind(running={"s1"}))
    assert (tmp_path / "s1").exists() and time.monotonic() - started < 1
