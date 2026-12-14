"""When a call ends and what is said then. Pure functions, shared by the LiveKit worker and the Pipecat call."""

from __future__ import annotations

import math
from typing import Any


def seconds_until_end(metadata: dict[str, Any], now: float) -> float | None:
    """Learner minutes: seconds left until `ends_at` (unix seconds, set by the web), or None when not metered."""
    ends_at = metadata.get("ends_at")
    if isinstance(ends_at, bool) or not isinstance(ends_at, (int, float)) or not math.isfinite(ends_at) or ends_at <= 0:
        return None
    return max(0.0, float(ends_at) - now)


# Learner minutes: the agent says goodbye this long before the call is cut, then the learner's mic goes off.
# shortcut: fixed English lines in the agent's voice; persona-written or localized goodbyes when needed.
GOODBYE_LEAD_SECONDS = 20.0
GOODBYE_LINE = "We're nearly out of time for today, so let's stop here. Thanks for talking it through with me."
# A role play's client ends the call in character: no mention of minutes or practice.
ROLEPLAY_GOODBYE_LINE = "Sorry, I have to jump to another call now. Let's pick this up another time. Bye for now."


def goodbye_line(metadata: dict[str, Any]) -> str:
    """The goodbye before the minutes run out: the client's own for a role play, the twin's otherwise."""
    return ROLEPLAY_GOODBYE_LINE if metadata.get("agent_kind") == "ROLEPLAY" else GOODBYE_LINE


# A learner silent this long is treated as gone: a short goodbye, then the call ends (counted from the last time
# anyone spoke; "away" itself fires after session.py's user_away_timeout, when the nudge is sent).
SILENCE_CUTOFF_SECONDS = 120.0
USER_AWAY_SECONDS = 60.0
SILENCE_GOODBYE_LINE = "It's gone quiet, so I'll end the call here. Come back any time."
ROLEPLAY_SILENCE_GOODBYE_LINE = "Seems you've stepped away, so I'll let you go. Bye for now."


def silence_goodbye_line(metadata: dict[str, Any]) -> str:
    """The goodbye when the learner has gone quiet: the client's own for a role play, the twin's otherwise."""
    return ROLEPLAY_SILENCE_GOODBYE_LINE if metadata.get("agent_kind") == "ROLEPLAY" else SILENCE_GOODBYE_LINE


def goodbye_delay(limit: float) -> float | None:
    """Seconds from now until the goodbye, or None when the call is too short to fit one before the end."""
    return limit - GOODBYE_LEAD_SECONDS if limit > GOODBYE_LEAD_SECONDS * 2 else None
