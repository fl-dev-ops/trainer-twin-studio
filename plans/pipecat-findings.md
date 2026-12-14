# Full Pipecat: measurements and recording options

Status: research, 2026-12-14. Follows [livekit-inventory.md](livekit-inventory.md). Nothing has been built or tested on
Pipecat yet. Decided by Surya: full Pipecat, SmallWebRTC, audio first and video last. Plan:
[pipecat-migration.md](pipecat-migration.md).

## What was measured

Langfuse, 30 days to 2026-12-12, agent name `intervoo-agent`: 120 calls, 405 minutes, at most 2 at once. Only traced
calls count: `agent/stack.yml` leaves Langfuse keys empty by default, so a Dokploy worker may be missing. Traces do not
show which host ran a call.

### Reply time: learner stops → agent's voice starts

| Part | Median | 90th percentile | Would Pipecat change it? |
| --- | --- | --- | --- |
| Deciding the learner has finished | 1.20 s | 1.34 s | Yes: different turn detection, to be tested |
| Brain (`chat/`) first words | 1.84 s | 7.13 s | No |
| Voice (VoxCPM2) first audio | 0.42 s | 0.74 s | No |
| **Measured end to end** | **3.40 s** | **6.72 s** | |

- 54% of turns wait 1.15 s or more: they reach the 1.2 s `max_delay` in `agent/src/session.py`.
- First model call, all traced chat traffic (not voice only, so a hint and not a fair test): `deepseek-v4.1-flash-1017`
  0.96 s median, `gemini-3.8-flash` 2.53 s. These are whole-call times, not first token.

### Start and end

| Step | Median | 90th percentile |
| --- | --- | --- |
| Agent connects to the room | 0.35 s | 0.50 s |
| Session close begins → our end handler (with the webhook) done | 4.72 s | 5.49 s |
| … → job fully gone (after LiveKit's own upload) | 7.49 s | 9.66 s |

Within the 4.7 s: the LiveKit session close takes 2.0 s almost every time, then our handler takes 2.7 s.

Not measured: web request → dispatch → job start, and end → finished report. The web app does not trace them. For 8
calls matched with LiveKit's records, the agent job started about 0.15 s before the recording.

## Video recording with Pipecat

Pipecat has no built-in video recorder. Its recording guide covers audio only (`AudioBufferProcessor`) and otherwise says
to use the transport provider's recording. So the choice of transport decides the recording.

| | Daily transport | SmallWebRTC + our own recorder |
| --- | --- | --- |
| 1080p30 MP4 with screen, tiles, mixed audio | Built in; the default layout puts the screen share large with cameras beside it | We build it: receive, lay out, encode, upload |
| Our S3 bucket | Yes, any region, versioning must be on | Yes, our code |
| Ready signal | `recording.ready-to-download` webhook | Our code |
| Inputs | Normal rooms | One browser per agent. Separate mic, camera and screen tracks; one audio input, so intro audio needs another route |
| Network | Daily's | We run TURN servers |
| Vendor | Daily (they make Pipecat) | None |
| Limit | 3 hours per recording | CPU: live 1080p encoding for every call, on the same machine or a separate one |

Not found: how long after a call Daily's file is ready. Measure it in the prototype.

## Cost per month, list prices

Excludes Deepgram, LLM, VoxCPM2 and our own servers, which apply either way. Every minute is assumed recorded.

| Call minutes | LiveKit Ship | Daily, agent on our server | Daily + Pipecat Cloud (`agent-1x`) |
| --- | --- | --- | --- |
| 400 | $50 | $9 | $13 |
| 2,000 | $78 | $43 | $63 |
| 5,000 | $138 | $107 | $157 |

- LiveKit: $50, with 5,000 agent minutes and 600 recording minutes included, then $0.02 per recorded minute.
- Daily: $0.01349 recording + 2 participants × $0.004. Its 10,000 free participant-minutes are **not** deducted.
- Pipecat Cloud: $0.01 per minute at 0.5 vCPU / 1 GB. Whether that size is enough is untested.

## Control over sessions

Self-hosted Pipecat has no dispatcher: we write the part that starts a process per call, so we choose the machine, the
memory limit and the warm pool. We also own crashes, draining on deploy, and capacity.

## Sources

- https://docs.pipecat.ai/pipecat/fundamentals/recording-audio.md
- https://docs.pipecat.ai/api-reference/server/services/transport/small-webrtc.md
- https://docs.pipecat.ai/pipecat/deployment/running-bots-in-production.md
- https://docs.daily.co/docs/guides/features/recording/index.md and `custom-s3-storage.md` beside it
- https://www.daily.co/pricing/video-sdk/ and https://www.daily.co/pricing/pipecat-cloud/
- https://livekit.com/pricing.md
