"""Many calls in a row, each checked for everything a call leaves behind (the phase 4 gate).

    moto_server -p 5055 &                       (a stand-in S3: uvx --from "moto[server]" moto_server -p 5055)
    LAB_BRAIN=standin LAB_S3_URL=http://127.0.0.1:5055 uv run python lab/lab.py
    uv run python lab/soak.py --calls 20

Calls take turns: normal (ended from the page), closed tab (never comes back), dropped network (back after a few
seconds) and killed process. Each must leave a report with the right status and a transcript with times, an audio file
in S3 within 1 s of the call's length (a killed call may lose its last 5 s), and usage.
"""

from __future__ import annotations

import argparse
import asyncio
import io
import os
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import boto3
import httpx
from av import open as open_media

sys.path.insert(0, str(Path(__file__).parent))
from caller import LINES, Caller, opening, spoken

SCENARIOS = ["normal", "closed tab", "normal", "dropped network", "killed process"]
REJOIN_SECONDS = 30  # calls.call.REJOIN_SECONDS: a closed tab ends the call this long after leaving
SAVED_EVERY = 5  # calls.recording.CHUNK_SECONDS: what a killed process may lose


@dataclass
class Outcome:
    scenario: str
    call_id: str = ""
    expected_status: str = ""
    ended_at: float = 0.0  # wall clock: when the call's sound stopped (its end, the tab closed, the process killed)
    expected_seconds: float = 0.0  # from the recording's own 0:00 (its first sound) to ended_at
    lines_said: int = 0
    problems: list[str] = field(default_factory=list)
    summary: str = ""


async def say_and_wait(caller: Caller, audio) -> None:
    await caller.agent_finishes()
    await asyncio.sleep(0.8)
    stopped = await caller.say(audio)
    await caller.agent_starts(stopped)
    await caller.agent_finishes()


async def run(base: str, scenario: str, audio: list) -> Outcome:
    outcome = Outcome(scenario)
    caller = Caller(base)
    await caller.connect()
    outcome.call_id = caller.call["id"]
    await opening(caller)
    await say_and_wait(caller, audio[0])
    outcome.lines_said = 1
    if scenario == "normal":
        await say_and_wait(caller, audio[1])
        outcome.lines_said = 2
        caller.tell("end-call")
        await asyncio.wait_for(caller.ended.wait(), 30)
        outcome.expected_status, outcome.ended_at = "COMPLETED", time.time()
        await caller.close()
    elif scenario == "closed tab":
        await caller.close()
        outcome.expected_status, outcome.ended_at = "ABANDONED", time.time()
        await asyncio.sleep(REJOIN_SECONDS + 3)
    elif scenario == "dropped network":
        await caller.close()  # no goodbye: the connection is just gone
        await asyncio.sleep(6)
        again = Caller(base)
        await again.connect(call=caller.call)
        again.tell("begin-opening")
        await asyncio.sleep(1)
        await say_and_wait(again, audio[1])
        outcome.lines_said = 2
        again.tell("end-call")
        await asyncio.wait_for(again.ended.wait(), 30)
        # The time away is kept as silence: the file covers the whole call.
        outcome.expected_status, outcome.ended_at = "COMPLETED", time.time()
        await again.close()
    elif scenario == "killed process":
        await asyncio.sleep(2)
        async with httpx.AsyncClient(base_url=base) as http:
            (await http.post(f"/lab/kill/{outcome.call_id}")).raise_for_status()
        outcome.expected_status, outcome.ended_at = "FAILED", time.time()
        await caller.close()
    return outcome


def audio_seconds(s3, bucket: str, key: str) -> float:
    data = s3.get_object(Bucket=bucket, Key=key)["Body"].read()
    with open_media(io.BytesIO(data)) as media:
        stream = media.streams.audio[0]
        return float(stream.duration * stream.time_base) if stream.duration else float(media.duration / 1_000_000)


async def check(base: str, outcome: Outcome, s3, bucket: str) -> None:
    async with httpx.AsyncClient(base_url=base) as http:
        result: dict = {}
        for _ in range(90):  # the upload comes after the report
            result = (await http.get(f"/lab/results/{outcome.call_id}")).json()
            if result.get("report") and result.get("recording") and not result.get("running"):
                break
            await asyncio.sleep(1)
    report, recording, usage = result.get("report"), result.get("recording"), result.get("usage") or []
    problems = outcome.problems
    if not report:
        problems.append("no report")
    else:
        if report["status"] != outcome.expected_status:
            problems.append(f"status {report['status']}, expected {outcome.expected_status}")
        lines = report["transcript"]
        learner = [line for line in lines if line["role"] == "user"]
        if len(learner) < outcome.lines_said:
            problems.append(f"{len(learner)} learner lines, said {outcome.lines_said}")
        if not any(line["role"] == "trainer" for line in lines):
            problems.append("no agent lines")
        if any(not line.get("spokenAt") for line in lines):
            problems.append("a line without spokenAt")
    seconds = None
    if not recording:
        problems.append("no recording")
    else:
        seconds = audio_seconds(s3, bucket, recording["audio_s3_key"])
        outcome.expected_seconds = outcome.ended_at - recording["report"]["recordingStartedAt"] / 1000
        short = outcome.expected_seconds - seconds
        allowed_short = SAVED_EVERY + 1 if outcome.scenario == "killed process" else 1.0
        if short > allowed_short or short < -1.0:
            problems.append(f"audio {seconds:.1f}s for a {outcome.expected_seconds:.1f}s call")
    metrics = {item["metric"] for item in usage}
    if not {"stt_seconds", "tts_seconds"} <= metrics:
        problems.append(f"usage has {sorted(metrics) or 'nothing'}")
    outcome.summary = (
        f"{report['status'] if report else '-'}, {len(report['transcript']) if report else 0} lines, "
        f"audio {seconds:.1f}s / call {outcome.expected_seconds:.1f}s" if seconds is not None else "no audio"
    )


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:7860")
    parser.add_argument("--calls", type=int, default=20)
    parser.add_argument("--s3", default=os.getenv("LAB_S3_URL", "http://127.0.0.1:5055"))
    options = parser.parse_args()
    s3 = boto3.client("s3", endpoint_url=options.s3, aws_access_key_id="lab", aws_secret_access_key="lab", region_name="us-east-1")
    audio = [spoken(line) for line in LINES[:2]]
    outcomes = []
    for number in range(options.calls):
        scenario = SCENARIOS[number % len(SCENARIOS)]
        started = time.perf_counter()
        try:
            outcome = await run(options.base, scenario, audio)
            await check(options.base, outcome, s3, "lab-recordings")
        except Exception as error:  # a call that could not even run is a failed call
            outcome = Outcome(scenario, problems=[f"{type(error).__name__}: {error}"])
        outcomes.append(outcome)
        mark = "ok  " if not outcome.problems else "FAIL"
        print(f"{mark} {number + 1:2d} {scenario:16s} {outcome.summary}  {'; '.join(outcome.problems)}  ({time.perf_counter() - started:.0f}s)", flush=True)
    failed = [outcome for outcome in outcomes if outcome.problems]
    print(f"RESULT {len(outcomes) - len(failed)} of {len(outcomes)} calls left everything behind")


if __name__ == "__main__":
    asyncio.run(main())
