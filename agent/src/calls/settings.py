"""What the web tells the agent about one call (today: LiveKit's dispatch metadata, same names)."""

from __future__ import annotations

import os
from base64 import b64encode
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class CallSettings(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    session_id: str = Field(alias="sessionId", min_length=1, max_length=200)
    org_id: str = Field(alias="orgId", min_length=1, max_length=200)
    # The brain refuses a session without it; only the agent holds it, never the browser.
    runtime_token: str = Field(alias="runtimeToken", min_length=1, repr=False)
    agent_slug: str = Field(default="", alias="agentSlug")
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
