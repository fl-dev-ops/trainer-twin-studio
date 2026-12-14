"""Starts and watches the process of each call (calls.worker), and keeps what must survive it: the transcript."""

from __future__ import annotations

import asyncio
import contextlib
import itertools
import json
import os
import signal
import socket
import sys
from pathlib import Path
from typing import Any

import psutil
from fastapi import HTTPException
from loguru import logger

from calls.settings import MAX_MESSAGE, CallResult, CallSettings

ANSWER_SECONDS = 20.0
CHECK_MEMORY_SECONDS = 5.0
SOURCE = Path(__file__).resolve().parents[1]


class CallProcess:
    def __init__(self) -> None:
        self.result = CallResult()
        self.finished = asyncio.Event()  # the result is final
        self.over = asyncio.Event()  # the process is gone
        self._numbers = itertools.count()
        self._waiting: dict[int, asyncio.Future[Any]] = {}
        self._process: asyncio.subprocess.Process | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._tasks: list[asyncio.Task[None]] = []

    @property
    def alive(self) -> bool:
        return not self.finished.is_set()

    async def launch(self) -> None:
        ours, theirs = socket.socketpair()
        path = os.pathsep.join(filter(None, [str(SOURCE), os.getenv("PYTHONPATH", "")]))
        try:
            self._process = await asyncio.create_subprocess_exec(
                sys.executable, "-m", "calls.worker",
                env={**os.environ, "PYTHONPATH": path, "CALL_SOCKET": str(theirs.fileno())},
                pass_fds=[theirs.fileno()],
                start_new_session=True,  # Ctrl+C reaches the server, which ends its calls
            )
        except BaseException:
            ours.close()
            raise
        finally:
            theirs.close()
        reader, self._writer = await asyncio.open_unix_connection(sock=ours, limit=MAX_MESSAGE)
        self._tasks = [asyncio.create_task(self._listen(reader)), asyncio.create_task(self._watch_memory())]

    def start(self, settings: CallSettings) -> None:
        self._send({"do": "start", "settings": settings.model_dump(by_alias=True)})

    async def ask(self, do: str, **details: Any) -> Any:
        if not self.alive:
            raise HTTPException(404, "This call is no longer available")
        number = next(self._numbers)
        self._waiting[number] = answer = asyncio.get_running_loop().create_future()
        self._send({"id": number, "do": do, **details})
        try:
            return await asyncio.wait_for(answer, ANSWER_SECONDS)
        except TimeoutError:
            raise HTTPException(504, "The call did not answer") from None
        finally:
            self._waiting.pop(number, None)

    def kill(self) -> None:
        if self._process is not None and self._process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self._process.pid, signal.SIGKILL)

    async def close(self, grace: float = 10.0) -> None:
        """Closing the socket tells the process to end its call."""
        if self._writer is None:
            return  # never launched
        with contextlib.suppress(OSError):
            self._writer.write_eof()
        try:
            await asyncio.wait_for(self.over.wait(), grace)
        except TimeoutError:
            self.kill()
            await self.over.wait()

    def _send(self, message: dict[str, Any]) -> None:
        if self._writer is not None and not self._writer.is_closing():
            self._writer.write(json.dumps(message).encode() + b"\n")

    async def _listen(self, reader: asyncio.StreamReader) -> None:
        with contextlib.suppress(ConnectionError):
            while line := await reader.readline():
                self._take(json.loads(line))
        # The call is over; its process has only to exit.
        try:
            await asyncio.wait_for(self._process.wait(), 10)
        except TimeoutError:
            self.kill()
            await self._process.wait()
        if not self.result.reason:
            self.result.status, self.result.reason = "FAILED", f"its process stopped (code {self._process.returncode})"
        self._tasks[1].cancel()
        self._writer.close()
        self.finished.set()
        self.over.set()
        for answer in self._waiting.values():
            if not answer.done():
                answer.set_exception(HTTPException(404, "This call is no longer available"))

    def _take(self, message: dict[str, Any]) -> None:
        event = message.get("event")
        if event == "ready":
            return
        if event == "line":
            self.result.transcript.append(message["line"])
        elif event == "finished":
            self.result.status, self.result.reason = message["status"], message["reason"]
            self.finished.set()
        elif (answer := self._waiting.get(message["id"])) is not None and not answer.done():
            if "error" in message:
                answer.set_exception(HTTPException(message["status"], message["error"]))
            else:
                answer.set_result(message["ok"])

    async def _watch_memory(self) -> None:
        limit = int(os.getenv("MAX_CALL_MEMORY_MB", "1024"))
        with contextlib.suppress(psutil.NoSuchProcess):
            process = psutil.Process(self._process.pid)
            while True:
                await asyncio.sleep(CHECK_MEMORY_SECONDS)
                used = process.memory_info().rss / 1024 / 1024
                if used > limit:
                    logger.error("A call used {:.0f} MB, over its limit of {} MB; stopping it", used, limit)
                    self.result.status, self.result.reason = "FAILED", "memory limit"
                    self.kill()
                    return
