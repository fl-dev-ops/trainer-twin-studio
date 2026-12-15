# Role play → coach debrief in the same call — build plan

**Status:** proposal, 2026-12-15. Approach B was picked after a spike (below). Nothing outside `spikes/` is meant to
ship as it stands: the spike's changes to `agent/`, `chat/` are a starting point, not the build.

**What the learner gets:** at the end of a role play the client (persona) says goodbye and leaves, and the trainer's
twin joins the same call and debriefs them: how it went, the moments that mattered, at most two things to change.
Then the call ends and the learner sees the role-play report as today.

---

## 1. The decision and why

Two ways were built and tested with a simulated learner in real LiveKit rooms (25 completed calls), then tried by hand:

| | A: one voice agent changes role | **B: persona leaves, twin is dispatched** |
|---|---|---|
| Silence from the persona's goodbye to the coach's first word (median) | 3.1s | 4.1s (4.0s by hand) |
| Bad handoffs | 3 of 13 (learner still talking at the switch) | 0 of 12, but B never met that case |
| Voice worker change | voice swap + bridge routes turns to another conversation | stay in the room; skip other agents |
| Separation | one agent, one transcript, the stage must be stored | own session, transcript, eve conversation, report |

B keeps LiveKit as the plain voice pipeline it is today; all debrief logic lives in eve (chat) and web. Its one new
risk is a twin that can't join (no free worker): then the call ends exactly as today.

Spike code and results: `spikes/debrief-handoff/` (`run.py` scripted A/B runs, `try_b.py` + `try_b.html` the
hand-test page).

## 2. How it works (target)

```mermaid
sequenceDiagram
  participant L as Learner browser
  participant W as web
  participant P as Persona agent
  participant T as Twin agent
  participant C as chat (eve)
  P->>C: end_call (persona's own goodbye)
  C->>W: finishSession(roleplay)
  W-->>L: command finish_session
  L->>W: POST /api/sessions/:id/debrief
  W->>W: create linked debrief session (twin, parent = role play)
  W->>T: dispatch into the same room (hold_opening)
  W->>C: prepare the opening (in parallel with the goodbye)
  T-->>L: joins (~0.3s)
  L->>P: end-call (speak)
  P-->>L: session-ended (goodbye done) and leaves; room stays
  W->>W: role play ends as today (report workflow), room not deleted
  L->>T: begin-opening; UI swaps to the coach
  T->>C: [OPENING] → prepared line
  Note over L,T: debrief turns
  T->>C: finish_session
  L->>T: end-call → session-ended
  W->>W: debrief ends, room deleted
  L->>L: report page (role play)
```

If the twin hasn't joined 5s after the handoff starts, the browser ends the persona normally and goes to the report.

## 3. Decisions needed before building

| # | Question | Recommendation |
|---|---|---|
| D1 | Which twin debriefs a role play? Nothing links them today. | A setting on the role play: `Agent.data.debrief = { twinAgentId }`, any live twin of the org; empty = no debrief (today's behaviour). |
| D2 | When does it run? | When the persona hangs up **and** when the learner presses End. The coach screen gets a "Skip" button that ends the call. |
| D3 | Whose time pays for it? | The learner's (or org's) call allowance, as one call: the debrief session gets what is left of the role play's `allowedSeconds`. No twin assignment needed: the role play grants it (new Practice rule). |
| D4 | Should the coach say goodbye? Twins today end with **no speech** on purpose (`finish_session` two-beat rule). By hand this felt like a silent hang-up. | Debrief only: one short spoken goodbye, then end. |
| D5 | Reports | Role-play report unchanged. The debrief gets no report; its transcript is shown under the role-play report. |
| D6 | Recording | The room's one recording carries on through the debrief (it records the room, not a session). Fine for v1; say so to admins. |

## 4. Fix first (v2 bugs found while testing; they hit the debrief too)

1. **Learner words lost.** When the learner pauses mid-answer, LiveKit sends two user messages ~0.5s apart and
   `mapLatestMessage` (`chat/agent/channels/openai-compat.ts`) passes only the last to eve. The start of the
   answer never reaches the model (4 times in one 7-minute call). Fix: send every user message since the last
   assistant message, joined. Test with a two-part turn.
2. **Persona's stock goodbye.** The model calls `end_call` without speaking, so the bridge says
   `END_CALL_FALLBACK_GOODBYE` ("Thank you, that's all for today.") in 18 of 25 calls. Fix the `end_call`
   description and role-play prompt so the goodbye is spoken in the same turn as the call; keep the fallback only
   as a fallback, and log when it is used.
3. **Stalled turns.** 4 of 20 scripted calls had a learner turn that was never answered (two calls died). Possibly
   the same cause as 1 (the cancelled first request). Re-test after fix 1 before deciding anything else.

## 5. Build steps

### 5.1 Data (web)

- `InterviewSession.parentSessionId String?` (FK to `InterviewSession`, `onDelete: SetNull`, index) — set only on a
  debrief session. Migration plus the DB access triggers (`20261027020000_twin_access`) must allow a twin session
  with a parent role play and no `twinAssignmentId`.
- `Agent.data.debrief` read through one helper (`debriefTwinFor(roleplayAgent)`), returning a live twin or null.
- Role-play setting in the studio (D1): a twin picker on the role play's settings page.

### 5.2 Starting the debrief (web)

- `POST /api/sessions/[id]/debrief` — browser token of the role play (`authorizeBrowserSession`). Refuses when the
  role play has no debrief twin, isn't the caller's, isn't in `active|closing`, or already has a debrief. Creates the
  linked session (agent = twin, voice, `parentSessionId`, allowance from D3), runtime token, dispatch. Idempotent:
  a second call returns the same debrief.
- `activateLiveKitSession` today **reuses any dispatch with the same agent name** — the debrief needs a new one:
  add an option (`newDispatch: true`) rather than a new function. Dispatch metadata as today plus
  `agent_kind: "TWIN"`, `hold_opening: true`, the twin's voice and name. No new egress (D6).
- The role play's own dispatch gets `keep_room: true` at start when it has a debrief twin, so the persona's exit
  never deletes the room (`agent/src/agent.py` `on_session_end`; spike change, ~4 lines).

### 5.3 Ending (web)

- `closeSessionRoom` (role play end workflow) must not delete the room or the recording while a debrief child is
  live: it stops the parent's dispatch only. The debrief's end closes the room, dispatch and egress.
- The sweep (`sweepStaleCalls`) treats a debrief like any twin call; a parent whose child is stale is closed with it.
- Usage: each session is charged its own `startedAt..endedAt`; together they never exceed the original allowance.

### 5.4 Coach context and opening (chat / eve)

- New mode `twin-debrief` (spike: `chat/agent/lib/session-mode.ts`, `brain.ts` `formatDebriefSession`,
  `chat/prompts/twin-debrief.md`). It gets the role play's name, client name, situation, goals and the labelled
  transcript as data, never as its own history.
- **Transcript source:** the web app doesn't store role-play turns during the call (`recordTurnEvidence` keeps twin
  turns only) and the final transcript arrives by webhook after the persona leaves — too late for the opening. Read
  it from the role play's own eve conversation (its address is the role-play session id), via `getSessionContext`
  for the debrief, which returns `debrief.parentSessionId`. **To verify first:** that eve lets one conversation read
  another's history; if not, store role-play turns live (extend `recordTurnEvidence` to `ROLEPLAY`).
- **Prepare the opening early** (removes most of the 4s silence): when the debrief session is created, web asks chat
  to generate the opening turn (`[OPENING]`) and keep it for that session; when the twin's real opening request
  arrives, the bridge streams the kept line straight away. Only TTS start (~0.6s) remains. No LiveKit change.
- D4: debrief `finish_session` text — one short spoken goodbye, then end.

### 5.5 Browser (`web/components/session-view.tsx`, `web/lib/livekit-workspaces.tsx`)

- On the role play's `finish_session` command (or End pressed) **when the session has a debrief twin**: call the
  debrief route → wait up to 5s for a second agent participant → `requestAgentExit(persona, speak)` → ignore the
  persona's `session-ended` (today it ends the whole call: `handleData`) → re-enable the mic (`requestAgentExit`
  mutes it) → swap name, face and live state to the coach → `begin-opening` to the twin.
- Twin not there after 5s: end exactly as today.
- Coach stage: "Skip" ends the call (`end-call`, `speak: false`). The twin's `session-ended` ends the call as today
  and opens the role-play report (the report page waits for it as now).
- Transcript panel: a divider ("Debrief with <twin name>") and the twin's lines after it.

### 5.6 Voice worker (`agent/src/agent.py`) — keep to the spike's size

- Pick the learner, not another agent, as the participant to follow (skip `PARTICIPANT_KIND_AGENT`).
- `keep_room` from dispatch metadata: skip the room delete on exit.
- Remove the spike's approach-A code (`hand_over`, `next_voice`, `hand-over` message) and the bridge's
  `HANDOVER_SIGNAL` / `onStage` routing.

## 6. Tests

- **Chat:** two-part learner turn reaches eve whole (fix 1); persona goodbye spoken with `end_call` (fix 2);
  `twin-debrief` mode chosen only for a session with a parent role play; prepared opening used once, then normal.
- **Web DB tests:** debrief route refusals and idempotency; trigger allows the linked twin session; allowance split;
  `closeSessionRoom` keeps the room while the child is live; sweep closes both.
- **Worker:** learner chosen when an agent joins first; `keep_room` keeps the room.
- **End to end:** the spike harness (`spikes/debrief-handoff/run.py`) pointed at the real web app, plus cases B
  never met: persona hangs up early while the learner is talking; twin never arrives; learner presses Skip; learner
  leaves mid-debrief (both sessions end, both charged right).
- **By hand:** the real call screen, a long role play, on a phone.

## 7. Order

1. Fixes 1–2, re-run the scripted calls, decide on 3.
2. Data + debrief route + room-keeping (5.1–5.3), worker (5.6).
3. Chat mode, transcript source, prepared opening (5.4).
4. Browser (5.5), studio setting (D1).
5. Tests (6), then on for one org's role play behind the setting.

## 8. Not in v1

- A debrief after a chat-mode role play, or after a dropped call.
- The coach using the scored report (it isn't ready when the debrief starts).
- More than one debrief per role play, or switching back to the persona.
