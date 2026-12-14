# Turn detection on our own CPU

Status: built, 2026-12-14. Code: `agent/src/calls/turn_detector.py`, `turn_model.py`. Part of
[pipecat-migration.md](pipecat-migration.md). Required by Surya: runs on CPU, and speech-to-text does not decide.

## How it decides

While the learner is quiet, ten times a second, one probability is made from:

1. **turn-1-mini** (p99lab, Apache-2.0, 22 MB): listens to the sound.
2. **Smart Turn v3.2** (bundled with Pipecat, BSD-2): listens to the sound, makes different mistakes.
3. **How long the silence has lasted.**
4. **Whether the last word leaves the sentence hanging** ("is", "and", "to", "um"). Needs the words, so it uses Deepgram's
   text, but the decision is ours.

Above 0.70 the turn ends. After 2.5 s of silence it always ends. Deepgram Flux only writes down the words
(`vad_force_turn_endpoint`).

LiveKit's own model cannot be used: its licence forbids any framework other than LiveKit Agents.

## Measurements

LiveKit's public `eot-bench`, all 2,288 English turns, its own scorer, run here. "Cuts in" = ends the turn during a pause.
Waits are averages. First column: best cut-in rate with a wait of 0.6 s or less.

| | Cuts in at 0.6 s | Accented only | Wait at 10% cut-ins |
| --- | --- | --- | --- |
| **Ours** (1-3, tested on turns not used to fit it) | 13.5% | 13.0% | 0.75 s |
| turn-1-mini alone | 17.1% | 15.5% | 0.85 s |
| Smart Turn alone | 22.6% | 23.3% | 0.95 s |
| Deepgram Flux (published) | 13.5% | 12.4% | 0.83 s |
| LiveKit v1.1-mini (published) | 12.9% | 11.2% | 0.74 s |

- Our runs of the two single models came out close to their published scores, so the setup is sound.
- As set (0.70), without the short-replies set: cuts in on 8.7% of pauses, waits 0.75 s.
- After a hanging word the cut-ins fall from 8.1% to 2.7% (185 pauses). The word list was tightened after looking at this
  data, so expect a little less on new speech.
- The live code gives the same decision as the benchmark run on 837 of 840 silences (before the hanging-word rule).
- Weakest case, for every model: short replies and dictated numbers.

Live calls with computer speech: 9 of 9 mid-sentence pauses of 1.2 s were waited out (Flux: 6 of 9 over three runs); one-word
answers got replies in the usual time. Small samples.

Cost: about a quarter of one CPU core per call at worst; audio held up by 8 ms at most with one call, 23 ms with three.

## Running it

- `cd agent && PYTHONPATH=src python -m calls.turn_model` downloads turn-1-mini once (fixed version, checked). The image
  build does it. Keep the `NOTICE` file beside the model.
- `TURN_THRESHOLD`: higher is more patient. 0.62 waits 0.63 s, 0.70 0.73 s, 0.81 0.91 s on average.
- The test page can switch to Flux for comparison.

## Open

- Tested on public English recordings and computer speech, **not on our learners**. Next step: 200-300 pauses from real
  sessions, marked by a person, then refit and set the threshold.
- English only. turn-1-mini was not trained on other languages.
- If Deepgram's connection stalls, the learner's words are lost and the agent stays silent until the silence nudge. Seen
  once in testing. It needs a spoken "could you say that again?" before production.
