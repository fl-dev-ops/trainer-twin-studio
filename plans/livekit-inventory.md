# LiveKit inventory

Status: as-is record, 2026-12-14, from `origin/v2` at `3dd1528e`. Branch `explore/pipecat`.

What LiveKit does for us today, where, and what we rely on. This is step 1 of exploring Pipecat. It describes only; it
does not compare or recommend. Read from source and from the installed `livekit-agents` 1.8.11; no live call was run.

## In short

"LiveKit" here is four separate things. Each could be kept or replaced on its own.

| Layer | What it is | What it does for us |
| --- | --- | --- |
| **A. Media server** | LiveKit Cloud | Rooms, participants, tokens, audio/video transport, data messages, recording |
| **B. Agent framework** | `livekit-agents` (Python) | Runs STT → LLM → TTS, decides turns and interruptions, keeps the transcript, reports usage |
| **C. Agent hosting** | Dispatch + LiveKit Cloud agents | Starts one agent job per call, scales and drains workers |
| **D. Browser SDK** | `livekit-client`, `@livekit/components-react` | Connect, mic/camera/screen share, playback, captions, agent state |

Not LiveKit, and so unaffected by a swap:

- **The brain.** Prompts, memory, retrieval and tools are in `chat/`, behind `POST /v1/chat/completions`.
- **Workspace commands** (open editor, highlight, hang up). These are HTTP: the brain queues them, the browser polls
  every 500 ms. `web/lib/livekit-workspaces.tsx` is named after LiveKit but uses it only in `requestAgentExit`.
- **STT and TTS engines.** Deepgram, and our own VoxCPM2 service. LiveKit only supplies the adapters' interface.
- **Sessions, credits, reports.** Ours, in `web/`. They only store LiveKit ids.

## One call, start to end

```
Browser                    Web (Next.js)                 LiveKit Cloud            Agent (Python)        chat/
  │ POST /api/sessions ───────▶ │ create room ────────────────▶ │
  │                             │ dispatch agent ─────────────▶ │ ── start job ───────▶ │
  │                             │ start recording ────────────▶ │ (→ MP4 in S3)         │
  │ ◀── participant token ───── │                               │                       │
  │ connect(token) ─────────────────────────────────────────── ▶│ ◀──── join room ───── │
  │ "begin-opening" ───────────────────────────────────────────▶│ ────────────────────▶ │
  │ mic audio ─────────────────────────────────────────────────▶│ ─────▶ STT → turn ──▶ │ ── HTTP ──▶ │
  │ ◀── voice, captions, agent state ────────────────────────── │ ◀────────── TTS ───── │ ◀── SSE ─── │
  │ ◀──────── workspace commands, by HTTP polling (not LiveKit) ─────────────────────────────────────│
  │                             │ ◀──── webhook: transcript, status ─────────────────── │
  │                             │ stop recording, delete room ─▶│                       │
```

## A. Media server

All server calls are in `web/lib/livekit.ts`, except where the agent deletes its own room.

| Job | How we use it | Where |
| --- | --- | --- |
| Room | Room name = session id. Empty timeout 10 min, departure timeout 30 s. | `livekit.ts:105` |
| Call settings | Room metadata: voice, `ends_at`, agent kind, persona name, `hold_opening`, `anonymous`. Everyone in the room can read it. | `livekit.ts:90` |
| Agent secret | Runtime token travels only in dispatch metadata, never in room metadata. | `livekit.ts:103` |
| Access | JWT per learner, identity `user-<id>`. Anonymous callers: mic only, expires at the deadline. | `livekit.ts:138` |
| Recording | Room composite egress: one 1080p30 MP4 with screen share, tiles and mixed audio, written to S3 by LiveKit. | `livekit.ts:45,128` |
| Recording start time | Asked from LiveKit, so report moments line up with the video. | `livekit.ts:180`, `api/sessions/webhook/route.ts:83` |
| Closing | Stop egress, delete dispatch, delete room. Retried by the end workflows. | `livekit.ts:157`, `lib/session-close.ts` |
| Ending by deletion | The agent deletes the room to end a call on deadline, silence or an empty room. | `agent.py:460,715,747,833` |
| One tab per learner | Joining twice with one identity disconnects the first tab; the client treats that as "moved", not "ended". | `session-view.tsx:955` |
| Media routing | The agent subscribes to the screen share only while a code/whiteboard question is open. | `screen_feedback/runtime.py:158` |

### Messages carried by the room

Data packets are JSON, sent reliably. Types are our own; LiveKit is only the pipe.

| Direction | Message | Purpose |
| --- | --- | --- |
| Browser → agent | `begin-opening` | Countdown or intro is over; the agent may speak |
| Browser → agent | `end-call` | Finish the goodbye, then leave |
| Browser → agent | `mcq-submission`, `code-submission` (10,000-character chunks) | Answers, turned into a user turn |
| Browser → agent | `whiteboard-evaluation` | Signed assessment, checked by the agent |
| Browser → agent | `candidate_surface_state` (topic `candidate.surface_state`) | Which question is on screen; drives the screen observer |
| Browser → agent | text stream on `lk.chat` | Typed messages. Handled by LiveKit's RoomIO, not our code |
| Agent → browser | `session-ended` | Goodbye finished |
| Agent → browser | `whiteboard_answer_status`, `screen_feedback_highlight` | Acknowledge a drawing; highlight code lines |
| Agent → browser | transcription events | Captions for both speakers. Published by LiveKit |
| Agent → browser | attribute `lk.agent.state` | listening / thinking / speaking. Published by LiveKit |

## B. Agent framework

`agent/src/session.py` configures it; `agent/src/agent.py` drives it.

| Job | How we use it | Where |
| --- | --- | --- |
| Pipeline | `AgentSession` streams STT → LLM → TTS and plays the result. | `session.py:56` |
| STT | Deepgram `flux-general-en` through LiveKit's plugin, with our Deepgram key. | `session.py:39` |
| LLM | LiveKit's OpenAI plugin pointed at `chat/`. 60 s timeout, 3 retries. No tools in the agent. | `session.py:47` |
| TTS | Our VoxCPM2 adapter, a LiveKit `TTS` subclass. | `tts/voxcpm2.py` |
| Sentence splitting | LiveKit's splitter, subclassed to release a finished sentence after 200 ms. | `tts/sentence_flush.py` |
| Turn end | LiveKit `TurnDetector` `v1-mini` (runs locally), dynamic 0.6–1.2 s wait, 90 s turn cap. | `session.py:70` |
| Voice activity | Silero, on by default. We never configure it. | SDK default |
| Interruption | `adaptive`: a LiveKit model tells real interruptions from "mm-hm". Min 0.5 s and 2 words; resumes after a false one. | `session.py:77` |
| Cancelling the brain | An interruption aborts the HTTP request, which cancels the brain's turn. | `chat/agent/channels/openai-compat.ts` |
| Noise cancellation | Krisp BVC on the learner's mic. | `agent.py:762` |
| Speaking on demand | `say()` for fixed goodbyes, `generate_reply()` for opening, nudge and submissions, `wait_for_playout()` before leaving. | `agent.py:228,242,266,447,480` |
| Silence | `user_state_changed` to `away` after 60 s → nudge; 60 s more → goodbye and end. | `agent.py:233,247` |
| Mic gate | Input audio off while the opening plays and while ending. | `agent.py:183,418,771` |
| Transcript | `session.history` at the end, with the time each line was spoken. Sent to the web by webhook. | `agent.py:805` |
| Usage | STT seconds, TTS characters and seconds from LiveKit; connected time from room join/leave events. | `usage.py` |
| Latency | Per-turn metrics on each message (end-of-turn, LLM first token, TTS first byte, end to end). | `agent.py:297` |
| Tracing | LiveKit's OpenTelemetry spans, exported to Langfuse. | `telemetry.py` |
| Screen observer | Reads screen-share frames from the room and calls a vision model through LiveKit's LLM classes. | `screen_feedback/` |

### Two transcripts exist

1. **Agent's** (`session.history`): has timings. Final for twins and new role plays; replaces the browser's.
2. **Browser's** (from caption events): sent on finalize, so it can be partial. For v1 scenarios,
   whichever of the two is saved first is kept (`web/lib/interview-sessions.ts:42`).

## C. Agent hosting

- `agents.AgentServer` registers under `AGENT_NAME`. Web dispatches that name to a room, and LiveKit starts a job.
- The framework gives us one process per call, warm idle processes, load limits, draining and shutdown callbacks.
- It runs on LiveKit Cloud: `agent/livekit.toml`, and `lk agent deploy` in the November release runbook (on
  `feat/public-twin-voice`). It also runs on Dokploy (`plans/phase1-release.md`; confirmed by Surya, 2026-12-14).

## D. Browser

Three separate call screens, each with its own connection code:

| Screen | File | LiveKit parts used |
| --- | --- | --- |
| Learner session | `web/components/session-view.tsx` and `components/session/*` | Everything: mic, camera, whole-screen share, device choice, captions, data, intro audio published as its own track so the recording hears it |
| Calibration and twin call | `web/components/calibration/calibration-call.tsx`, `call-waves.tsx` | Mic, captions, data, agent state, volume meters, restarting a mic Safari paused |
| Website widget | `widgets/src/widget.ts` (built to `web/public/widgets/voice-v1.js`) | Plain `livekit-client`, no React: mic, captions, agent state, reconnect state, volume meters |

React hooks used: `useVoiceAssistant`, `useTrackToggle`, `useStartAudio`, `useLocalParticipant`, `useIsSpeaking`,
`useConnectionState`. Components: `RoomAudioRenderer`, `VideoTrack`, `RoomContext`. The visible UI is ours.

Also from the SDK, without code of ours: reconnecting after a network drop, echo cancellation settings, autoplay unlock.

**Fourth client, outside this repo:** `POST /api/v1/sessions` returns a LiveKit URL and token, used by the demo site.

## Less obvious dependencies

1. **Two features need LiveKit Cloud**, not just the open-source server: BVC noise cancellation, and adaptive
   interruption (a LiveKit inference service; falls back to plain voice activity if it fails).
2. **The learner's LiveKit token is also a web login.** Whiteboard upload and evaluation verify it
   (`web/lib/whiteboard-submission.ts:61`), and `LIVEKIT_API_SECRET` is the fallback signing key (`agent.py:532`).
3. **Database:** `livekitRoom`, `livekitDispatchId`, `videoEgressId`, `audioEgressId` on the session; usage rows with
   provider `livekit`, metric `connected_seconds`.
4. **The brain recognises agent-made messages**: `session-start`, the inactivity signal and submission prefixes, whatever
   role they arrive in (`openai-compat.ts`). Any replacement agent must send the same ones.
5. **Deadlines are enforced twice:** by the agent, and for public calls by a web workflow that closes the room
   (`web/workflows/steps/public-call-deadline.ts`).
6. **Tests** fake LiveKit in `web/tests`, `web/e2e` and `widgets/`, with an optional local `livekit-server --dev` run.

## Leftovers, not real dependencies

- `agent/src/recording/egress.py`: never called. The web starts recordings.
- `agent/src/tools/*`: room-RPC tools, never registered (`build_interview_tools` returns nothing).
- `web/lib/pipecat-workspaces.tsx`: re-exports the LiveKit file; nothing imports it.
- `interview_question_started` handling in `session-view.tsx`: nothing in `agent/` or `chat/` sends it.
- `chat-message` packets: the agent still accepts them, but every client types over `lk.chat`.
- `audioEgressId`: read, but current activation never writes it.

## We have used Pipecat before

The agent ran on Pipecat until `63b65d80` (2026-09-10). The old code is readable with
`git show 63b65d80^:agent/bot.py`. It used a direct browser-to-agent WebRTC connection (SmallWebRTC, no room server),
Silero and Smart Turn v3, Sarvam or AssemblyAI STT, Sarvam TTS, and an audio-only WAV recording.

The commit does not say why we moved. **To answer before comparing:** what was wrong with it then?

## Decisions and open points

Answered by Surya, 2026-12-14:

- **Goals:** lower cost, better control, faster performance.
- **The 1080p composite recording is required.** Any replacement must produce it.
- **The agent runs on both LiveKit Cloud and Dokploy.**

Still open:

1. Why did we move from Pipecat to LiveKit in September?
2. Do both deployments use the same LiveKit project and `AGENT_NAME`? If so, either one can receive any call, so they
   must run the same version, and latency has to be measured per deployment.
3. Baseline: cost per call minute by vendor, and latency per turn. The agent logs `[voice-latency]`; nothing collects it.
