"""Runs the call server: `python -m calls` (PYTHONPATH=src).

    HOST, PORT    where it listens (0.0.0.0:8080)
    MAX_CALLS     calls at once (4); each runs in its own process
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import uvicorn
from dotenv import load_dotenv
from loguru import logger

REQUIRED = ("DEEPGRAM_API_KEY", "LLM_BASE_URL", "COPILOT_SERVICE_SECRET", "WEB_URL")


def main() -> None:
    load_dotenv(Path(__file__).resolve().parents[2] / ".env")  # local runs; containers get their environment
    missing = [name for name in REQUIRED if not os.getenv(name, "").strip()]
    if missing:
        logger.error("Missing environment variables: {}", ", ".join(missing))
        sys.exit(1)
    if not os.getenv("OPENROUTER_API_KEY", "").strip():
        logger.warning("OPENROUTER_API_KEY is not set: the screen observer will fail on code and whiteboard questions")

    from calls.server import create_app

    uvicorn.run(
        create_app(),
        host=os.getenv("HOST", "0.0.0.0"),
        port=int(os.getenv("PORT", "8080")),
        timeout_graceful_shutdown=20,
    )


if __name__ == "__main__":
    main()
