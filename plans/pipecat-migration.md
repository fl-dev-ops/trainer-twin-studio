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
- Done (2026-12-15): the heard part of an interrupted sentence is kept (estimated word times from the voice's audio
  length); a failed brain request is answered with "could you say that again?", and three in a row end the call as
  FAILED, as LiveKit's session closed after three; screen observer, reading the screen share only while a code or
  whiteboard question is shown, vision model through the OpenAI SDK; Langfuse traces from Pipecat's spans (conversation,
  turns, STT, brain, voice) with LiveKit's session, org and tag fields; `python -m calls` starts the server.
- LiveKit is gone from `agent/`: `agent.py`, `session.py`, `tools/`, `tts/`, `recording/` (egress was started by the web
  anyway), `telemetry.py`, `livekit.toml`, the LiveKit packages, and their tests. The web on this branch cannot place a
  call until phase 2. `scripts/shared_skills_voice_check.py` (LiveKit dispatch canary, see
  `plans/shared-skills-live-verification.md`) is removed too; `lab/caller.py` against a real server replaces it.
- Checked: a clean `uv sync --locked --no-dev` install (as the Dockerfile) has no LiveKit, downloads the turn model,
  refuses to start without its settings, and a full call through `python -m calls` reported and posted usage. The image
  itself was not built: no Docker on the Mac Mini.
- Live calls on the test page (2026-12-15): code in three parts out of order is joined right; a signed whiteboard result
  is accepted once and a replay refused; neither shows as a caption. Silence: nudge after 63 s, goodbye and end
  (ABANDONED) at 120 s. Every ending now sends `session-ended` with its status and reason, so the page can say why.
- Audio recording (2026-12-15), `agent/src/calls/recording.py`: Pipecat's own `AudioBufferProcessor` after the speaker,
  learner and agent mixed, written to disk every 5 s (memory flat at 236 MB through a 130 s call). A reloaded page
  continues the same file, with silence for the time away. At the end the server makes an AAC `.m4a` (24 kHz mono,
  48 kbps, about 200 KB a minute), checks its length, uploads to `{S3_BASE_PREFIX}/{orgId}/recordings/...` (the egress
  layout, so `orgOwnKey` accepts it), checks it in S3, then sends a second webhook with only `audio_s3_key` and
  `report.recordingStartedAt`, then deletes the local copy. The transcript is kept beside it: if the server dies, its
  next start sends the lost report (ABANDONED) and the recording. Tested against a stand-in S3 (moto) with refresh, a
  killed call process (lost at most the last 5 s), and a killed server. The file's 0:00 is its first sound; agent lines
  fall within 0.2 s of their place in the file, learner lines within about 1 s (a turn starts at its first word).
  On when a bucket is set; the test page never uploads to the real S3 (`LAB_S3_URL` for a stand-in).
- Left for later phases: the web must handle `session-ended` with status `failed`, send `userId` (Langfuse user) and the
  surface state as a call message, and show an audio player for `s3AudioKey` when there is no video; ICE servers for a real server (phase 5); specs still describe the LiveKit agent.

**One process per call, measured on the Mac Mini (2026-12-14).** The server itself uses about 70 MB and stays there after
10 calls. A waiting process uses about 210 MB, a call at most 245 MB in these short calls. Four calls at once all heard
the opening within 3.6 s; a fifth was refused. Killing one process left the other three talking, and the web still got
a report for it. A closed tab frees its place after 30 s. Stopping the server ends its calls and sends their reports.
If the server process itself is killed, reports of running calls are lost; phase 4 must cover that.

**Interrupted sentences (fixed 2026-12-15).** Pipecat wrote a sentence into the transcript only once it had played to the
end. The voice now gives estimated word times, so the heard part is kept. The voice streams about five times faster than
speech (6.7 s of audio in 1.4 s), so only a cut in the first second of a sentence can still lose that sentence.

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
- If the brain fails a request the learner now hears a short line (above). Deepgram reconnects by itself.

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

**Progress (2026-12-15).** LiveKit is gone from `web/` and `widgets/` (code and `package.json`).

- Server: `lib/voice.ts` reserves the call on the agent server (`VOICE_AGENT_URL`) and ends it on the server that has it
  (`voiceHost`, migration `20261215120000_voice_host`). The browser gets `participantToken` (the call token), `voiceUrl`
  (its offer address, `VOICE_AGENT_PUBLIC_URL`) and `iceServers` (`VOICE_ICE_SERVERS`, default a public STUN server).
  Whiteboard upload and evaluation check the call token against its hash (`voiceTokenHash`) and sign the identity the
  agent knows; `WHITEBOARD_EVALUATION_SIGNING_SECRET` is required. The webhook keeps only audio keys under the call's org.
- Client: `lib/voice-client.ts` is Pipecat's client over SmallWebRTC with our own mic/camera/screen manager (Daily's
  library is aliased to `lib/daily-stub.ts` in Next and the widget build), a ping before each message, captions from
  Pipecat's spoken progress, and `reconnecting` while the transport rejoins after a network drop. `lib/voice-call-react.tsx`
  has the hooks that replaced LiveKit's. The learner session, calibration/twin call and widget all use it. The intro
  video's sound goes into the call in the mic's place until the mic is on, so the recording has it.
- Agent: the call routes answer CORS for `CALL_ORIGINS` (default the WEB_URL's origin).
- Sizes: the widget bundle went from 817 KB to 423 KB.
- Checked in Chrome against the real agent (lab, fake mic from a recorded voice): connect 2.3 s, agent voice, states,
  word-by-word captions, per-turn transcript, the learner heard and transcribed, typed message, `session-ended` with its
  status; camera 1280x720 and a whole screen 1920x1080 reach the call; a second tab takes the call over
  (`session-moved`) and ends it. Widget browser tests 19/19; web unit 1407 pass (3 old failures: an assignment list and
  two needing copilot/ packages); the whole browser suite has 9 failures, none from this (missing local S3/TTS stand-ins,
  "role play has no characters" seed data, a countdown v2 turned off on 2026-11-26).
- The lab's brain currently fails: `chat/.env.local`'s AI Gateway key is rejected (to renew; not a Pipecat issue).
- Audio player (2026-12-15): the three session pages (studio session, role play report, twin session) play the audio
  recording when a call has no video (`components/sessions/recording-player.tsx`); key moments jump in it.
- Left: a full call from the web app's own pages (needs the web, its database and `chat/` running together, and a
  working AI Gateway key in `chat/.env.local`); `livekit*` names in old migrations and columns stay for older sessions.

## Phase 3: `chat/`

Expected: **no behaviour change.** I ran Pipecat's LLM service against a stand-in brain. It sent `session-start` and our
headers in a form the bridge already accepts, and an interruption cancelled the request both mid-reply and before the
reply had started.

Work: update LiveKit wording in comments and README, and add a test with Pipecat's exact request.

**Done (2026-12-15).** No behaviour change. `tests/agent/pipecat-contract.test.ts` sends the requests Pipecat's OpenAI
service really sends (captured from `BrainLLM`): the whole conversation every turn, our headers, `stream_options`. The
bridge sends eve only the newest message: the opening, the learner's words, the silence signal, with screen observer
notes. LiveKit is gone from `chat/`'s README and comments. 115 tests pass.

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
- The intro clip's sound: the page sends it in the mic's place until the mic is turned on (phase 2), so it is in the
  recording. The agent doesn't listen to the learner until its opening, which comes after the intro.

**Done when:** 20 test calls in a row, including a closed tab, a dropped network and a killed process, each leave a
complete transcript, a playable audio file within 1 s of the right length, usage and a report.

**Progress (2026-12-15).**

- Start delay: the page reports click to connected on its own clock (`call-timing`), the agent adds connected (and the
  opening's release) to its first word on its own (`calls/start_timing.py`): a `[voice-start]` log line, a `call.start`
  span in Langfuse, and `start-timing` to the page. The two clocks are never compared.
- Latency in Langfuse is Pipecat's own: each turn span has `turn.user_bot_latency_seconds`, and the STT, brain and
  voice spans their time to first byte.
- Usage: the web stores provider names as they come, so `pipecat` needs no change there.
- The gate: `agent/lab/soak.py` runs calls in turn (normal, closed tab, normal, dropped network, killed process)
  against the lab with `LAB_BRAIN=standin` (scripted brain: `chat/`'s gateway key is expired) and a stand-in S3, and
  checks each call's report, transcript times, audio length against the call and usage.
- **Gate passed: 20 of 20 calls** left a report with the right status (COMPLETED, ABANDONED for a closed tab after its
  30 s, FAILED for a killed process), a transcript with `spokenAt` on every line, usage, and an audio file within 1 s of
  the call (normal 0.1-0.2 s short; a dropped network 0.4-0.7 s long, its time away kept as silence; a closed tab
  exact). A killed process lost 4.6-5.0 s, its unsaved last chunk (`CHUNK_SECONDS=5`).
- Start delay in Chrome against the lab: click to connected 2.1 s, then 1.1 s to the first word (stand-in brain): 3.1 s.
  The agent counts its part from the page's `call-timing` (the page is "connected" only once the agent is ready, about
  1.9 s after the network connection; counting from that double-counted it).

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

### Follow-ups to circle back to

- **Renegotiation on the agent's late join (event-based room trial, 2026-12-16).** When the agent attaches to a
  learner connection that is already up, Pipecat's `SmallWebRTCConnection.connect()` asks the browser to renegotiate
  (a second offer/answer, so video restarts on a key frame). We use no camera video and read screen frames ourselves,
  so it is likely unneeded. It cost one session 1.3 s (it landed while the page turned the mic on, before the opening's
  release); in another it finished before the agent joined and cost nothing. Decision: leave it for now (Surya).
- **Public call start cap raised for testing (2026-12-16).** `PUBLIC_STARTS_PER_HOUR` 3 -> 50 in
  `web/lib/public-twin-sessions.ts` (Surya, while testing the widget). Above the org's 30 an hour, so the org cap
  decides. Decide before merging to `v2`: keep, restore 3, or make it a setting.
- **`v2` bug found while testing the widget (2026-12-16): public calls longer than 5 minutes fail.** Studio offers
  5-30 minutes, but the `session_owner_kind` check caps anonymous sessions at 300 s, so every widget/public start for
  a twin set longer returns 500. Fixed here by migration `20261216130000_public_call_length_from_settings`; it should
  go to `v2` as its own fix (production is likely affected now).
