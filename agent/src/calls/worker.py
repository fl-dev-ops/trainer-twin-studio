"""The process that holds one call. Started by calls.processes, which it talks to over a socket: one JSON message a line.

in:   {"do": "start", "settings"} · {"id", "do": "offer" | "candidates" | "end", ...}
out:  {"event": "ready"} · {"id", "ok"} or {"id", "error", "status"} · {"event": "line", "line"} · {"event": "finished", ...}
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import uuid
from typing import Any

from fastapi import HTTPException
from loguru import logger
from pipecat.transports.smallwebrtc.request_handler import (
    IceCandidate,
    SmallWebRTCPatchRequest,
    SmallWebRTCRequest,
    SmallWebRTCRequestHandler,
)

from calls.call import Call
from calls.ice import ask_stun_from_default_route_only
from calls.settings import MAX_MESSAGE, CallSettings, ice_servers
from calls.tracing import flush_traces, start_tracing
from calls.turn_detector import load as load_turn_models
from calls.usage_meter import build_reporter
from usage import UsageReporter

ask_stun_from_default_route_only()


class Worker:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._reader, self._writer = reader, writer
        self._handler = SmallWebRTCRequestHandler(ice_servers=ice_servers())
        self._call: Call | None = None
        self._running: asyncio.Task[None] | None = None
        self._usage: UsageReporter | None = None
        self._answers: set[asyncio.Task[None]] = set()

    def send(self, message: dict[str, Any]) -> None:
        if not self._writer.is_closing():
            self._writer.write(json.dumps(message).encode() + b"\n")

    async def run(self) -> None:
        self.send({"event": "ready"})
        reading = asyncio.create_task(self._read())
        await reading  # ends with the call, or with the server that started us
        if self._call is not None and self._running is not None and not self._running.done():
            await self._call.stop("the call server stopped")
            await self._running

    async def _read(self) -> None:
        while line := await self._reader.readline():
            message = json.loads(line)
            if message["do"] == "start":
                settings = CallSettings(**message["settings"])
                self._usage = build_reporter(settings.session_id, f"pipecat-{uuid.uuid4()}")
                self._call = Call(settings, on_line=lambda line: self.send({"event": "line", "line": line}), usage=self._usage)
                self._running = asyncio.create_task(self._hold(self._call))
                continue
            self._keep(asyncio.create_task(self._answer(message)))

    def _keep(self, task: asyncio.Task[None]) -> None:
        self._answers.add(task)
        task.add_done_callback(self._answers.discard)

    async def _hold(self, call: Call) -> None:
        try:
            await call.run()
        except Exception:
            logger.exception("Call {} failed", call.settings.session_id)
            call.result.status, call.result.reason = "FAILED", "error"
        self.send({"event": "finished", "status": call.result.status, "reason": call.result.reason})
        await self._writer.drain()
        if self._usage is not None:
            await self._usage.close()  # after the result: the learner's report must not wait for it
        await asyncio.to_thread(flush_traces)
        self._writer.close()
        self._reader.feed_eof()

    async def _answer(self, message: dict[str, Any]) -> None:
        try:
            self.send({"id": message["id"], "ok": await self._do(message)})
        except HTTPException as error:
            self.send({"id": message["id"], "error": str(error.detail), "status": error.status_code})
        except Exception as error:
            logger.opt(exception=error).error("Could not {} the call", message.get("do"))
            self.send({"id": message["id"], "error": "The call could not be connected", "status": 400})

    async def _add_candidates(self, request: SmallWebRTCPatchRequest) -> None:
        try:
            await self._handler.handle_patch_request(request)
        except Exception as error:  # a candidate for a connection that is already gone
            logger.debug("Could not add network candidates: {}", error)

    async def _do(self, message: dict[str, Any]) -> Any:
        call = self._call
        if call is None:
            raise HTTPException(409, "The call has not started")
        if message["do"] == "offer":
            return await self._handler.handle_web_request(SmallWebRTCRequest(**message["request"]), call.join)
        if message["do"] == "candidates":
            # Answered at once: Pipecat's browser transport waits for this answer before it says it is ready, and
            # aiortc looks up each hidden (mDNS .local) address in turn, up to 1 s each, which never succeeds across
            # networks (a Chrome on Tailscale sent 64 in one batch: 8 s before the call could start).
            candidates = [IceCandidate(**item) for item in message["candidates"]]
            request = SmallWebRTCPatchRequest(pc_id=message["pc_id"], candidates=candidates)
            self._keep(asyncio.create_task(self._add_candidates(request)))
            return True
        if message["do"] == "end":
            self._keep(asyncio.create_task(call.end_after_goodbye()))
            return True
        raise HTTPException(400, "Unknown request")


async def main() -> None:
    load_turn_models()
    start_tracing()
    reader, writer = await asyncio.open_unix_connection(sock=socket.socket(fileno=int(os.environ.pop("CALL_SOCKET"))), limit=MAX_MESSAGE)
    await Worker(reader, writer).run()


if __name__ == "__main__":
    asyncio.run(main())
