"""What the web tells the agent about one call (the same names as the LiveKit dispatch metadata had)."""

from __future__ import annotations

import json
import os
from base64 import b64encode
from dataclasses import dataclass, field
from typing import Any, Literal

from aiortc import RTCIceServer
from pydantic import BaseModel, ConfigDict, Field

MAX_MESSAGE = 4 * 1024 * 1024  # longest line between the server and a call's process
DEFAULT_ICE_SERVERS = [{"urls": "stun:stun.l.google.com:19302"}]


def ice_servers(value: str | None = None) -> list[RTCIceServer]:
    """CALL_ICE_SERVERS: the STUN/TURN servers the agent's side of a call uses, a JSON list of
    {urls, username?, credential?} (the web's VOICE_ICE_SERVERS format). Default: a public STUN server."""
    raw = (os.getenv("CALL_ICE_SERVERS", "") if value is None else value).strip()
    try:
        servers = json.loads(raw) if raw else DEFAULT_ICE_SERVERS
        return [RTCIceServer(urls=s["urls"], username=s.get("username"), credential=s.get("credential")) for s in servers]
    except (ValueError, TypeError, KeyError, AttributeError) as error:
        raise ValueError("CALL_ICE_SERVERS must be a JSON list of {urls, username?, credential?}") from error


@dataclass
class CallResult:
    """What a finished call hands over (the web's session webhook takes status and transcript)."""

    status: str = "ABANDONED"
    transcript: list[dict[str, Any]] = field(default_factory=list)
    reason: str = ""


class CallSettings(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    session_id: str = Field(alias="sessionId", min_length=1, max_length=200)
    org_id: str = Field(alias="orgId", min_length=1, max_length=200)
    # The brain refuses a session without it; only the agent holds it, never the browser.
    runtime_token: str = Field(alias="runtimeToken", min_length=1, repr=False)
    agent_slug: str = Field(default="", alias="agentSlug")
    user_id: str = Field(default="", alias="userId")
    agent_kind: str = ""
    persona_name: str = ""
    voice: str = ""
    participant_identity: str = ""
    hold_opening: bool = False
    anonymous: bool = False
    ends_at: float | None = None
    webhook_url: str = ""
    # "flux" lets speech-to-text decide when the learner has finished, to compare on the test page.
    turn_detector: Literal["own", "flux"] = "own"

    def rules(self) -> dict[str, Any]:
        return {"ends_at": self.ends_at, "agent_kind": self.agent_kind}

    def brain_headers(self) -> dict[str, str]:
        headers = {
            "x-trainertwin-session-id": self.session_id,
            "x-trainertwin-org-id": self.org_id,
            "x-trainertwin-agent-slug": self.agent_slug,
            "x-trainertwin-mode": "voice",
            "x-trainertwin-runtime-token": self.runtime_token,
        }
        secret = os.getenv("COPILOT_SERVICE_SECRET", "").strip()
        if secret:  # the chat bridge authenticates with Basic org:secret
            headers["Authorization"] = "Basic " + b64encode(f"{self.org_id}:{secret}".encode()).decode()
        return headers
