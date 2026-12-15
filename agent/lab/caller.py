"""A simulated learner: speaks to a running lab over WebRTC and times the replies from the audio itself.

    uv run python lab/caller.py                 a full call (macOS: lines are spoken by `say`)
    uv run python lab/caller.py --scenario mhm   says "mm-hm" over the agent, which must keep talking
    uv run python lab/caller.py --scenario cut   talks over the agent, which must stop
    uv run python lab/caller.py --scenario limit a 45-second call: the agent must say goodbye, then hang up
    uv run python lab/caller.py --scenario refresh   the page is reloaded mid-call: the conversation must go on
    uv run python lab/caller.py --scenario screen    shares a screen with a wrong approach to a coding question
    uv run python lab/caller.py --scenario answers   sends code in parts and a signed whiteboard result (needs LAB_SECRET)
    uv run python lab/caller.py --scenario silence   says nothing: a nudge after 60 s, a goodbye and the end at 120 s
"""

from __future__ import annotations

import argparse
import asyncio
import fractions
import hashlib
import hmac
import json
import os
import statistics
import subprocess
import tempfile
import time
import uuid
import wave
from pathlib import Path

import httpx
import numpy as np
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import AudioStreamTrack, MediaStreamError, VideoStreamTrack
from av import AudioFrame, AudioResampler, VideoFrame
from PIL import Image, ImageDraw, ImageFont

RATE = 48_000
STEP = RATE // 50
LOUD = 250  # 16-bit level above which the agent counts as speaking
LINES = [
    "Hi Riley, thanks for taking the call. I wanted to learn how your sales team is doing at the moment.",
    "How long does it usually take a new hire to close their first deal?",
    "What has that cost you over the last quarter?",
    "Would it help if I sent you a short example of how another logistics company fixed that?",
]

PAUSES = [
    ("I think the main problem is", "probably the price, to be honest."),
    ("What I wanted to ask you about was", "how you train new people today."),
    ("So we could start with a small group and", "then look at the results together."),
]


def spoken(text: str) -> np.ndarray:
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "line.wav"
        subprocess.run(["say", "-o", str(path), f"--data-format=LEI16@{RATE}", text], check=True)
        with wave.open(str(path)) as file:
            audio = np.frombuffer(file.readframes(file.getnframes()), np.int16)
    loud = np.flatnonzero(np.abs(audio) > 200)  # trim silence so "stopped speaking" is exact
    return audio[loud[0] : loud[-1] + 1]


class Microphone(AudioStreamTrack):
    def __init__(self) -> None:
        super().__init__()
        self.left = np.zeros(0, np.int16)
        self.stopped_at = 0.0
        self._count = 0
        self._began = 0.0

    async def recv(self) -> AudioFrame:
        self._began = self._began or time.perf_counter()  # from the first frame sent: no burst of backlog
        await asyncio.sleep(max(0, self._began + self._count * 0.02 - time.perf_counter()))
        samples = np.zeros(STEP, np.int16)
        if len(self.left):
            part, self.left = self.left[:STEP], self.left[STEP:]
            samples[: len(part)] = part
            if not len(self.left):
                self.stopped_at = time.perf_counter()
        frame = AudioFrame.from_ndarray(samples[None], format="s16", layout="mono")
        frame.sample_rate, frame.pts, frame.time_base = RATE, self._count * STEP, fractions.Fraction(1, RATE)
        self._count += 1
        return frame


SCREEN_QUESTION = "Return the k largest numbers from a stream of ten billion numbers, using O(k) memory."
SCREEN_CODE = """def k_largest(stream, k):
    # keep everything, then sort it
    everything = []
    for number in stream:
        everything.append(number)
    everything.sort(reverse=True)
    return everything[:k]
"""


class Screen(VideoStreamTrack):
    """A shared screen: a 1920x1080 editor, two frames a second."""

    def __init__(self) -> None:
        super().__init__()
        picture = Image.new("RGB", (1920, 1080), (30, 30, 30))
        draw = ImageDraw.Draw(picture)
        draw.text((60, 40), "Question: " + SCREEN_QUESTION, fill=(230, 230, 230), font=ImageFont.load_default(size=30))
        for number, line in enumerate(SCREEN_CODE.splitlines(), 1):
            draw.text((60, 120 + number * 48), f"{number:>2}  {line}", fill=(200, 220, 255), font=ImageFont.load_default(size=36))
        self.picture = picture
        self._count = 0

    async def recv(self) -> VideoFrame:
        await asyncio.sleep(0.5)
        frame = VideoFrame.from_image(self.picture)
        frame.pts, frame.time_base = self._count * 45_000, fractions.Fraction(1, 90_000)
        self._count += 1
        return frame


class Caller:
    def __init__(self, base: str) -> None:
        # Without its default public address lookup, which adds 5 s to every connection.
        self.base, self.mic, self.pc = base, Microphone(), RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.loud_at: list[float] = []
        self.messages: list[dict] = []
        self.ready, self.ended = asyncio.Event(), asyncio.Event()

    async def connect(self, minutes: float = 10, turns: str = "own", call: dict | None = None, screen: bool = False) -> None:
        """`call`: one that is already running, as after a page refresh."""
        self.pc.addTransceiver(self.mic, direction="sendrecv")
        if screen:  # as the browser: microphone, camera, then screen
            self.pc.addTransceiver("video", direction="inactive")
            self.pc.addTransceiver(Screen(), direction="sendonly")
        self.channel = self.pc.createDataChannel("chat", ordered=True)

        @self.pc.on("track")
        def on_track(track):
            self.listening = asyncio.ensure_future(self._listen(track))

        @self.channel.on("open")
        def on_open():
            self.pinging = asyncio.ensure_future(self._ping())
            self.send("client-ready", {"version": "2.0.0", "about": {"library": "lab-caller"}})

        @self.channel.on("message")
        def on_message(raw):
            message = json.loads(raw)
            if message.get("type") == "bot-ready":
                self.ready.set()
            elif message.get("type") == "server-message":
                data = message["data"]
                self.messages.append(data)
                if data["type"] == "transcript":
                    print(f"  {'caller' if data['role'] == 'user' else 'agent '}: {data['text']}{' (interrupted)' if data.get('interrupted') else ''}", flush=True)
                if data["type"] == "session-ended":
                    print(f"  hung up {time.perf_counter() - self.loud_at[-1]:.2f}s after the agent's last sound", flush=True)
                    self.ended.set()

        await self.pc.setLocalDescription(await self.pc.createOffer())
        async with httpx.AsyncClient(base_url=self.base, timeout=30) as http:
            self.call = call = call or (await http.post("/lab/start", json={"minutes": minutes, "turns": turns})).raise_for_status().json()
            answer = await http.post(
                f"/calls/{call['id']}/offer", headers={"Authorization": f"Bearer {call['token']}"},
                json={"sdp": self.pc.localDescription.sdp, "type": "offer"},
            )
        answer = answer.raise_for_status().json()
        await self.pc.setRemoteDescription(RTCSessionDescription(answer["sdp"], answer["type"]))
        await asyncio.wait_for(self.ready.wait(), 20)

    def send(self, kind: str, data: dict) -> None:
        self.channel.send(f"ping: {time.time()}")  # as page.html: a message after a stale ping is dropped
        self.channel.send(json.dumps({"label": "rtvi-ai", "id": str(uuid.uuid4()), "type": kind, "data": data}))

    def tell(self, kind: str, **data) -> None:
        self.send("client-message", {"t": kind, "d": data})

    async def _ping(self) -> None:
        while self.channel.readyState == "open":
            self.channel.send(f"ping: {time.time()}")
            await asyncio.sleep(1)

    async def _listen(self, track) -> None:
        resampler = AudioResampler(format="s16", layout="mono", rate=RATE)
        try:
            while True:
                for frame in resampler.resample(await track.recv()):
                    if np.abs(frame.to_ndarray()).max() > LOUD:
                        self.loud_at.append(time.perf_counter())
        except MediaStreamError:
            pass

    def speaking(self, gap: float = 0.3) -> bool:
        return bool(self.loud_at) and time.perf_counter() - self.loud_at[-1] < gap

    async def agent_starts(self, after: float, timeout: float = 45) -> float:
        async with asyncio.timeout(timeout):
            while True:
                heard = next((at for at in reversed(self.loud_at) if at > after), None)
                if heard is not None:
                    return next(at for at in self.loud_at if at > after)
                await asyncio.sleep(0.01)

    async def agent_finishes(self) -> None:
        while self.speaking(1.5):
            await asyncio.sleep(0.05)

    async def say(self, audio: np.ndarray) -> float:
        self.mic.left = audio.copy()
        while len(self.mic.left):
            await asyncio.sleep(0.005)
        return self.mic.stopped_at

    async def close(self) -> None:
        await self.pc.close()


async def opening(caller: Caller) -> None:
    released = time.perf_counter()
    caller.tell("begin-opening")
    print(f"  opening heard after {await caller.agent_starts(released) - released:.2f}s")


async def full(caller: Caller, lines: list[np.ndarray]) -> None:
    await opening(caller)
    waits = []
    for line in lines:
        await caller.agent_finishes()
        await asyncio.sleep(0.8)
        stopped = await caller.say(line)
        waits.append(await caller.agent_starts(stopped) - stopped)
        print(f"  reply after {waits[-1]:.2f}s", flush=True)
        if caller.ended.is_set():
            break
    await caller.agent_finishes()
    if not caller.ended.is_set():  # the brain may have hung up by itself
        caller.tell("chat-message", text="Let's stop there. Goodbye, Riley.")
    try:
        await asyncio.wait_for(caller.ended.wait(), 40)
        print("  the brain ended the call after its goodbye")
    except TimeoutError:
        caller.tell("end-call")
        await asyncio.wait_for(caller.ended.wait(), 25)
        print("  ended by the caller")
    for data in caller.messages:
        if data["type"] == "latency":
            print("  measured by the agent:", {key: value for key, value in data.items() if key.endswith("Ms") or key == "turnIndex"})
    print(f"RESULT median reply {statistics.median(waits):.2f}s of {len(waits)}")


async def pauses(caller: Caller, audio: list[np.ndarray]) -> None:
    """Stops to think in the middle of each sentence; the agent must wait."""
    await opening(caller)
    cut, sentences = 0, len(audio) // 2
    for index in range(0, len(audio), 2):
        await caller.agent_finishes()
        await asyncio.sleep(0.8)
        stopped = await caller.say(audio[index])
        await asyncio.sleep(1.2)
        early = any(at > stopped + 0.05 for at in caller.loud_at)
        stopped = await caller.say(audio[index + 1])
        cut += early
        print(f"  {'CUT IN during the pause' if early else 'waited'}; reply after {await caller.agent_starts(stopped) - stopped:.2f}s", flush=True)
    said = [data["text"] for data in caller.messages if data["type"] == "transcript" and data["role"] == "user"]
    print(f"RESULT spoke over a pause {cut} of {sentences} times; {len(said) - sentences} of {sentences} pauses were taken as the end")


async def short_answers(caller: Caller, audio: list[np.ndarray]) -> None:
    await opening(caller)
    for line in audio:
        await caller.agent_finishes()
        await asyncio.sleep(0.8)
        stopped = await caller.say(line)
        print(f"  reply after {await caller.agent_starts(stopped) - stopped:.2f}s", flush=True)


async def refresh(caller: Caller, audio: list[np.ndarray]) -> None:
    """Reloads the page mid-call, then answers a multiple-choice question."""
    await opening(caller)
    await caller.agent_finishes()
    print(f"  reply after {await caller.agent_starts(stopped := await caller.say(audio[0])) - stopped:.2f}s")
    await caller.agent_finishes()
    again, began = Caller(caller.base), time.perf_counter()
    await again.connect(call=caller.call)
    print(f"  rejoined in {time.perf_counter() - began:.2f}s; the old page was told: {[m['type'] for m in caller.messages if m['type'].startswith('session')]}")
    again.tell("begin-opening")  # a reloaded page sends it again
    await asyncio.sleep(4)
    print(f"  {'SPOKE AGAIN by itself' if again.loud_at else 'the agent waited to be spoken to'}")
    print(f"  reply after {await again.agent_starts(stopped := await again.say(audio[1])) - stopped:.2f}s", flush=True)
    await again.agent_finishes()
    again.tell("mcq-submission", submitted=True, questionId="q1", optionId="b", optionText="Six months")
    await again.agent_starts(time.perf_counter() + 0.5)
    await again.agent_finishes()
    again.tell("end-call")
    await asyncio.wait_for(again.ended.wait(), 30)
    await again.close()


async def shared_screen(caller: Caller) -> None:
    """The observer should notice the approach cannot work, say so, and point at the lines."""
    await opening(caller)
    await caller.agent_finishes()
    state = {"visible": True, "surface": "code", "question_id": "q-stream", "question": SCREEN_QUESTION, "question_type": "coding"}
    caller.tell("candidate_surface_state", **state, content_revision=1)
    await asyncio.sleep(3)
    caller.tell("candidate_surface_state", **state, content_revision=2)  # the learner typed
    began = time.perf_counter()
    try:
        heard = await caller.agent_starts(began, timeout=60)
        await caller.agent_finishes()
        highlights = [data for data in caller.messages if data["type"] == "screen_feedback_highlight"]
        print(f"RESULT the observer spoke {heard - began:.1f}s after the change; highlight: {highlights}")
    except TimeoutError:
        print("RESULT the observer said nothing in 60s")
    caller.tell("end-call")
    await asyncio.wait_for(caller.ended.wait(), 30)


async def answers(caller: Caller) -> None:
    """Code in three parts, out of order, then a whiteboard result signed as the web signs it, then the same again."""
    await opening(caller)
    await caller.agent_finishes()
    code = "def reverse(items):\n    return items[::-1]\n"
    parts = [code[:10], code[10:30], code[30:]]
    for index in (2, 0, 1):
        caller.tell("code-submission", submissionId="sub-1", questionId="q-code", language="python", index=index, total=3, chunk=parts[index])
    began = time.perf_counter()
    print(f"  code: the agent answered after {await caller.agent_starts(began) - began:.2f}s")
    await caller.agent_finishes()
    result = {
        "version": 1, "evaluationStatus": "completed", "roomName": caller.call["id"], "participantIdentity": "",
        "questionId": "q-board", "revision": 3, "evaluatedAt": round(time.time() * 1000),
        "summary": "A load balancer in front of two app servers sharing one database; no cache.",
    }
    payload = json.dumps(result)
    signature = hmac.new(os.environ["LAB_SECRET"].encode(), payload.encode(), hashlib.sha256).hexdigest()
    for attempt in ("first", "replayed"):
        caller.tell("whiteboard-evaluation", payload=payload, signature=signature)
        began = time.perf_counter()
        await asyncio.sleep(1.5)
        status = [data["status"] for data in caller.messages if data["type"] == "whiteboard_answer_status"]
        print(f"  whiteboard ({attempt}): {status[-1] if status else 'no reply'}")
        if attempt == "first":
            print(f"  whiteboard: the agent answered after {await caller.agent_starts(began) - began:.2f}s")
            await caller.agent_finishes()
    shown = [data["text"] for data in caller.messages if data["type"] == "transcript" and data["role"] == "user"]
    print(f"RESULT answers shown on the page as captions: {len(shown)} (should be 0)")
    caller.tell("end-call")
    await asyncio.wait_for(caller.ended.wait(), 30)


async def silence(caller: Caller) -> None:
    await opening(caller)
    await caller.agent_finishes()
    quiet_from = caller.loud_at[-1]
    nudge = await caller.agent_starts(quiet_from + 1, timeout=90)
    print(f"  nudged {nudge - quiet_from:.0f}s after the agent last spoke")
    await caller.agent_finishes()
    try:
        await asyncio.wait_for(caller.ended.wait(), 120)
        print(f"RESULT call ended {time.perf_counter() - quiet_from:.0f}s after the agent's opening ended")
    except TimeoutError:
        print("RESULT the call did not end")


async def over_the_agent(caller: Caller, audio: np.ndarray, must_stop: bool) -> None:
    await opening(caller)
    await caller.agent_finishes()
    caller.tell("chat-message", text="Tell me in detail about your team, your role and your last quarter. Take your time, in four sentences.")
    await caller.agent_starts(time.perf_counter() + 0.8)
    await asyncio.sleep(1.2)
    began = time.perf_counter()
    stopped = await caller.say(audio)
    if must_stop:
        async with asyncio.timeout(10):
            while caller.speaking(0.3):
                await asyncio.sleep(0.01)
        print(f"RESULT agent went quiet {caller.loud_at[-1] - began:.2f}s after the caller began")
    else:
        await asyncio.sleep(2.5)
        cut = any(data["type"] == "transcript" and data.get("interrupted") for data in caller.messages)
        print(f"RESULT agent {'was CUT OFF' if cut else 'kept talking'}; audio continued {caller.loud_at[-1] - stopped:.1f}s past the sound")
    caller.tell("end-call")
    await asyncio.wait_for(caller.ended.wait(), 30)


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:7860")
    parser.add_argument("--scenario", choices=["full", "mhm", "cut", "limit", "pause", "short", "refresh", "screen", "answers", "silence"], default="full")
    parser.add_argument("--turns", choices=["own", "flux"], default="own")
    options = parser.parse_args()
    words = {"full": LINES, "mhm": ["Mm-hmm."], "cut": ["Sorry, wait, can I ask you something about that?"], "limit": [], "refresh": LINES[:2], "pause": [part for pair in PAUSES for part in pair], "short": ["Yes.", "About six months.", "No."], "screen": [], "answers": [], "silence": []}[options.scenario]
    audio = [spoken(line) for line in words]  # before connecting: this blocks
    caller = Caller(options.base)
    await caller.connect(minutes=0.75 if options.scenario == "limit" else 10, turns=options.turns, screen=options.scenario == "screen")
    try:
        if options.scenario == "full":
            await full(caller, audio)
        elif options.scenario == "limit":
            began = time.perf_counter()
            await opening(caller)
            while caller.pc.connectionState == "connected" and time.perf_counter() - began < 70:
                await asyncio.sleep(0.1)
            print(f"RESULT call closed after {time.perf_counter() - began:.0f}s; agent last heard at {caller.loud_at[-1] - began:.0f}s")
        elif options.scenario == "refresh":
            await refresh(caller, audio)
        elif options.scenario == "screen":
            await shared_screen(caller)
        elif options.scenario == "answers":
            await answers(caller)
        elif options.scenario == "silence":
            await silence(caller)
        elif options.scenario in ("pause", "short"):
            await (pauses if options.scenario == "pause" else short_answers)(caller, audio)
        else:
            await over_the_agent(caller, audio[0], must_stop=options.scenario == "cut")
    finally:
        await caller.close()


if __name__ == "__main__":
    asyncio.run(main())
