"""A test page for Pipecat calls: the real chat/ brain, Deepgram and VoxCPM2, with a made-up session.

    cd agent && PYTHONPATH=src uv run python -m calls.turn_model   (once)
    cd agent && uv run python lab/lab.py      then open http://localhost:7860

Nothing is saved: no database, recording or traces; reports and usage are only printed (and kept for /lab/results).
LAB_BRAIN=standin answers with scripted lines instead of chat/ (for long runs: lab/soak.py). Stands in for the studio, as chat/scripts/check-text-roleplay.ts
does. Needs agent/.env (DEEPGRAM_API_KEY, TTS_*) and chat/.env.local (model gateway keys). Model calls cost real money.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from dotenv import dotenv_values, load_dotenv
from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse

AGENT = Path(__file__).resolve().parents[1]
CHAT = AGENT.parent / "chat"
PORT = int(os.getenv("LAB_PORT", "7860"))
CHAT_PORT = int(os.getenv("LAB_CHAT_PORT", "2092"))
ORG = "pipecat-lab"

load_dotenv(AGENT / ".env", override=True)
SECRET = os.getenv("LAB_SECRET") or secrets.token_hex(24)  # only for this run
os.environ["WHITEBOARD_EVALUATION_SIGNING_SECRET"] = SECRET  # the simulated caller signs with LAB_SECRET, as the web would
STANDIN = os.getenv("LAB_BRAIN") == "standin"
BRAIN_URL = f"http://127.0.0.1:{PORT}/lab/brain/v1" if STANDIN else f"http://127.0.0.1:{CHAT_PORT}/v1"
os.environ.update(COPILOT_SERVICE_SECRET=SECRET, LLM_BASE_URL=BRAIN_URL, WEB_URL=f"http://127.0.0.1:{PORT}")
# Made-up calls are never uploaded to the real S3. LAB_S3_URL records them to a stand-in (e.g. moto_server) instead.
os.environ.update(AWS_S3_BUCKET="", S3_BUCKET="", S3_ENDPOINT_URL="", RECORDINGS_DIR=str(AGENT / ".lab-recordings"))
if os.getenv("LAB_S3_URL"):
    os.environ.update(
        AWS_S3_BUCKET="lab-recordings", S3_ENDPOINT_URL=os.environ["LAB_S3_URL"], AWS_ACCESS_KEY_ID="lab",
        AWS_SECRET_ACCESS_KEY="lab", AWS_REGION="us-east-1", S3_BASE_PREFIX="lab",
    )
# Made-up calls stay out of Langfuse. LAB_TRACES_URL sends them to a stand-in instead, to check the traces.
os.environ.update(
    LANGFUSE_BASE_URL=os.getenv("LAB_TRACES_URL", ""), LANGFUSE_PUBLIC_KEY="lab", LANGFUSE_SECRET_KEY="lab", LANGFUSE_ENVIRONMENT="lab"
)
sys.path.insert(0, str(AGENT / "src"))

from calls.server import create_app  # noqa: E402
from calls.settings import CallSettings  # noqa: E402

SKILL = """# First call with a sales manager
You are Riley Shah, head of sales at a 60-person logistics software company. A salesperson (the learner) is calling you
for the first time about a sales training product. You agreed to ten minutes.
- Open by greeting them by name and asking what this call is about.
- Your real problem: new hires take six months to close their first deal, and two left last quarter. Share it only when
  asked a good question about your team. If they pitch before asking anything, get a little impatient.
- You worry about price and about your team having no time.
- If they ask good questions and propose a clear next step, agree to it, say goodbye and end the call with end_call.
- If they say goodbye or ask to end, say a short goodbye and use end_call.
Speak naturally and briefly: one to three sentences."""


@asynccontextmanager
async def brain():
    """The real chat service, from a temporary copy so it can run beside a developer's own."""
    if not (CHAT / "node_modules").exists():
        raise SystemExit("Run `bun install` in chat/ first.")
    for port in (PORT, CHAT_PORT):
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                raise SystemExit(f"Port {port} is already in use. Is another lab running?")
    folder = Path(tempfile.mkdtemp(prefix="pipecat-lab-chat-"))
    for name in ("agent", "prompts"):
        shutil.copytree(CHAT / name, folder / name)
    shutil.copy(CHAT / "package.json", folder)
    shutil.rmtree(folder / "agent" / "instrumentation", ignore_errors=True)  # keep made-up calls out of Langfuse
    (folder / "node_modules").symlink_to(CHAT / "node_modules", target_is_directory=True)
    env = {
        **os.environ,
        **{key: value for key, value in dotenv_values(CHAT / ".env.local").items() if value},
        "COPILOT_SERVICE_SECRET": SECRET,
        "STUDIO_URL": f"http://127.0.0.1:{PORT}",
        "LANGFUSE_PUBLIC_KEY": "",
        "LANGFUSE_SECRET_KEY": "",
    }
    command = [str(CHAT / "node_modules/.bin/eve"), "dev", "--host", "127.0.0.1", "--port", str(CHAT_PORT), "--no-ui", "--no-default-extensions"]
    process = subprocess.Popen(command, cwd=folder, env=env, start_new_session=True)  # own group: eve starts children
    try:
        async with httpx.AsyncClient(timeout=1) as http:
            for _ in range(120):
                if process.poll() is not None:
                    raise SystemExit("The chat service stopped before it was ready.")
                try:
                    await http.get(f"http://127.0.0.1:{CHAT_PORT}")
                    break
                except httpx.HTTPError:
                    await asyncio.sleep(0.5)
            else:
                raise SystemExit("The chat service did not start.")
        yield
    finally:
        for stop in (signal.SIGTERM, signal.SIGKILL):
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, stop)
            with contextlib.suppress(subprocess.TimeoutExpired):
                process.wait(3)
        shutil.rmtree(folder, ignore_errors=True)


app = create_app()
tokens: dict[str, str] = {}  # session id -> its runtime token
results: dict[str, dict[str, Any]] = defaultdict(dict)  # what the web would have received, by session


@app.get("/")
async def page() -> FileResponse:
    return FileResponse(Path(__file__).with_name("page.html"))


@app.post("/lab/start")
async def start(request: Request) -> dict[str, str]:
    body = await request.json()
    call_id = f"lab-{int(time.time())}-{secrets.token_hex(3)}"
    tokens[call_id] = secrets.token_hex(16)
    minutes = min(max(float(body.get("minutes") or 10), 0.2), 30)
    settings = CallSettings(
        sessionId=call_id, orgId=ORG, runtimeToken=tokens[call_id], agentSlug="pipecat-lab", agent_kind="ROLEPLAY",
        voice=str(body.get("voice") or ""), hold_opening=True, ends_at=time.time() + minutes * 60,
        turn_detector="flux" if body.get("turns") == "flux" else "own",
    )
    return {"id": call_id, "token": await app.state.calls.reserve(settings)}


@app.post("/lab/session")
async def session_only(request: Request) -> dict:
    """A made-up session, without a call: for a call server started on its own (`python -m calls`) with
    LLM_BASE_URL at this lab's brain, WEB_URL at this lab and COPILOT_SERVICE_SECRET=LAB_SECRET."""
    if not secrets.compare_digest(request.headers.get("authorization", ""), f"Bearer {SECRET}"):
        raise HTTPException(401)
    call_id = f"lab-{int(time.time())}-{secrets.token_hex(3)}"
    tokens[call_id] = secrets.token_hex(16)
    return {
        "sessionId": call_id, "orgId": ORG, "runtimeToken": tokens[call_id], "agentSlug": "pipecat-lab",
        "agent_kind": "ROLEPLAY", "hold_opening": True, "ends_at": time.time() + 600,
    }


@app.post("/api/sessions/webhook")
async def webhook(request: Request) -> dict:
    body = await request.json()
    if "audio_s3_key" in body:
        results[body["session_id"]]["recording"] = {**body, "at": time.time()}
        print(f"[recording] {body['session_id']} {body['audio_s3_key']} started {body['report']['recordingStartedAt']}", flush=True)
        return {"ok": True}
    results[body["session_id"]]["report"] = {**body, "at": time.time()}
    print(f"[report] {body['session_id']} {body['status']}, {len(body['transcript'])} lines", flush=True)
    for line in body["transcript"]:
        at = f" @{line['spokenAt']}" if line.get("spokenAt") else ""
        print(f"[report]   {line['role']}{at}: {line['text'][:100]}", flush=True)
    return {"ok": True}


@app.post("/api/internal/usage")
async def usage(request: Request) -> dict:
    body = await request.json()
    results[body["sessionId"]]["usage"] = body["totals"]
    print(f"[usage] {body['sessionId']} " + ", ".join(f"{item['model']} {item['metric']}={item['value']:.1f}" for item in body["totals"]), flush=True)
    return {"ok": True}


@app.post("/api/copilot/studio")
async def studio(request: Request) -> dict:
    """What the brain asks the studio for. Workspace tools are not part of the lab."""
    if not secrets.compare_digest(request.headers.get("authorization", ""), f"Bearer {SECRET}"):
        raise HTTPException(401)
    body = await request.json()
    call_id, action = str(body.get("sessionId")), body.get("action")
    if call_id not in tokens:
        raise HTTPException(404)
    if action == "authorizeRuntimeSession":
        return {"valid": True, "anonymous": False}
    if action == "recordTurnEvidence":
        return {"ok": True}
    if action == "finishSession":
        await app.state.calls.end(call_id)
        return {"ok": True}
    if action == "getSessionContext":
        return {
            "sessionId": call_id, "documents": [], "learnerName": "Sam",
            "persona": {"slug": "lab-buyer", "version": 1, "data": {"name": "Riley Shah"}},
            "agent": {"slug": "pipecat-lab", "kind": "ROLEPLAY", "version": 1, "data": {
                "name": "First call with a sales manager", "source": "scenario-ingest",
                "before": {"preScreenshare": False, "preUpload": False, "duringUpload": False},
                "scenario": {"trainer_role": "head of sales", "learner_role": "salesperson"},
                "skill": SKILL,
            }},
        }
    raise HTTPException(400, f"Not part of the lab: {action}")


@app.get("/lab/results/{call_id}")
async def call_results(call_id: str) -> dict:
    """The report, recording and usage the web would have received for this call (lab/soak.py checks them)."""
    return {**results.get(call_id, {}), "running": call_id in app.state.calls.places}


@app.post("/lab/kill/{call_id}")
async def kill(call_id: str) -> dict:
    """Kills the call's process, as a crash would."""
    place = app.state.calls.places.get(call_id)
    if place is None:
        raise HTTPException(404)
    place.process.kill()
    return {"killed": True}


STANDIN_LINES = [
    "Sure, go ahead. What did you want to ask me?",
    "Honestly, new hires take about six months to close their first deal, and that hurts.",
    "We lost two people last quarter, so it has cost us a lot of pipeline.",
    "That could help. Send it over and we can talk again next week.",
]


@app.post("/lab/brain/v1/chat/completions")
async def standin_brain(request: Request) -> StreamingResponse:
    """LAB_BRAIN=standin: an OpenAI-style stream of scripted lines, word by word, as the real brain streams."""
    body = await request.json()
    last = body["messages"][-1]["content"] if body.get("messages") else ""
    turns = sum(message["role"] == "user" for message in body.get("messages", []))
    if last == "session-start":
        line = "Hi, this is Riley. Thanks for calling. What is this about?"
    elif "INACTIVE" in str(last):
        line = "Are you still there?"
    else:
        line = STANDIN_LINES[(turns - 1) % len(STANDIN_LINES)]

    async def stream():
        def chunk(delta: dict, usage: dict | None = None) -> str:
            data = {"id": "lab", "object": "chat.completion.chunk", "created": 0, "model": "standin",
                    "choices": [{"index": 0, "delta": delta, "finish_reason": None}] if delta else [], "usage": usage}
            return f"data: {json.dumps(data)}\n\n"

        await asyncio.sleep(0.4)  # the brain thinking
        for word in line.split(" "):
            yield chunk({"content": word + " "})
            await asyncio.sleep(0.03)
        yield chunk({}, {"prompt_tokens": 50, "completion_tokens": len(line.split()), "total_tokens": 50 + len(line.split())})
        yield "data: [DONE]\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream")


async def main() -> None:
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=PORT, log_level="warning"))
    server.capture_signals = contextlib.nullcontext  # uvicorn would exit before the brain below is stopped
    stop = asyncio.Event()
    for name in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(name, stop.set)
    async with (contextlib.nullcontext() if STANDIN else brain()):
        serving = asyncio.create_task(server.serve())
        print(f"\n  Test page ready: http://localhost:{PORT}   (Ctrl+C stops everything)\n", flush=True)
        await asyncio.wait({serving, asyncio.create_task(stop.wait())}, return_when=asyncio.FIRST_COMPLETED)
        server.should_exit = True
        await serving


if __name__ == "__main__":
    asyncio.run(main())
