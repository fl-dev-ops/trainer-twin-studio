"""Takes calls from the web and connects browsers to them.

    POST  /calls              web -> agent, service secret: reserve a call, get its one-call token
    POST  /calls/{id}/offer   browser -> agent, call token: start WebRTC (PATCH adds network candidates)
    POST  /calls/{id}/end     web -> agent, service secret
    GET   /health

Calls still share this process. Giving each its own process is the next step (plans/pipecat-migration.md, phase 1).
"""

from __future__ import annotations

import asyncio
import os
import secrets
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Request
from loguru import logger
from pipecat.transports.smallwebrtc.request_handler import (
    ConnectionMode,
    IceCandidate,
    SmallWebRTCPatchRequest,
    SmallWebRTCRequest,
    SmallWebRTCRequestHandler,
)

from calls.call import Call, CallResult
from calls.settings import CallSettings
from calls.turn_detector import load as load_turn_models

# A reserved call whose browser never arrives gives its place back.
UNUSED_CALL_SECONDS = 120.0

Finished = Callable[[CallSettings, CallResult], Awaitable[None]]


@dataclass
class Place:
    call: Call
    token: str = field(repr=False)
    handler: SmallWebRTCRequestHandler
    task: asyncio.Task[Any] | None = None


class Calls:
    def __init__(self, *, limit: int, on_finished: Finished | None = None) -> None:
        self.limit = limit
        self.places: dict[str, Place] = {}
        self._on_finished = on_finished
        self._timers: set[asyncio.Task[None]] = set()

    def reserve(self, settings: CallSettings) -> str:
        if settings.session_id in self.places:
            raise HTTPException(409, "This call already exists")
        if len(self.places) >= self.limit:
            raise HTTPException(503, "No free place for another call")

        async def finished(result: CallResult) -> None:
            if self._on_finished is not None:
                await self._on_finished(settings, result)

        place = Place(
            call=Call(settings, on_finished=finished),
            token=secrets.token_urlsafe(32),
            handler=SmallWebRTCRequestHandler(connection_mode=ConnectionMode.SINGLE),
        )
        self.places[settings.session_id] = place
        timer = asyncio.create_task(self._drop_unused(settings.session_id, place))
        self._timers.add(timer)
        timer.add_done_callback(self._timers.discard)
        return place.token

    async def _drop_unused(self, call_id: str, place: Place) -> None:
        await asyncio.sleep(UNUSED_CALL_SECONDS)
        if place.task is None and self.places.get(call_id) is place:
            logger.warning("Call {} was never joined", call_id)
            del self.places[call_id]

    def joined_by(self, call_id: str, authorization: str | None) -> Place:
        place = self.places.get(call_id)
        given = (authorization or "").removeprefix("Bearer ")
        # The same answer for a wrong token and an unknown call.
        if place is None or not secrets.compare_digest(place.token.encode(), given.encode()):
            raise HTTPException(404, "This call is no longer available")
        return place

    async def offer(self, call_id: str, place: Place, request: SmallWebRTCRequest) -> dict[str, str] | None:
        async def start(connection: Any) -> None:
            place.task = asyncio.create_task(self._run(call_id, place, connection))

        return await place.handler.handle_web_request(request, start)

    async def _run(self, call_id: str, place: Place, connection: Any) -> None:
        try:
            await place.call.run(connection)
        except Exception:
            logger.exception("Call {} failed", call_id)
        finally:
            await place.handler.close()
            if self.places.get(call_id) is place:
                del self.places[call_id]

    async def end(self, call_id: str) -> bool:
        place = self.places.get(call_id)
        if place is None:
            return False
        if place.task is None:
            del self.places[call_id]
        else:
            await place.call.end_after_goodbye()
        return True


def create_app(*, on_finished: Finished | None = None) -> FastAPI:
    load_turn_models()
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    calls = Calls(limit=int(os.getenv("MAX_CALLS", "4")), on_finished=on_finished)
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
        return {"id": settings.session_id, "token": calls.reserve(settings)}

    @app.post("/calls/{call_id}/offer")
    async def offer(call_id: str, request: Request, authorization: str | None = Header(None)):
        place = calls.joined_by(call_id, authorization)
        body = await request.json()
        known = {key: body[key] for key in ("sdp", "type", "pc_id", "restart_pc") if body.get(key) is not None}
        if not isinstance(known.get("sdp"), str) or known.get("type") != "offer":
            raise HTTPException(400, "An SDP offer is required")
        return await calls.offer(call_id, place, SmallWebRTCRequest(**known))

    @app.patch("/calls/{call_id}/offer")
    async def candidates(call_id: str, request: Request, authorization: str | None = Header(None)) -> dict[str, bool]:
        place = calls.joined_by(call_id, authorization)
        body = await request.json()
        await place.handler.handle_patch_request(
            SmallWebRTCPatchRequest(pc_id=body["pc_id"], candidates=[IceCandidate(**item) for item in body["candidates"]])
        )
        return {"ok": True}

    @app.post("/calls/{call_id}/end")
    async def end(call_id: str, authorization: str | None = Header(None)) -> dict[str, bool]:
        from_web(authorization)
        return {"ended": await calls.end(call_id)}

    return app
