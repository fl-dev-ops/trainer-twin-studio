"""Faster ICE gathering for the agent's side of a call.

aioice asks the STUN server from every IPv4 interface and waits for all of them, up to 5 s. Interfaces that cannot
reach it (Tailscale, Docker bridges, VPNs) never answer, so every call waited the full 5 s before the agent could
answer the browser's offer. Only the interface the default route uses can reach a public STUN server, so the others
now give up at once. Their host candidates are still offered; only the pointless STUN queries are skipped.
"""

from __future__ import annotations

import socket
from typing import Any

import aioice.ice

_original = aioice.ice.server_reflexive_candidate


def default_route_address(probe: tuple[str, int] = ("8.8.8.8", 80)) -> str | None:
    """The local IPv4 address the default route uses (connecting a UDP socket sends nothing)."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(probe)
            return sock.getsockname()[0]
    except OSError:
        return None


async def _server_reflexive_candidate(protocol: Any, stun_server: tuple[str, int]) -> Any:
    host = protocol.local_candidate.host
    if host != default_route_address():
        raise ConnectionError(f"{host} is not on the default route; no STUN query from it")
    return await _original(protocol, stun_server)


def ask_stun_from_default_route_only() -> None:
    aioice.ice.server_reflexive_candidate = _server_reflexive_candidate
