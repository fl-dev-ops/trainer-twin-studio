# Plan: replace LiveKit with Pipecat

Status: phase 1 in progress, 2026-12-14. Branch `explore/pipecat`. Background: [livekit-inventory.md](livekit-inventory.md) (what
LiveKit does today) and [pipecat-findings.md](pipecat-findings.md) (measurements, video options).

## Goal

Voice calls run on Pipecat with no LiveKit code, in the learner session, calibration/twin call and website widget.
Everything a call produces today still arrives, with a complete **audio** recording. Video comes last.

Decided by Surya: full Pipecat, SmallWebRTC, audio first, video after everything else works.

Out of scope: prompts, the brain's models, VoxCPM2, and production. `v2` stays on LiveKit until the final gate passes.

## How a call will work

```
Browser ── POST /api/sessions ──▶ Web ── POST {agent}/calls (service secret, settings) ──▶ Agent server
        ◀── {url, token, ice} ───     ◀── accepted, or "full" ──                            │ starts one process
Browser ── POST {agent}/calls/{id}/offer (token, SDP) ──────────────────────────────────▶ │ for this call
        ◀═══ WebRTC, direct: audio, camera, screen, messages ═══════════════════════════▶ Call process
                                                                                            │ ── HTTP ──▶ chat/
                              Web ◀── usage every 10 s, webhook: transcript, audio ─────────┘
```

- **No rooms and no dispatch.** Web asks a specific agent server to take the call. A full server says so immediately.
- **One process per call,** with a memory limit, so one call cannot hurt another. We choose the server, the limit and how
  many processes are kept warm. This is the control we do not have now.
- **The browser talks to the agent directly.** Web gives it a short-lived token for that one call.

Why our own server: Pipecat's bundled runner is for development, by its own docs. Ours stays small (FastAPI plus
Pipecat's `SmallWebRTCRequestHandler`).

## What replaces what

Checked against `pipecat-ai` 1.18.0, `client-js` 1.19.0 and `small-webrtc-transport` 1.12.0.

| Today | Pipecat | Effort |
| --- | --- | --- |
| `AgentSession` | `Pipeline` + `PipelineWorker` | New file, same role |
| Deepgram plugin | `DeepgramFluxSTTService`, same `flux-general-en` | Ready-made |
| LLM plugin | `OpenAILLMService` with our URL and headers | Ready-made, **tested** |
| VoxCPM2 plugin | `TTSService` subclass | Port, including unknown-voice fallback |
| 200 ms sentence release | Our own step before TTS; Pipecat also holds the last sentence | Port |
| `TurnDetector` | Our own, on CPU: [pipecat-turn-detection.md](pipecat-turn-detection.md) | Built |
| Two-word interruption rule | `MinWordsUserTurnStartStrategy` | Ready-made |
| Silence nudge and cutoff | `user_idle_timeout` + `on_user_turn_idle` | Ready-made + our second timer |
| Mic off during opening | `MuteUntilFirstBotCompleteUserMuteStrategy` | Ready-made |
| Data packets | `sendClientMessage` / `send_server_message` | Same messages, new pipe |
| `lk.chat` | `sendText` | Ready-made |
| Transcript | `on_user_turn_stopped`, `on_assistant_turn_stopped`, with times | Our collector |
| Recording | `AudioBufferProcessor` | Ready-made + our storage |
| Traces | Pipecat's OpenTelemetry, to the same Langfuse | Span names change |
| React hooks | `@pipecat-ai/client-react` | Ready-made for most |

## Phase 1: `agent/`

1. **Call server:** `POST /calls` (service secret), `POST|PATCH /calls/{id}/offer` (call token), `POST /calls/{id}/end`,
   `GET /health` with free capacity.
2. **Pipeline:** STT → turn handling → brain → sentence release → VoxCPM2 → speaker, with the recorder after the speaker.
3. **Call rules, ported one for one:** held opening and 60 s release, buffered input, deadline goodbye, silence nudge and
   goodbye, end-call, 30 s grace when the learner drops, anonymous limits, persona name.
4. **Messages:** answers, code chunks, signed whiteboard result, screen state.
5. **Screen observer:** take frames from the screen track; replace LiveKit's LLM classes with the OpenAI SDK.
6. **Remove** LiveKit packages, `recording/egress.py`, unused `tools/`, `livekit.toml`.

**Progress (2026-12-14).** A conversation works from the test page with the real `chat/`, Deepgram and VoxCPM2. Code:
`agent/src/calls/`; test page and simulated caller: `agent/lab/`. Run it with `cd agent && uv run python lab/lab.py`.

- Done: call server with tokens and a limit, pipeline, held opening, typed messages, interruptions, goodbye on time limit
  and silence, hang-up by learner or brain, transcript, latency line, voice fallback.
- Done: one process per call with a memory limit (`MAX_CALL_MEMORY_MB`, default 1024), one process kept ready, rejoin
  within 30 s, code/choice/whiteboard answers, usage every 10 s, end-of-call webhook with retries.
- Left: the interrupted sentence in the transcript (below), and the screen observer, built with the web's screen share.
  LiveKit leaves `agent/` after `web/` has moved. Silence rules and whiteboard/code answers have unit tests only.

**One process per call, measured on the Mac Mini (2026-12-14).** The server itself uses about 70 MB and stays there after
10 calls. A waiting process uses about 210 MB, a call at most 245 MB in these short calls. Four calls at once all heard
the opening within 3.6 s; a fifth was refused. Killing one process left the other three talking, and the web still got
a report for it. A closed tab frees its place after 30 s. Stopping the server ends its calls and sends their reports.
If the server process itself is killed, reports of running calls are lost; phase 4 must cover that.

**Interrupted sentences.** Pipecat writes a sentence into the transcript once it has been played to the end, so a sentence
the learner cuts off is missing. LiveKit keeps the part that was heard. Fix before the gate.

Laptop, scripted caller, one role play, 16 turns. The LiveKit column is the 30-day laptop median from Langfuse, real calls
with other content, so it is a guide and not a fair test:

| Median | LiveKit, laptop | Pipecat, laptop |
| --- | --- | --- |
| Finished speaking | 0.95 s | 0.85 s |
| Brain, first words | 3.02 s | 1.62 s (not due to Pipecat) |
| Voice, first audio | 0.46 s | 0.66 s |
| Total | 4.65 s | 3.59 s |

Interruptions: "mm-hm" did not stop the agent in 3 of 3 tries. A real interruption stopped it in 1.1-1.5 s (4 tries).

Learned:

- Pipecat sets aside a browser message when its last keep-alive ping is over 3 s old, and may never deliver it. Our
  client must send a ping right before each message (the test page does).
- The opening is slow because of `chat/`, not LiveKit. Production, 114 calls: about 6 s pass before the first model call
  (later turns 0.8 s). (1) `/internal/sessions` (`chat/agent/channels/openai-compat.ts`) says "ready" but creates nothing;
  eve's `from(sessionId).create()` would do the setup (about 2.7 s) while the learner still waits. (2) The first turn makes
  six studio lookups one after another, four of them the same `getSessionContext` (about 2.2 s). Not fixed: Surya chose to
  leave it for now. It would help LiveKit calls too.
- If the brain fails a request, or Deepgram's connection stalls, the learner hears nothing. Decide on a spoken line
  before production.

**Done when:** a full conversation works from a bare test page against the real `chat/`, and the ported tests pass.

## Phase 2: `web/` and `widgets/`

1. **Server:** `lib/voice.ts` replaces `lib/livekit.ts` (start a call, end a call). `session-activation`, `session-close`,
   public calls and the workflows use it.
2. **Database:** add `voiceHost` (which agent server has the call). Keep the LiveKit columns so old sessions still open.
   A refreshed page needs its call token again: `POST /calls` with the same session returns the same one. The page must
   handle `session-moved` (the call was opened in another tab).
3. **Logins that used the LiveKit token:** whiteboard upload and evaluation check the browser session token instead, and
   `WHITEBOARD_EVALUATION_SIGNING_SECRET` becomes required.
4. **One shared call client** for all three screens: connect, mic, camera, screen, captions, agent state, messages. Today
   each screen has its own connection code.
5. **Our own media manager.** The SDK's default one, the only one with camera and screen share, runs on Daily's library,
   which loads a further script when used. We pass in a small one built on the browser's own mic, camera and screen
   APIs. It also covers device choice, whole-screen checks and the Safari mic restart.
6. Move the learner session first, then calibration/twin call, then the widget. Rename `livekit-workspaces.tsx`; its
   HTTP polling does not change.

**Done when:** all three screens complete a call and `livekit` is gone from both `package.json` files.

## Phase 3: `chat/`

Expected: **no behaviour change.** I ran Pipecat's LLM service against a stand-in brain. It sent `session-start` and our
headers in a form the bridge already accepts, and an interruption cancelled the request both mid-reply and before the
reply had started.

Work: update LiveKit wording in comments and README, and add a test with Pipecat's exact request.

## Phase 4: everything a call leaves behind

| Output | Today | After |
| --- | --- | --- |
| Transcript | Webhook, with `spokenAt` | Same fields |
| End status | Webhook | Same, sent before slow work such as the audio upload |
| Audio | Inside the video only | Own file in S3, via the existing `audio_s3_key` |
| Recording start | Asked from LiveKit | Sent by the agent |
| Usage | `/api/internal/usage` | Same; connected time has provider `pipecat` |
| Latency | Log line only | Same line, plus Langfuse |
| Start delay | Not measured | Traced from click to first word |

**Audio recording that does not lose calls**

- Write to disk every few seconds. Pipecat otherwise keeps the whole call in memory (about 170 MB for 30 minutes).
- At the end: compress, upload, check it is in S3, then delete the local copy. Retry on failure.
- On restart, the server uploads anything a crash left behind.
- Session pages only have a video player today. Show an audio player when there is no video.
- The intro clip's sound is **not** in this recording: SmallWebRTC accepts one audio track. Solve it with video.

**Done when:** 20 test calls in a row, including a closed tab, a dropped network and a killed process, each leave a
complete transcript, a playable audio file within 1 s of the right length, usage and a report.

## Phase 5: run it on a real server

- Pipecat server on Dokploy with HTTPS and open UDP ports. The WebRTC library picks random ports, so it needs host
  networking.
- A TURN relay (coturn), for learners whose network blocks direct calls.
- Deploys must let live calls finish; today's 30 s stop period would cut them.
- Test from office Wi-Fi, mobile data, Safari, iPhone and a strict firewall.

## Gate before replacing LiveKit

| Measure | LiveKit today | Needed |
| --- | --- | --- |
| Learner stops → voice starts, median | 3.40 s | No worse; target 3.0 s |
| Same, 90th percentile | 6.72 s | No worse |
| Deciding the learner finished, median | 1.20 s | Below 1.0 s without cutting people off |
| Call close → webhook done, median | 4.72 s | Below 1.5 s |
| Complete transcript and audio | — | 20 of 20 |

## Phase 6: video

With real numbers in hand, choose between our own recorder on SmallWebRTC and Daily. **LiveKit cannot be switched off in
production before this,** because 1080p video is required.

## Risks

1. **Interruptions may feel worse.** LiveKit's model tells "mm-hm" from a real interruption and resumes after a false
   one. Pipecat's two-word rule is simpler. Test early, in phase 1.
2. **Background voices.** Krisp BVC comes with LiveKit Cloud. Pipecat has free RNNoise, which reduces noise but not
   other people talking; Krisp needs its own licence.
3. **Page refresh.** Works: a refreshed page gets a new pipeline in the same call, with one transcript. The audio recording
   must be joined too (phase 4).
4. **Distance.** LiveKit has servers worldwide; we will have one location.
5. **Operations.** Crashes, capacity, TURN and deploys become ours.

## Needed from Surya

- Before phase 5: a server (region, CPU, memory) and a domain for the agent.
- Before production: the demo site must change too, because `/api/v1/sessions` returns LiveKit connection details.
