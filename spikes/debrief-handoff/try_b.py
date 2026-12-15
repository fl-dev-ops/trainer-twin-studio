"""SPIKE: try approach B yourself. Serves a page on localhost where you are the learner, with your own mic.
The page does the handoff, as the real browser would; this file only dispatches agents and stubs the web app."""
import json, os, time, uuid
from pathlib import Path
from aiohttp import web
from livekit import api
from run import AGENT, ORG, OUT, PORT, VOICE, Studio

ROOT = Path(__file__).resolve().parents[2]
studio, calls = Studio(), {}


async def dispatch(lk, room, session, who, voice, extra):
    meta = {"sessionId": session, "orgId": ORG, "runtimeToken": "spike", "voice": voice, "persona_name": who, "webhook_url": f"http://localhost:{PORT}/api/sessions/webhook", **extra}
    await lk.agent_dispatch.create_dispatch(api.CreateAgentDispatchRequest(agent_name=AGENT, room=room, metadata=json.dumps(meta)))


async def start(req):
    sid = f"spike-try-{uuid.uuid4().hex[:8]}"; room = f"session-{sid}"; lk = req.app["lk"]
    await lk.room.create_room(api.CreateRoomRequest(name=room, empty_timeout=60, departure_timeout=30))
    await dispatch(lk, room, sid, "Daniel Brooks", VOICE["client"], {"agent_kind": "ROLEPLAY", "keep_room": True})
    token = api.AccessToken(os.environ["LIVEKIT_API_KEY"], os.environ["LIVEKIT_API_SECRET"]).with_identity("user-sam").with_grants(api.VideoGrants(room_join=True, room=room)).to_jwt()
    calls[sid] = room
    return web.json_response({"sid": sid, "url": os.environ["LIVEKIT_URL"], "token": token})


async def twin(req):
    sid = req.match_info["sid"]
    await dispatch(req.app["lk"], calls[sid], sid + "-debrief", "Maya Cole", VOICE["coach"], {"agent_kind": "TWIN", "hold_opening": True})
    return web.json_response({"ok": True})


async def state(req):
    sid = req.match_info["sid"]; did = sid + "-debrief"
    return web.json_response({"roleplayDone": studio.finish(sid).is_set(), "debriefDone": studio.finish(did).is_set(), "roleplay": studio.turns.get(sid, []), "debrief": studio.turns.get(did, [])})


async def close(req):
    """Remove the room, so nothing keeps running after the page is done with it."""
    room = calls.pop(req.match_info["sid"], None)
    if room:
        try: await req.app["lk"].room.delete_room(api.DeleteRoomRequest(room=room))
        except Exception: pass  # the coach's own exit usually deleted it already
    return web.json_response({"ok": True})


async def log(req):
    with (OUT / "try.log").open("a") as f: f.write(json.dumps({"at": time.time(), **await req.json()}) + "\n")
    return web.json_response({"ok": True})


async def livekit(app):
    async with api.LiveKitAPI() as lk: app["lk"] = lk; yield


async def okay(_req): return web.json_response({"ok": True})
async def page(_req): return web.FileResponse(Path(__file__).with_name("try_b.html"), headers={"Cache-Control": "no-store"})
async def library(_req): return web.FileResponse(ROOT / "web/node_modules/livekit-client/dist/livekit-client.umd.js")

app = web.Application(client_max_size=10**7); app.cleanup_ctx.append(livekit)
app.router.add_get("/", page); app.router.add_get("/livekit.js", library)
app.router.add_post("/try/start", start); app.router.add_post("/try/log", log)
app.router.add_post("/try/{sid}/twin", twin); app.router.add_get("/try/{sid}", state); app.router.add_post("/try/{sid}/close", close)
app.router.add_post("/api/copilot/studio", studio.handle); app.router.add_post("/api/internal/usage", okay); app.router.add_post("/api/sessions/webhook", okay)
web.run_app(app, host="localhost", port=PORT)
