# TrainerTwin Chat Agent — the conversational brain

An eve agent that IS the interview trainer's brain: persona-faithful conversation
logic, style retrieval, workspace tools, and session grounding live here. Transports
(the Pipecat voice agent, chat UIs) are thin shells that relay messages and execute workspace
tool calls on the learner's screen.

## Architecture

```text
┌──────────────────┐   OpenAI chat-completions    ┌──────────────────────────┐
│ Pipecat voice     │ ──POST /v1/chat/completions──▶│  THIS eve agent (brain)  │
│ agent (python)    │ ◀─ SSE: text + tool_calls ─── │  move → style → speak    │
│ the page executes │                               │                          │
│ workspace tools   │                               │ tools/search_style       │
└──────────────────┘                               │ tools/search_knowledge   │
                                                    │ tools/* (workspace, fwd) │
        ┌──────────── studio (web) ────────────────┴──────────────────────────┐
        │ /api/copilot/studio: readSpec, searchStyleEpisodes, searchKnowledge │
        └─────────────────────────────────────────────────────────────────────┘
```

- **The brain owns the conversation**: durable eve sessions hold the full history,
  session grounding (scenario objective, phases, persona) is resolved at session start
  from the studio specs (`agent/instructions/session-spec.ts`), and every turn follows
  move → style retrieval → single styled generation.
- **Transports own execution**: workspace tools (`surface`, `finish_session`, canvas,
  editor, presentation, `workspace_request`) are declared here with exact names/schemas
  but executed by the learner's page (the web polls them as workspace commands). Internal tools
  (`search_style`, `search_knowledge`) execute inside eve, calling the web studio.
- **Contract**: the brain answers like an OpenAI streaming chat-completions endpoint —
  text deltas, `tool_calls` for transport tools, a usage chunk at the end.

## The `/v1/chat/completions` bridge (`agent/channels/openai-compat.ts`)

Accepts an OpenAI chat-completions request and maps it onto a durable eve session:

- Send `x-trainertwin-session-id` on every turn to keep the same durable session and
  its history. Callers send only the latest message.
- `role: "tool"` messages are forwarded as `[TOOL RESULT]` user messages.
- `"session-start"` maps to `[OPENING]` (generate the session opening).
- The voice agent (Pipecat's OpenAI service) sends the whole conversation on every turn; only the newest learner
  message, `session-start` or the silence signal counts, with any `[SCREEN OBSERVER NOTE]` since the last turn
  (`tests/agent/pipecat-contract.test.ts` holds its exact requests).
- Auth: `Basic base64(orgId:COPILOT_SERVICE_SECRET)` (same as the eve channel).
- A stream can fail after HTTP 200. An SSE `error` with code `chat_turn_failed`
  means the reply did not complete, even if some text already arrived. `[DONE]`
  marks the end of the stream, not success.
- Scenario/persona grounding: `x-trainertwin-agent-slug` + `x-trainertwin-persona-slug`
  headers (case-sensitive slugs, e.g. `Vasanth`).

```bash
SECRET=...; ORG=...; curl -N -X POST http://localhost:2001/v1/chat/completions \
  -H "Authorization: Basic $(printf "%s:%s" "$ORG" "$SECRET" | base64)" \
  -H "content-type: application/json" \
  -H "x-trainertwin-agent-slug: impact-quantification" \
  -H "x-trainertwin-persona-slug: Vasanth" \
  -H "x-trainertwin-session-id: <web-session-id>" \
  -d '{"messages":[{"role":"user","content":"session-start"}]}'
```

## Env

- `AI_GATEWAY_API_KEY` — the speaking model (Gemini on Vertex AI through the Vercel AI Gateway) and embeddings
- `CEREBRAS_API_KEY` — the decision model (Qwen on Cerebras: the twin-lines query before each turn). Both models are locked in `agent/lib/models.ts`
- `COPILOT_SERVICE_SECRET` — authenticates to the web studio
- `STUDIO_URL` — web origin (default `http://localhost:3000`)
- `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` — export Eve agent,
  generation, usage, cost, and tool traces to Langfuse, grouped by TrainerTwin session.
  Private interview prompt and response bodies are not exported.

## Run

```bash
bun install && bunx eve dev   # http://localhost:2001
bunx tsc --noEmit             # typecheck
bun test                      # deterministic checks, no running web app needed
bun scripts/check-text-roleplay.ts  # live model, synthetic studio, no voice call
```

## What lives where

| Path | Role |
|---|---|
| `agent/agent.ts` | model wiring (OpenRouter) + session limits |
| `agent/instrumentation.ts` | Eve OpenTelemetry export to Langfuse |
| `prompts/platform.md`, `prompts/twin*.md` (via `agent/instructions/session-spec.ts`) | platform rules and the twin contract; role plays: `agent/lib/roleplay.ts` |
| `agent/instructions/session-spec.ts` | dynamic per-session grounding from studio specs |
| `agent/tools/search_knowledge.ts` | domain references for factual grounding (studio; role plays with Knowledge search on) |
| `agent/tools/*.ts` (others) | transport-executed workspace tools (forwarded via bridge) |
| `agent/lib/brain.ts` | spec loading + session-spec formatting |
| `agent/lib/studio.ts` | studio HTTP bridge (auth + org principal) |
| `agent/lib/workspace-tools.ts` | factory for transport-executed tool declarations |
| `agent/lib/auth.ts` | shared studio principal parser (Basic org:secret) |
| `agent/channels/eve.ts` | eve HTTP channel auth (studio principal + local dev) |
| `agent/channels/openai-compat.ts` | OpenAI-compatible bridge for transports |

## The voice agent

- The Pipecat voice agent (`agent/src/calls/`) calls this brain at its `LLM_BASE_URL`, with the `x-trainertwin-*`
  headers and the runtime token. An interruption closes its request, which cancels the eve turn.
- Workspace tool results executed by the browser come back through the normal
  chat-completions `role: "tool"` round trip.
