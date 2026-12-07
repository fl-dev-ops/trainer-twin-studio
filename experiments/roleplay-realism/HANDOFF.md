# Handoff: five role plays to build in the Demo org

Five role plays were built and tested on a local copy of production (DB `trainertwin_prod_copy`, local s3rver and Chroma). None of
them exist in production yet. They go into the **Demo org** (`latencytest`) first; after testing there they move to the client orgs.

| # | Title | Slug in the Demo org | Personas (voice) | Call settings |
|---|---|---|---|---|
| 1 | Technical Presentation: Friendly | `latencytest-technical-presentation-friendly` | Senior Business Executive (michael-sample), Client / Business Stakeholder (jessica-sample) | 6 min, screen share off, optional upload |
| 2 | Technical Presentation: Challenging | `latencytest-technical-presentation-challenging` | same two | 6 min, screen share off, optional upload |
| 3 | Job Interview: Friendly | `latencytest-interview-friendly` | Engineering Manager (michael-sample), Recruiter (jessica-sample) | 6 min, screen share off, optional CV upload |
| 4 | Job Interview: Challenging | `latencytest-interview-challenging` | same two | 6 min, screen share off, optional CV upload |
| 5 | First call after the ad (New) | `latencytest-first-call-new` | Adam Miller (oliver-sample), Cedric Dubois (ethan-sample), Anna Novak (olivia-sample) | 10 min, screen share off, no upload |

1–4 are for Daniele Ponzo (H.A.C.K. / Easy English for IT). 5 is a new version of Olga's "First call after the ad"; the original stays as it is.
Each call picks one of the role play's active personas at random (studio members can pick one on the Talk page).

## What to build from

Everything is in `experiments/roleplay-realism/handoff/<slug>/`, one folder per role play named after its slug in the Demo org,
exported from the local DB exactly as tested (`export-handoff-v1.ts`):

- `brief.json`: the stage, published with `publishRoleplayBrief` (`web/lib/scenario-ingest.ts`).
- `personas.json`: each persona's slug, name, role, voice and position; `publishedWith: true` marks the persona to publish with.
- `characters/<persona>.md`: each persona's character for this role play (`AgentPersona.character`).
- `call-settings.json`: `Agent.data.before` (call minutes, screen share, upload).

The history of every change and every test call is in `README.md` (change log #5–#34). The scripts that built them locally are next to
the files they used (`daniele-presentation/`, `daniele-interview-*/`, `daniele-recruiter/`, `prepse-style-copy/`).

## Step 1: ship the code first

The role plays depend on changes in four files (about 60 lines). Each change below came from a test call; the numbers (#) are rows in
the `README.md` change log, where the call and its transcript are recorded.

| File | What it adds |
|---|---|
| `web/lib/roleplay/brief.ts` | Brief options `ai.leads` and `ai.introducesAsAi`; reworded buyer talk rules (`HUMAN_TALK`) and one standard rule. Rendered into SKILL.md at publish. |
| `chat/agent/lib/roleplay.ts` | Runtime rules for brief-written role plays (settings, names, talk style, unfinished turns). Applies at runtime. |
| `copilot/agent/lib/roleplay-brief.ts` | The Copilot can write `ai.leads` and `ai.introducesAsAi`. |
| `agent/src/telemetry.py` | Agent kind and slug on Langfuse spans. |

### What changed and why

**1. Buyers were much terser than real buyers** (#1, #3, #4). Olga's role-play buyers answered in about 14 words a turn; the buyers in
her 31 real Prepse calls used 27–40, with humour, small details from their lives and pushback. Three rules were pushing them short:

- `brief.ts`, `HUMAN_TALK`: "Most of your turns are one short sentence" became "usually one to three sentences, with the reasons and
  small specifics behind what you say"; "Share one new thing at a time" became "talk freely about surface things, keep your real
  concern and private facts (budget, timeline, who decides) back until the learner earns them".
- `brief.ts`, `STANDARD_RULES`: "Never name people, places or numbers the situation doesn't give" became "you may add small personal
  details that fit your character (a neighbourhood, a friend's bad experience), keep them the same for the call, never change the facts
  you were given and never invent details about the learner's company". The old rule left buyers with nothing to talk about.
- `roleplay.ts`, "How you speak": the runtime default ("short turns, most under fifteen words") overrode the brief's own talk rules.
  Brief-written role plays (`scenario.source === "brief"`) now get a default that matches the brief.

Result (README results table): these code changes alone took the original buyer from 14 to 20 words a turn; with the rewritten,
talkative characters of role play 5 it reached 22–35, close to the Prepse calls. Older, ported role plays (Vasanth's,
`scenario-ingest`) keep the old default text.

**2. Call settings leaked into the conversation** (#9). A buyer said "screen sharing is off on my side here". The settings are given to
the model so it doesn't ask for a disabled screen share or document, and it treated them as part of the scene. `roleplay.ts`, brief
role plays only: settings are about this call only, never mentioned and never applied to meetings the characters talk about.

**3. A buyer used the learner's name before the learner had said it** (#10). The runtime told every role play "Call the learner by the
name in LEARNER DATA" (the account name), so a buyer cold-called by an agent greeted them by name. `roleplay.ts`: a reacting persona in
a brief role play only uses a name the learner has said in the call. Leading role plays (interviews) keep the account name, as an
interviewer would know it.

**4. Interviews and presentations need an AI that leads, and Daniele requires an AI disclosure** (#12). Briefs only described a persona
who reacts (a buyer). Two optional brief fields:

- `ai.leads`: the AI leads and asks (an interviewer, a stakeholder questioning a presentation). It switches the talk rules from
  `HUMAN_TALK` to a new `LEADING_TALK` (one question at a time, short turns, the learner talks most, brief warm acknowledgements, pauses
  left alone), swaps two standard rules ("ask, don't answer"; "you go by your role"), and uses a "How you react" section about what to
  listen for and how much to help instead of hidden facts. `renderBrief` writes `ai_leads: true` into the scenario, and `roleplay.ts`
  reads it at runtime for the matching speaking default.
- `ai.introducesAsAi`: the first standard rule forbids mentioning being an AI; with this flag it says instead "at the start, say briefly
  that you are an AI simulator playing this role, not a real person; after that, don't talk about being an AI".
- `copilot/agent/lib/roleplay-brief.ts`: the same two fields in the Copilot's brief schema, so briefs it writes can use them.

Without `ai.leads` the technical presentation felt cold: "Mm." on most turns, "the risks are your part" instead of rephrasing a
question, and blunt pushback (test call `cmxdj2mbb…`, #28). With it on, the next call was warm and patient (#29).

**5. Leading role plays cut people off and fought over names** (#16, #28).

- The interviewer moved on when a candidate stopped mid-sentence. The old interview runtime had a rule for this; it was removed on
  21 Nov (`40c99e2`). `roleplay.ts` restores it for leading role plays: an unfinished turn (mid-sentence, thinking aloud, only "so, um")
  is not an answer; invite them to go on and treat the next turn as the rest of it.
- Speech-to-text often turns a word into something that sounds like a name ("Saru" for "Sure"). The standard rule "correct the learner
  if they use the wrong name" made a nameless interviewer answer "It's Harini, actually", taking the learner's own name. For leading
  role plays the rule is now "you go by your role; a name is most likely a mishearing, carry on".

**6. Telemetry.** `agent_kind` and `agentSlug` from the room metadata go on the Langfuse spans as `trainer.agent_kind` and
`trainer.agent_slug`, so traces and latency can be filtered by role play. No behaviour change.

### What it touches

- Role plays 1–4 need `ai.leads` and `ai.introducesAsAi`; without them they lose the AI introduction, the warm interviewer style and the
  name fix. Role play 5 needs the buyer changes (1–3).
- `brief.ts` changes reach a role play's SKILL.md only when it is (re)published.
- `roleplay.ts` changes apply at runtime, straight away, to every role play whose scenario has `source: "brief"`. Ported role plays and
  older interviews are untouched (the new text is gated on `fromBrief`).

**Check after deploying:** the `chat/agent/lib/roleplay.ts` changes apply at runtime to every brief-written role play already in
production, not only these five. Existing brief role plays become more talkative buyers and no longer use the learner's account name
unless the learner says it. This is intended; make one test call on an existing brief role play to confirm nothing else changed.
Stored SKILL.md files only change when a role play is republished.

## Step 2: personas in the Demo org

| Persona slug | Name | Role (`data.role`) | Voice | Photo |
|---|---|---|---|---|
| `engineering-manager` | Engineering Manager | Hiring manager at an international tech company | `michael-sample` | none |
| `recruiter` | Recruiter | Recruiter at an international tech company | `jessica-sample` | none |
| `senior-business-executive` | Senior Business Executive | Senior business executive without a technical background | `michael-sample` | none |
| `client-business-stakeholder` | Client / Business Stakeholder | Client or business stakeholder without a technical background | `jessica-sample` | none |

These four are new (created locally on 7 Dec). Adam, Cedric and Anna came with the 26 Nov production dump, so they should already exist
in the Demo org: check them, don't recreate them. The sample voices are global (`Voice.orgId` null); check the four used here are
`ready` in production. The Daniele personas go by their role, never a name (the characters say so).

## Step 3: publish each role play

For each slug, in this order (the local scripts do exactly this, e.g. `daniele-presentation/publish-challenging-v1.ts`):

1. `publishRoleplayBrief(orgId, { personaSlug: <persona with publishedWith: true>, brief })` with `brief.json`. The slug comes out as
   `<org slug>-<brief.id>`.
2. Upsert an `AgentPersona` row for every persona in `personas.json` (position, active) with its `characters/<persona>.md`.
3. Write `call-settings.json` into `Agent.data.before`. Without a `before` block a role play asks the learner to share their whole
   screen (the role-play default), so this step matters.
4. Check: the brief title, `ai.leads`/`ai.introducesAsAi` in the stored brief, every persona active with its character, and
   `before.callMinutes`.

Republishing a brief keeps characters and `before` in our tests, but the local scripts checked and restored both every time; do the same.
The local scripts refuse to run unless the DB, S3 and Chroma point at local copies: replace that guard with an explicit check for the
production org rather than removing it.

**Slugs.** The handoff uses the standard ids (`brief.id`): `interview-friendly`, `interview-challenging` and `first-call-new`. Locally
these three still have their first ids (`interview-guided`, `interview-hard`, `first-call-prepse-style`), because changing an id there
would create a new role play; the README and the local scripts use the local slugs. Publish with the ids in `brief.json` as they are.

## Step 4: test each one

One call per persona where it hasn't been tested. What each should do (from the local test calls):

**Technical Presentation: Friendly.** Opening: "Hi, I'm an AI meeting simulator, not a real person. I'll be a senior executive / a
client today. Ready?", waits, then asks the main problem. Lets the learner present in one go ("Go ahead, I'm listening"), warm
acknowledgements, questions one at a time (benefit, customers, short summary, risks, what you need), repeats and simplifies a question
when asked. Tested with the Executive only (`cmxdjgbsc…`).

**Technical Presentation: Challenging.** Same opening, asks to keep it brief. Stops technical detail at the next pause and asks what it
means for the business or the customers; one wrong summary to correct; 30-second summary; one curveball (Executive: budget cut by a
third; Client: launch date moved forward two weeks); pushes for a no-downtime guarantee and accepts an honest "I can't guarantee that,
but…". Tested with the Client only (`cmxdjwaj6…`). The voice agent only speaks after the learner pauses (endpointing 0.6–1.2 s), so
"interrupting" means at the next pause, not mid-sentence.

**Job Interview: Friendly / Challenging.** AI disclosure, one question at a time; Friendly is patient and kind with missing numbers;
Challenging redirects team answers, asks for evidence, cross-checks against the CV, one curveball, mentions the clock, never says it's
the harder version. Both personas tested (README results table).

**First call after the ad (New).** The learner (a Dubai real estate agent) calls a lead; the buyer brushes them off politely, opens up
when asked and listened to, and agrees a next step only on their own terms. Three buyer types. See README results for Adam and Cedric;
Anna is untested.

**All four Daniele role plays** now close in two turns: wrap up without a goodbye, wait for the learner's reply, then a short goodbye
(that turn hangs up). Not yet tested in a call.

## Open points

- Technical Presentations: 6 minute cap (copied from the interviews); Daniele's sheet says 5.
- Technical Presentations: the optional upload card ("Documents") is shown before the call, but nothing in the characters uses it.
- Untested: Friendly with the Client, Challenging with the Executive, the two-turn closing, Anna in role play 5.
- Role play 5, from earlier tests: a buyer sometimes uses "À bientôt" as a goodbye.
- Inside the interview characters two headings still say "Easy level" / "Hard level"; learners never hear them.

## Sources

- Daniele's build sheet: Google Sheet `Daniele_Roleplay_Build_v2` (Scenarios, Personas, Call Flow tabs).
- Daniele's book *Easy English for IT*: chapter 6 (presenting ideas) for the presentations, chapter 8.3 (common interview questions)
  for the Recruiter.
- Olga's Prepse calls: Google Doc "05. AI Role-Play Call Transcripts — Prepse, Nov 2026", for role play 5.
