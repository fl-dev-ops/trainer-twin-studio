# Spike: role play → coach debrief in the same call

At the end of a role play the client (persona) says goodbye and leaves the call, and the trainer's twin joins the same
LiveKit room and debriefs the learner. This folder is a **test rig**, not the feature: the web app is replaced by a
stub with a made-up scenario (Daniel Brooks, a dental clinic manager; Maya Cole, the coach). The build plan is
[`plans/roleplay-debrief-handoff.md`](../../plans/roleplay-debrief-handoff.md).

Two ways were compared:

- **A** — one voice agent changes voice and the chat bridge moves to a second conversation.
- **B** — the persona agent leaves and a second agent (the twin) is dispatched into the room. **B was picked**; the
  try-it page only does B.

## Try it yourself (B)

You need: this repo set up (`./setup.sh`: `agent/.venv`, `chat` and `web` node modules), and the dev keys in
`web/.env`, `copilot/.env` and `agent/.env` (LiveKit, Deepgram, TTS, the model). Calls use those dev accounts, so
they cost a little. Nothing touches the web app's database.

```bash
spikes/debrief-handoff/try.sh
```

Then open **http://localhost:3390** (Chrome or Safari, headphones if you can) and:

1. **Start call** and allow the microphone. Daniel speaks first.
2. You are **Sam from Brightdesk**, selling scheduling software to the clinic. Sell however you like.
3. Say goodbye to finish (Daniel hangs up), or press **End role play**.
4. Daniel leaves, Maya joins and debriefs you. Tell her you're done and confirm; she ends the call.

Also worth trying:

- **Pretend the coach can't join**: Daniel waits 5s for her, then the call simply ends (where the real app would show
  the report).
- Keep talking while Daniel is saying goodbye.
- Ask Maya "were you Daniel?" or who said what in the call.

Ctrl-C stops everything. Logs and per-call events are in `spikes/debrief-handoff/out/` (`try.log` has the handoff
timings: `silenceMs` is Daniel leaving → Maya speaking).

**Testing from another machine:** the browser only allows the microphone on `localhost` or https, so tunnel the
page: `ssh -N -L 3390:localhost:3390 <you>@<this-machine>` and open http://localhost:3390 there.

## What it runs

| Piece | What | Where |
|---|---|---|
| chat (eve) on :2390 | the real chat service, with the spike's `twin-debrief` mode | `chat/` |
| voice worker | the real `agent/src/agent.py`, registered as `spike-debrief-handoff-<your user>` so testers never get each other's calls | `agent/` |
| page + stub web app on :3390 | serves the page, creates rooms, dispatches Daniel and Maya, answers the chat service's studio calls (session context, live transcript) | `try_b.py`, `try_b.html` |

The browser does the handoff, as the real call screen would: it asks for the twin, waits until she is in the room,
tells Daniel to leave (`end-call`), then releases Maya's opening (`begin-opening`).

Only for testing: the worker's CPU limit is lifted (one laptop runs everything), and Langfuse is off.

## Scripted A/B runs

`run.py` plays a simulated learner (recorded TTS lines) through the same calls and writes timings, transcripts and
audio per call:

```bash
# with chat and the worker running (services.py chat / services.py agent)
agent/.venv/bin/python spikes/debrief-handoff/services.py run AB 5    # five A/B pairs; A, B or AB
```

## What we found

- Silence from the persona's goodbye to the coach's first word: A ~3.1s, B ~4.1s (median). By hand (B) 4.0s, of
  which the twin joining took 0.3s; the rest is the coach's first model turn and TTS. Preparing that line while the
  persona says goodbye should take it under 1s (plan §5.4).
- The coach knew who said what (who offered the discount, that she was not Daniel) in every completed call.
- v2 bugs that show up here too (plan §4): the start of a learner's answer is lost when they pause mid-answer; the
  persona often hangs up with a stock "Thank you, that's all for today."; some learner turns stall.

## Spike changes outside this folder

| File | Change |
|---|---|
| `agent/src/agent.py` | B: ignore other agents when picking the learner; `keep_room` keeps the room when the persona leaves. A: `hand-over` (voice swap). |
| `chat/agent/lib/session-mode.ts`, `brain.ts`, `instructions/twin-lines.ts` | `twin-debrief` mode and its session data. |
| `chat/prompts/twin-debrief.md` | The coach's debrief prompt. |
| `chat/agent/channels/openai-compat.ts` | A only: the handover signal and in-memory routing. |

None of these change behaviour for normal sessions (the debrief mode needs a `debrief` block in the session context,
which only the stub sends).
