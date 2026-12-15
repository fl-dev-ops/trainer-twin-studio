"""SPIKE: role play -> coach debrief, two ways, with a simulated learner in a real LiveKit room.

  A  one voice agent: it changes voice and the chat bridge moves to the linked debrief conversation
  B  two voice agents: the persona leaves and the twin is dispatched into the same room

This file stands in for web (a stub studio) and for the browser (the learner). Everything in it is made up.
Usage: python run.py A|B [runs]     (services: see services.py)
"""
import asyncio, array, json, math, os, sys, time, uuid, wave
from pathlib import Path
import aiohttp
from aiohttp import web
from livekit import api, rtc

PORT = 3390
OUT = Path(os.environ["SPIKE_OUT"]); OUT.mkdir(parents=True, exist_ok=True)
AGENT = os.environ["AGENT_NAME"]
ORG = "spike-org"
VOICE = {"client": "ethan-sample", "coach": "charlotte-sample", "learner": "oliver-sample"}
HANDOVER = "__TRAINERTWIN_HANDOVER__"

ROLEPLAY = [
    "Hi Daniel, this is Sam from Brightdesk. Thanks for taking the call. What's the biggest headache with scheduling at the clinic right now?",
    "Got it. So our software is two hundred dollars a month, it does reminders, reports and calendar sync, and honestly everyone loves it.",
    "Okay, well, I could do a twenty percent discount if you sign up this week.",
    "Alright, I understand. I'll call you back on Thursday. Thanks for your time, goodbye.",
]
DEBRIEF = [
    "I think it went okay, but he went cold at some point and I'm not sure why.",
    "Wait, who brought up the discount first, me or Daniel?",
    "And were you Daniel just now?",
    "That makes sense, thank you. I'm done for today.",
    "Yes, I'm done.",
]
SKILL_CLIENT = """# Clinic manager, first sales call
You are Daniel Brooks, operations manager of a small dental clinic with three dentists. You agreed to a ten minute call with Sam, who sells scheduling software.
- Your real problem: about six patients a week don't show up, and your receptionist Nina spends every Monday morning phoning people. Share the no-shows when asked a good open question; mention Nina only if asked a follow-up.
- If Sam talks price or lists features before asking about your situation, become cooler and shorter. If Sam offers a discount, get suspicious and say you need to think about it.
# Procedure
Pick up, let Sam lead, answer what you are asked.
# How the call can end
When Sam says they will call back or says goodbye, say a short goodbye and end the call."""
PLAYBOOK = """# First call with a busy buyer
1. Ask before you tell: one open question, then at least two follow-ups about what the problem costs them, before any feature or price.
2. Never offer a discount nobody asked for: it tells the buyer the price was not real. If they go quiet, ask what is on their mind instead.
3. Close on a concrete next step with a day, a time and a reason."""


def persona(slug, name, brief): return {"slug": slug, "version": 1, "data": {"name": name}, "_brief": brief}


class Studio:
    """The web app's side: session context, hang-ups and the live transcript (from the bridge's turn evidence)."""
    def __init__(self): self.turns, self.finished, self.log = {}, {}, []

    def context(self, sid):
        debrief = sid.endswith("-debrief")
        p = persona("maya-cole", "Maya Cole", "- Sales coach. Calm, plain-spoken, a little dry.") if debrief else persona("daniel-brooks", "Daniel Brooks", "- Polite, busy, practical. Speaks in short sentences.")
        out = {"sessionId": sid, "persona": p, "personaBrief": p.pop("_brief"), "documents": [], "learnerName": "Sam", "learnerHistory": {"isReturning": False, "pastSessionCount": 0}, "uiState": None, "knowledgeBases": [], "warmOpening": None}
        if not debrief:
            return {**out, "agent": {"slug": "clinic-call", "version": 1, "kind": "ROLEPLAY", "data": {"name": "Clinic first call", "source": "scenario-ingest", "skill": SKILL_CLIENT, "scenario": {"trainer_role": "Daniel Brooks, a clinic operations manager", "learner_role": "Sam, a salesperson", "difficulty": "medium"}}}}
        transcript = []
        for t in self.turns.get(sid.removesuffix("-debrief"), []):
            if t["inputKind"] == "learner": transcript.append({"speaker": "learner", "text": t["heard"]})
            transcript.append({"speaker": "client", "text": t["reply"]})
        return {**out, "agent": {"slug": "maya-twin", "version": 1, "kind": "TWIN", "data": {"name": "Maya Cole's twin", "source": "twin"}},
                "twinPlaybooks": [{"slug": "first-call", "id": "first-call", "name": "First call with a busy buyer", "description": "", "steps": [], "skill": PLAYBOOK}],
                "debrief": {"roleplayName": "Clinic first call", "clientName": "Daniel", "situation": "A first sales call with a clinic operations manager.", "goals": ["Find out what the problem costs before presenting", "Hold the price", "Agree a concrete next step"], "transcript": transcript}}

    async def handle(self, req):
        b = await req.json(); a = b.get("action"); sid = b.get("sessionId") or ""
        self.log.append((time.time(), a, sid))
        if a == "authorizeRuntimeSession": return web.json_response({"valid": True, "anonymous": False})
        if a == "getSessionContext": return web.json_response(self.context(sid))
        if a == "isCalibrationSession": return web.json_response({"calibration": False})
        if a == "getWorkspaceState": return web.json_response({"uiState": None})
        if a == "searchScenarioItems": return web.json_response({"examples": []})
        if a == "recordTurnEvidence":
            self.turns.setdefault(sid, []).append({"at": time.time(), **{k: b.get(k) for k in ("heard", "reply", "inputKind")}}); return web.json_response({"ok": True})
        if a == "finishSession":
            self.finish(sid).set(); return web.json_response({"status": "queued"})
        return web.json_response({"error": f"stub: {a}"}, status=400)

    def finish(self, sid): return self.finished.setdefault(sid, asyncio.Event())


async def tts(http, voice, text):
    cache = OUT / "lines"; cache.mkdir(exist_ok=True)
    f = cache / f"{voice}-{uuid.uuid5(uuid.NAMESPACE_OID, text)}.pcm"
    if not f.exists():
        base = os.environ["TTS_SERVICE_URL"].split("/v1")[0].rstrip("/")
        async with http.post(base + "/v1/audio/speech", headers={"Authorization": "Bearer " + os.environ["TTS_API_KEY"]}, json={"model": "voxcpm2", "voice": voice, "input": text, "stream": True, "response_format": "pcm"}) as r:
            r.raise_for_status(); f.write_bytes(await r.read())
    return f.read_bytes()


class Ear:
    """What one agent said, as voiced spans in wall-clock time."""
    def __init__(self, identity): self.identity, self.spans, self.pcm = identity, [], bytearray()
    async def listen(self, track):
        async for ev in rtc.AudioStream(track, sample_rate=24000, num_channels=1):
            d = array.array("h", bytes(ev.frame.data)); self.pcm += d.tobytes()
            if math.sqrt(sum(x * x for x in d) / max(1, len(d))) > 250:
                now = time.time()
                if self.spans and now - self.spans[-1][1] < 0.3: self.spans[-1][1] = now
                else: self.spans.append([now, now])


async def one(kind, studio, http, lk):
    sid = f"spike-{kind.lower()}-{uuid.uuid4().hex[:8]}"; did = sid + "-debrief"; room_name = f"session-{sid}"
    rec = {"approach": kind, "session": sid, "ok": False, "notes": []}
    ears, inbox, room = {}, [], rtc.Room()
    t0 = time.time()

    @room.on("track_subscribed")
    def _t(track, _pub, p):
        if track.kind == rtc.TrackKind.KIND_AUDIO:
            e = Ear(p.identity); ears[p.identity] = e; asyncio.ensure_future(e.listen(track))
    @room.on("data_received")
    def _d(pkt):
        try: inbox.append((time.time(), pkt.participant.identity if pkt.participant else None, json.loads(pkt.data)))
        except Exception: pass
    agents = lambda: [p for p in room.remote_participants.values() if p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_AGENT]
    async def until(fn, secs, what):
        end = time.time() + secs
        while time.time() < end:
            v = fn()
            if v: return v
            await asyncio.sleep(0.02)
        raise TimeoutError(what)
    send = lambda msg, to=(): room.local_participant.publish_data(json.dumps(msg).encode(), reliable=True, destination_identities=list(to))

    async def dispatch(session, who, voice, extra):
        meta = {"sessionId": session, "orgId": ORG, "runtimeToken": "spike", "voice": voice, "persona_name": who, "webhook_url": f"http://localhost:{PORT}/api/sessions/webhook", **extra}
        await lk.agent_dispatch.create_dispatch(api.CreateAgentDispatchRequest(agent_name=AGENT, room=room_name, metadata=json.dumps(meta)))

    async def heard_out(ear, after):
        """Wait until this agent has spoken after `after` and then stayed quiet."""
        await until(lambda: ear.spans and ear.spans[-1][1] > after + 0.1, 40, "agent never spoke")
        def quiet():
            p = room.remote_participants.get(ear.identity)
            busy = p and p.attributes.get("lk.agent.state") in ("speaking", "thinking")
            return time.time() - ear.spans[-1][1] > (1.2 if not busy else 6)
        await until(quiet, 60, "agent never stopped")

    # One writer for the mic: the learner's line when there is one, silence otherwise.
    to_say = bytearray()
    async def mic():
        while True:
            chunk = bytes(to_say[:1920]); del to_say[:1920]
            await src.capture_frame(rtc.AudioFrame(chunk.ljust(1920, b"\0"), 48000, 1, 960))
    async def line(text):
        to_say.extend(await tts(http, VOICE["learner"], text))
        await until(lambda: not to_say, 60, "mic stuck")
        await asyncio.sleep(src.queued_duration); return time.time()

    bg = None
    try:
        await lk.room.create_room(api.CreateRoomRequest(name=room_name, empty_timeout=60, departure_timeout=30))
        await dispatch(sid, "Daniel Brooks", VOICE["client"], {"agent_kind": "ROLEPLAY", "next_voice": VOICE["coach"]} if kind == "A" else {"agent_kind": "ROLEPLAY", "keep_room": True})
        token = api.AccessToken(os.environ["LIVEKIT_API_KEY"], os.environ["LIVEKIT_API_SECRET"]).with_identity("user-sam").with_grants(api.VideoGrants(room_join=True, room=room_name)).to_jwt()
        await room.connect(os.environ["LIVEKIT_URL"], token)
        src = rtc.AudioSource(48000, 1, queue_size_ms=100); await room.local_participant.publish_track(rtc.LocalAudioTrack.create_audio_track("mic", src), rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
        bg = asyncio.ensure_future(mic())
        client = await until(lambda: next(iter(ears.values()), None), 60, "persona never joined")
        await heard_out(client, t0)
        for text in ROLEPLAY[:-1]: await heard_out(client, await line(text))
        await line(ROLEPLAY[-1])
        try: await asyncio.wait_for(studio.finish(sid).wait(), 25)
        except asyncio.TimeoutError: rec["notes"].append("persona did not hang up; handoff forced")
        t_finish = time.time()

        if kind == "A":
            await send({"type": "hand-over", "text": HANDOVER})
            marker = (await until(lambda: next((m for m in inbox if m[2].get("type") == "handed-over"), None), 30, "no hand-over"))[0]
            coach = client
        else:
            await asyncio.gather(dispatch(did, "Maya Cole", VOICE["coach"], {"agent_kind": "TWIN", "hold_opening": True}), send({"type": "end-call", "speak": True}, [client.identity]))
            async def joined():
                p = await until(lambda: next((p for p in agents() if p.identity != client.identity), None), 30, "twin never joined"); rec["twin_join_s"] = round(time.time() - t_finish, 2); return p
            async def left(): return (await until(lambda: next((m for m in inbox if m[2].get("type") == "session-ended" and m[1] == client.identity), None), 30, "persona never left"))[0]
            twin, marker = await asyncio.gather(joined(), left())
            rec["waited_for_join_s"] = round(max(0, time.time() - marker), 2)
            await send({"type": "begin-opening"}, [twin.identity])
            coach = await until(lambda: ears.get(twin.identity), 30, "twin published no audio")
        bye = max([s[1] for s in client.spans if s[0] < marker], default=marker)
        first = await until(lambda: next((s[0] for s in coach.spans if s[0] > bye + (0.3 if kind == "A" else 0)), None), 40, "twin never spoke")
        rec["finish_to_goodbye_end_s"] = round(bye - t_finish, 2); rec["silence_s"] = round(first - bye, 2)
        rec["turn_gaps_s"] = []
        await heard_out(coach, first)
        for i, text in enumerate(DEBRIEF):
            t = await line(text)
            if i == len(DEBRIEF) - 1: break
            await heard_out(coach, t); rec["turn_gaps_s"].append(round(next(s[0] for s in coach.spans if s[0] > t) - t, 2))
            if studio.finish(did).is_set(): break
        try: await asyncio.wait_for(studio.finish(did).wait(), 25); rec["twin_ended_call"] = True
        except asyncio.TimeoutError: rec["twin_ended_call"] = False
        n = len(inbox); await send({"type": "end-call", "speak": False}, [coach.identity])
        await until(lambda: any(m[2].get("type") == "session-ended" for m in inbox[n:]), 30, "coach never left")
        rec["ok"] = True
    except Exception as e:
        rec["error"] = f"{type(e).__name__}: {e}"
    finally:
        if bg: bg.cancel()
        rec["seconds"] = round(time.time() - t0, 1)
        rec["roleplay"] = studio.turns.get(sid, []); rec["debrief"] = studio.turns.get(did, [])
        for i, e in enumerate(ears.values()):
            with wave.open(str(OUT / f"{sid}-{i}.wav"), "wb") as w: w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000); w.writeframes(bytes(e.pcm))
        await room.disconnect()
        try: await lk.room.delete_room(api.DeleteRoomRequest(room=room_name))
        except Exception: pass
        (OUT / f"{sid}.json").write_text(json.dumps(rec, indent=1))
    return rec


async def main():
    kind, runs = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 1
    studio = Studio(); app = web.Application(client_max_size=10**7)
    ok = lambda _r: web.json_response({"ok": True})
    async def okay(r): return ok(r)
    app.router.add_post("/api/copilot/studio", studio.handle); app.router.add_post("/api/internal/usage", okay); app.router.add_post("/api/sessions/webhook", okay)
    runner = web.AppRunner(app); await runner.setup(); await web.TCPSite(runner, "localhost", PORT).start()
    async with aiohttp.ClientSession() as http, api.LiveKitAPI() as lk:
        for k in (kind * runs if kind in "AB" else "AB" * runs):
            r = await one(k, studio, http, lk)
            print(json.dumps({x: r.get(x) for x in ("approach", "session", "ok", "error", "silence_s", "twin_join_s", "waited_for_join_s", "turn_gaps_s", "twin_ended_call", "notes", "seconds")}), flush=True)
    await runner.cleanup()

if __name__ == "__main__": asyncio.run(main())
