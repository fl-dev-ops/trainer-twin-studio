"""Takes calls from the web and connects browsers to them.

    POST  /calls              web -> agent, service secret: reserve a call, get its token (again, for a call it has)
    POST  /calls/{id}/offer   browser -> agent, call token: start WebRTC (PATCH adds network candidates)
    POST  /calls/{id}/end     web -> agent, service secret
    GET   /health

Browsers reach the offer routes from the web's pages, another origin: those answer CORS for CALL_ORIGINS (comma
separated; `https://*.example.com` covers every organisation's subdomain; default the WEB_URL's origin).

Each call runs in its own process (calls.processes). When it ends, for any reason, the web gets its report.
"""

from __future__ import annotations

import asyncio
import os
import re
import secrets
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from loguru import logger

from calls import recording
from calls.processes import CallProcess
from calls.report import send_report
from calls.settings import CallResult, CallSettings

LAST_REPORTS_SECONDS = 15.0  # when the server stops

Finished = Callable[[CallSettings, CallResult], Awaitable[object]]


async def report(settings: CallSettings, result: CallResult) -> None:
    if await send_report(settings, result.status, result.transcript):
        recording.mark_reported(settings.session_id)


@dataclass
class Place:
    settings: CallSettings
    process: CallProcess
    token: str = field(repr=False)


class Calls:
    def __init__(self, *, limit: int, on_finished: Finished = report) -> None:
        self.limit = limit
        self.places: dict[str, Place] = {}
        self._on_finished = on_finished
        self._ready: CallProcess | None = None  # one process is kept started, so a call doesn't wait for it
        self._lock = asyncio.Lock()
        self._tasks: set[asyncio.Task[None]] = set()

    async def prepare(self) -> None:
        async with self._lock:
            if self._ready is None or not self._ready.alive:
                process = CallProcess()
                await process.launch()
                self._ready = process

    async def reserve(self, settings: CallSettings) -> str:
        existing = self.places.get(settings.session_id)
        if existing is not None:
            return existing.token  # a refreshed page joins the same call again
        if len(self.places) >= self.limit:
            raise HTTPException(503, "No free place for another call")
        place = Place(settings=settings, process=CallProcess(), token=secrets.token_urlsafe(32))
        self.places[settings.session_id] = place  # before any wait: two requests must not both get the last place
        try:
            await self.prepare()
            async with self._lock:
                if self._ready is not None and self._ready.alive:
                    place.process, self._ready = self._ready, None
                else:
                    await place.process.launch()
        except Exception as error:
            del self.places[settings.session_id]
            logger.exception("A call process did not start")
            raise HTTPException(503, "The call could not be started") from error
        place.process.start(settings)
        self._spawn(self._until_over(place))
        self._spawn(self.prepare())
        return place.token

    def joined_by(self, call_id: str, authorization: str | None) -> Place:
        place = self.places.get(call_id)
        given = (authorization or "").removeprefix("Bearer ")
        # The same answer for a wrong token and an unknown call.
        if place is None or not secrets.compare_digest(place.token.encode(), given.encode()):
            raise HTTPException(404, "This call is no longer available")
        return place

    async def end(self, call_id: str) -> bool:
        """Answers at once; the agent first finishes the sentence it is speaking."""
        place = self.places.get(call_id)
        if place is None or not place.process.alive:
            return False
        self._spawn(self._ask_to_end(place))
        return True

    async def _ask_to_end(self, place: Place) -> None:
        try:
            await place.process.ask("end")
        except HTTPException as error:
            if error.status_code == 504:  # it no longer listens
                await place.process.close(grace=5)

    async def close(self) -> None:
        processes = [place.process for place in self.places.values()]
        if self._ready is not None:
            processes.append(self._ready)
        await asyncio.gather(*(process.close() for process in processes))
        try:
            async with asyncio.timeout(LAST_REPORTS_SECONDS):
                while self._tasks:
                    await asyncio.gather(*self._tasks, return_exceptions=True)
        except TimeoutError:
            logger.error("Stopped before every report was delivered")

    async def _until_over(self, place: Place) -> None:
        await place.process.finished.wait()
        result = place.process.result
        logger.info("Call {} is over: {} ({}), {} lines", place.settings.session_id, result.status, result.reason, len(result.transcript))
        self._spawn(self._on_finished(place.settings, result))
        await place.process.over.wait()
        self.places.pop(place.settings.session_id, None)
        if recording.enabled():  # after the report: the learner's result must not wait for the upload
            self._spawn(self._upload(place.settings.session_id))

    async def _upload(self, session_id: str) -> None:
        directory = recording.directory_of(session_id)
        if directory.exists():
            await recording.upload(directory)

    def upload_left_behind(self) -> None:
        if recording.enabled():
            self._spawn(recording.upload_left_behind(running=set(self.places)))

    def _spawn(self, work: Awaitable[None]) -> None:
        task = asyncio.ensure_future(work)
        self._tasks.add(task)

        def done(finished: asyncio.Task[None]) -> None:
            self._tasks.discard(finished)
            if not finished.cancelled() and finished.exception() is not None:
                logger.opt(exception=finished.exception()).error("A background task of the call server failed")

        task.add_done_callback(done)


def call_origins() -> tuple[list[str], str | None]:
    """The web pages that may connect a browser to a call: exact origins, and one pattern for `scheme://*.domain` ones
    (learners practise on their organisation's subdomain)."""
    given = [origin.strip().rstrip("/") for origin in os.getenv("CALL_ORIGINS", "").split(",") if origin.strip()]
    if not given:
        web = urlsplit(os.getenv("WEB_URL", "").strip())
        given = [f"{web.scheme}://{web.netloc}"] if web.scheme and web.netloc else []
    exact = [origin for origin in given if "*" not in origin]
    wildcards = []
    for origin in given:
        scheme, _, host = origin.partition("://*.")
        if "*" in origin and host and "*" not in host:
            wildcards.append(rf"{re.escape(scheme)}://[a-z0-9-]+(\.[a-z0-9-]+)*\.{re.escape(host)}")
    return exact, (f"^({'|'.join(wildcards)})$" if wildcards else None)


def create_app(*, on_finished: Finished = report) -> FastAPI:
    calls = Calls(limit=int(os.getenv("MAX_CALLS", "4")), on_finished=on_finished)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await calls.prepare()
        calls.upload_left_behind()
        yield
        await calls.close()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    # Only the call routes a browser uses; no cookies, so a page can't act with another site's login.
    exact, pattern = call_origins()
    app.add_middleware(
        CORSMiddleware, allow_origins=exact, allow_origin_regex=pattern, allow_methods=["POST", "PATCH"],
        allow_headers=["Authorization", "Content-Type"], max_age=600,
    )
    app.state.calls = calls

    def from_web(authorization: str | None) -> None:
        secret = os.getenv("COPILOT_SERVICE_SECRET", "").strip()
        given = (authorization or "").removeprefix("Bearer ")
        if not secret or not secrets.compare_digest(secret.encode(), given.encode()):
            raise HTTPException(401, "Unauthorized")

    @app.get("/health")
    async def health() -> dict[str, int | bool]:
        return {"ok": True, "calls": len(calls.places), "free": calls.limit - len(calls.places)}

    @app.post("/calls", status_code=201)
    async def create(settings: CallSettings, authorization: str | None = Header(None)) -> dict[str, str]:
        from_web(authorization)
        return {"id": settings.session_id, "token": await calls.reserve(settings)}

    @app.post("/calls/{call_id}/offer")
    async def offer(call_id: str, request: Request, authorization: str | None = Header(None)):
        place = calls.joined_by(call_id, authorization)
        body = await request.json()
        known = {key: body[key] for key in ("sdp", "type", "pc_id", "restart_pc") if body.get(key) is not None}
        if not isinstance(known.get("sdp"), str) or known.get("type") != "offer":
            raise HTTPException(400, "An SDP offer is required")
        return await place.process.ask("offer", request=known)

    @app.patch("/calls/{call_id}/offer")
    async def candidates(call_id: str, request: Request, authorization: str | None = Header(None)) -> dict[str, bool]:
        place = calls.joined_by(call_id, authorization)
        body = await request.json()
        await place.process.ask("candidates", pc_id=body["pc_id"], candidates=body["candidates"])
        return {"ok": True}

    @app.post("/calls/{call_id}/end")
    async def end(call_id: str, authorization: str | None = Header(None)) -> dict[str, bool]:
        from_web(authorization)
        return {"ended": await calls.end(call_id)}

    return app
