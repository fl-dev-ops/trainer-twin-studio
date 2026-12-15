"""Langfuse traces of each call, through Pipecat's OpenTelemetry spans (conversation, turns, STT, brain, voice).

The same grouping as the LiveKit agent had: one Langfuse session per call, the learner as the user, and tags.
Off unless LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are set."""

from __future__ import annotations

import base64
import os
from typing import Any

from loguru import logger

from calls.settings import CallSettings

_provider = None


def start_tracing() -> bool:
    """Once per call process, before its call starts. Returns whether traces are sent."""
    global _provider
    if _provider is not None:
        return True
    base = os.getenv("LANGFUSE_BASE_URL", "").rstrip("/")
    public = os.getenv("LANGFUSE_PUBLIC_KEY", "").strip()
    secret = os.getenv("LANGFUSE_SECRET_KEY", "").strip()
    if not (base and public and secret):
        return False
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import SERVICE_NAME, Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    auth = base64.b64encode(f"{public}:{secret}".encode()).decode()
    environment = os.getenv("LANGFUSE_ENVIRONMENT", "production")
    provider = TracerProvider(
        resource=Resource.create({SERVICE_NAME: "trainertwin-calls", "langfuse.environment": environment})
    )
    provider.add_span_processor(
        BatchSpanProcessor(
            OTLPSpanExporter(
                endpoint=f"{base}/api/public/otel/v1/traces",
                headers={"Authorization": f"Basic {auth}", "x-langfuse-ingestion-version": "4"},
            )
        )
    )
    trace.set_tracer_provider(provider)
    _provider = provider
    logger.info("Langfuse tracing on (environment {})", environment)
    return True


def call_attributes(settings: CallSettings) -> dict[str, str | list[str]]:
    """Put on every span of the call."""
    attributes: dict[str, str | list[str]] = {"session.id": settings.session_id, "trainer.session_id": settings.session_id}
    for value, name in (
        (settings.user_id, "user.id"),
        (settings.org_id, "trainer.org.id"),
        (settings.agent_kind, "trainer.agent_kind"),
        (settings.agent_slug, "trainer.agent_slug"),
    ):
        if value.strip():
            attributes[name] = value.strip()
    tags = ["voice-agent", "pipecat"]
    environment = os.getenv("LANGFUSE_ENVIRONMENT", "").strip()
    if environment:
        tags.append(environment)
    attributes["langfuse.tags"] = tags
    return attributes


def record_start(settings: CallSettings, timing: dict[str, int]) -> None:
    """The call's start delay as its own span (calls.start_timing), beside the conversation's, when traces are on."""
    if _provider is None:
        return
    from opentelemetry import trace

    attributes: dict[str, Any] = {**call_attributes(settings)}
    attributes.update({f"start.{name}": value for name, value in timing.items()})
    trace.get_tracer("trainertwin.calls").start_span("call.start", attributes=attributes).end()


def flush_traces() -> None:
    """Before the call process exits: the last spans are still in the batch."""
    if _provider is not None:
        _provider.force_flush(timeout_millis=5_000)
