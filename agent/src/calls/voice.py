"""Our VoxCPM2 speech service as a Pipecat TTS (OpenAI-style request, streamed 16-bit PCM)."""

from __future__ import annotations

import os
from collections.abc import AsyncGenerator
from urllib.parse import urlsplit

import aiohttp
from loguru import logger
from pipecat.frames.frames import ErrorFrame, Frame, TTSAudioRawFrame
from pipecat.services.settings import TTSSettings
from pipecat.services.tts_service import TTSService

SAMPLE_RATE = 48_000
# A shared sample voice that every environment's TTS service can resolve (web's default voice).
DEFAULT_FALLBACK_VOICE = "charlotte-sample"
ATTEMPTS = 3


class VoxCPM2Voice(TTSService):
    def __init__(self, *, endpoint: str, voice: str, fallback_voice: str, api_key: str = "") -> None:
        parsed = urlsplit(endpoint)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError(f"VoxCPM2 endpoint must be a valid HTTP(S) URL: {endpoint}")
        super().__init__(
            sample_rate=SAMPLE_RATE,
            push_start_frame=True,
            push_stop_frames=True,
            settings=TTSSettings(model="voxcpm2", voice=voice or fallback_voice, language=None),
        )
        self.endpoint = endpoint
        self.fallback_voice = fallback_voice
        self.api_key = api_key
        self._http: aiohttp.ClientSession | None = None

    def can_generate_metrics(self) -> bool:
        return True

    async def cleanup(self) -> None:
        await super().cleanup()
        if self._http is not None:
            await self._http.close()
            self._http = None

    def _session(self) -> aiohttp.ClientSession:
        if self._http is None or self._http.closed:
            self._http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=60, sock_connect=10))
        return self._http

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame | None, None]:
        headers = {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}
        problem = "no audio returned"
        for _ in range(ATTEMPTS):
            spoke = False
            try:
                body = {
                    "model": "voxcpm2",
                    "voice": self._settings.voice,
                    "input": text,
                    "stream": True,
                    "response_format": "pcm",
                }
                async with self._session().post(self.endpoint, json=body, headers=headers) as response:
                    if response.status != 200:
                        problem = f"HTTP {response.status}: {(await response.read()).decode(errors='replace')[:300]}"
                        unknown_voice = response.status == 404 and "unknown voice" in problem.lower()
                        if unknown_voice and self._settings.voice != self.fallback_voice:
                            # A voice from another environment's database: speak with a shared one, not silence.
                            logger.warning("Unknown voice {}; using {} for this call", self._settings.voice, self.fallback_voice)
                            self._settings.voice = self.fallback_voice
                            continue
                        if response.status in {408, 429} or response.status >= 500:
                            continue
                        break
                    rate = int(response.headers.get("X-Sample-Rate") or SAMPLE_RATE)
                    odd = b""  # chunks can split a 16-bit sample
                    async for chunk in response.content.iter_any():
                        data = odd + chunk
                        whole = len(data) - len(data) % 2
                        odd = data[whole:]
                        if whole:
                            if not spoke:
                                await self.stop_ttfb_metrics()
                                await self.start_tts_usage_metrics(text)
                            spoke = True
                            yield TTSAudioRawFrame(data[:whole], rate, 1, context_id=context_id)
                    if spoke:
                        return
            except (aiohttp.ClientError, TimeoutError) as error:
                problem = f"{type(error).__name__}: {error}"
                if spoke:  # repeating would say the start of the sentence twice
                    break
        logger.error("VoxCPM2 failed: {}", problem)
        yield ErrorFrame(error=f"VoxCPM2 failed: {problem}")


def build_voice(voice: str = "") -> VoxCPM2Voice:
    """Same settings as tts/voxcpm2.py build_voxcpm2_tts."""
    web = os.getenv("WEB_URL", "http://localhost:3000").rstrip("/")
    endpoint = os.getenv("VOXCPM2_ENDPOINT") or os.getenv("TTS_SERVICE_URL") or f"{web}/api/tts/speech"
    if not endpoint.endswith(("/v1/audio/speech", "/api/tts/speech")):
        endpoint = f"{endpoint.rstrip('/')}/v1/audio/speech"
    chosen = voice or os.getenv("AGENT_VOICE_ID_OVERRIDE") or os.getenv("AGENT_DEFAULT_VOICE_ID") or ""
    return VoxCPM2Voice(
        endpoint=endpoint,
        voice=chosen.strip(),
        fallback_voice=(os.getenv("AGENT_FALLBACK_VOICE_ID") or DEFAULT_FALLBACK_VOICE).strip(),
        api_key=os.getenv("TTS_API_KEY") or os.getenv("TTS_SERVICE_KEY", ""),
    )
