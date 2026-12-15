# syntax=docker/dockerfile:1

ARG PYTHON_VERSION=3.13
FROM ghcr.io/astral-sh/uv:python${PYTHON_VERSION}-bookworm-slim AS base

ENV PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    PYTHONPATH=/app/src \
    XDG_CACHE_HOME=/app/.cache \
    HF_HOME=/app/.cache/huggingface \
    HF_HUB_CACHE=/app/.cache/huggingface/hub

FROM base AS build

WORKDIR /app

COPY pyproject.toml uv.lock ./
RUN mkdir -p src
RUN uv sync --locked --no-dev

COPY . .

# The turn model and Silero are baked in, so a call never waits for a download.
RUN uv run python -m calls.turn_model

FROM base

ARG UID=10001
RUN adduser \
    --disabled-password \
    --gecos "" \
    --home "/app" \
    --shell "/sbin/nologin" \
    --uid "${UID}" \
    appuser

WORKDIR /app

COPY --from=build --chown=appuser:appuser /app /app
# Owned by the app user, so a volume mounted here starts writable.
RUN mkdir -p /app/recordings && chown appuser:appuser /app/recordings

USER appuser

# WebRTC media uses UDP ports chosen per call: run with the host's network (see stack.yml).
EXPOSE 8080
CMD ["uv", "run", "--no-sync", "python", "-m", "calls"]
