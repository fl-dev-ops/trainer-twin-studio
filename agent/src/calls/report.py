"""Tells the web how a call ended (POST /api/sessions/webhook). A lost report loses the transcript, so it is repeated."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
from loguru import logger

from calls.settings import CallSettings

WAITS = (1, 3, 10, 30)  # seconds between attempts


def report_url(settings: CallSettings | str) -> str:
    """`settings`, or the webhook_url a call was given."""
    given = (settings if isinstance(settings, str) else settings.webhook_url).strip()
    web = os.getenv("WEB_URL", "").strip().rstrip("/")
    if given and not given.startswith("/"):
        return given
    return f"{web}{given or '/api/sessions/webhook'}" if web else ""


def _certificates(url: str) -> str | bool:
    """Local https://*.localhost addresses use a certificate made on this machine."""
    local = Path("~/.portless/ca.pem").expanduser()
    if (urlsplit(url).hostname or "").endswith(".localhost") and local.exists():
        return str(local)
    return True


async def send_report(settings: CallSettings, status: str, transcript: list[dict[str, Any]]) -> bool:
    return await post_to_web(
        settings.session_id,
        report_url(settings),
        {
            "session_id": settings.session_id,
            "room_name": settings.session_id,
            "status": status,
            "participant_identity": settings.participant_identity or None,
            "transcript": transcript,
        },
    )


async def post_to_web(session_id: str, url: str, body: dict[str, Any]) -> bool:
    """To the session webhook, repeated on network errors, 5xx, 408 and 429."""
    secret = os.getenv("COPILOT_SERVICE_SECRET", "").strip()
    if not url or not secret:
        logger.error("Call {}: WEB_URL or COPILOT_SERVICE_SECRET is missing; nothing was sent to the web", session_id)
        return False
    problem = ""
    async with httpx.AsyncClient(timeout=15, verify=_certificates(url)) as http:
        for wait in (*WAITS, None):
            try:
                answer = await http.post(url, json=body, headers={"Authorization": f"Bearer {secret}"})
                if answer.is_success:
                    return True
                problem = f"HTTP {answer.status_code}: {answer.text[:200]}"
                if answer.status_code < 500 and answer.status_code not in {408, 429}:
                    break  # it will be refused again
            except httpx.HTTPError as error:
                problem = f"{type(error).__name__}: {error}"
            if wait is None:
                break
            logger.warning("Call {}: sending to the web failed ({}); again in {}s", session_id, problem, wait)
            await asyncio.sleep(wait)
    logger.error("Call {}: not delivered to the web: {}", session_id, problem)
    return False
