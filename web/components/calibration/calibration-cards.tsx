"use client";

import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Square, Volume2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { FeelsLikeMeIcon, FeelsOffIcon } from "@/components/calibration/call-icons";
import { Bubble, PILL, TwinPortrait } from "@/components/calibration/parts";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { generateSpeech, playPcmStream, stopPlayback } from "@/lib/audio-playback";
import { OFF_REASONS, type OffReason } from "@/lib/calibration/reasons";
import { dashRoute } from "@/lib/routes";
import { twinClient } from "@/lib/twin/client";
import type { TwinScore } from "@/lib/calibration/score";
import type { TwinOutputs } from "@/lib/twin/trpc";
import { cn } from "@/lib/utils";

/**
 * Calibrating by cards: one question at a time, the twin's answer, "Feels like me" or "Feels off" (with what was off,
 * and what they would have said). With a voice, each answer is also read out in it, as the twin would say it on a call.
 * Every answer and mark is saved by the server as it happens, so leaving loses nothing.
 */

type Started = TwinOutputs["calibrations"]["cards"]["start"];
type Card = Started["run"]["cards"][number];

class AskError extends Error {
  constructor(message: string, readonly code: string | undefined) {
    super(message);
  }
}

/** Asks a card through /api/calibration/cards/ask: `onText` gets the reply as it is written; resolves with the saved reply. */
async function askStreaming(sessionId: string, answerId: string, onText: (text: string) => void): Promise<{ reply: string }> {
  const response = await fetch("/api/calibration/cards/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, answerId }),
  });
  if (!response.ok || !response.body) {
    const refusal = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
    throw new AskError(refusal?.error ?? "Something went wrong. Try again.", refusal?.code);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let partial = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (partial + value).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as { text?: string; reply?: string; error?: string; code?: string };
      if (typeof event.text === "string") onText(event.text);
      else if (typeof event.reply === "string") return { reply: event.reply };
      else if (event.error) throw new AskError(event.error, event.code);
    }
  }
  throw new AskError("Your twin's answer was cut off. Try again.", undefined);
}

const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : "Something went wrong. Try again.");

export function CalibrationCards({ slug, twinName, photoUrl, voiceId = null, blocked, resume = null, score: firstScore = null }: {
  slug: string;
  twinName: string;
  photoUrl: string | null;
  /** The twin's voice: answers are read out in it. Null: text only. */
  voiceId?: string | null;
  blocked: string | null;
  /** Their unfinished pack, which Start picks up where they left off. */
  resume?: { marked: number; total: number } | null;
  /** The twin's score so far (lib/calibration/score.ts): packs toward 6, then "Feels like me" %. */
  score?: TwinScore | null;
}) {
  const [score, setScore] = useState(firstScore);
  const queryClient = useQueryClient();
  const [visit, setVisit] = useState<Started | null>(null);
  const [cards, setCards] = useState<Card[]>([]);
  const [busy, setBusy] = useState<"start" | "ask" | "mark" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sessionId = useRef<string | null>(null);

  const update = (id: string, change: Partial<Card>) => setCards((all) => all.map((card) => (card.id === id ? { ...card, ...change } : card)));

  // The twin's reply as it is written, until the saved one replaces it.
  const [streaming, setStreaming] = useState("");

  // The answer being read out (its card id), and whether the voice failed (the answer can still be marked).
  const [speaking, setSpeaking] = useState<string | null>(null);
  const [voiceFailed, setVoiceFailed] = useState(false);
  const speech = useRef<AbortController | null>(null);
  const silence = useCallback(() => {
    speech.current?.abort();
    speech.current = null;
    stopPlayback();
    setSpeaking(null);
  }, []);
  const speak = useCallback(async (cardId: string, text: string) => {
    if (!voiceId || !text.trim()) return;
    silence();
    const controller = new AbortController();
    speech.current = controller;
    setSpeaking(cardId);
    setVoiceFailed(false);
    try {
      await playPcmStream(await generateSpeech(voiceId, text, true, controller.signal), controller.signal);
    } catch {
      if (!controller.signal.aborted) setVoiceFailed(true);
    } finally {
      if (speech.current === controller) {
        speech.current = null;
        setSpeaking(null);
      }
    }
  }, [voiceId, silence]);

  const ask = async (card: Card, session: string) => {
    setBusy("ask");
    setError(null);
    setStreaming("");
    try {
      const { reply } = await askStreaming(session, card.id, (text) => setStreaming((all) => all + text));
      update(card.id, { reply });
      void speak(card.id, reply);
    } catch (error) {
      // The visit ended elsewhere (another tab, a call): nothing to end here, and Try again opens a new one.
      const ended = error instanceof AskError && error.code === "calibration_ended";
      if (ended) sessionId.current = null;
      setError(ended ? "You opened your twin somewhere else. Your answers are saved." : messageOf(error));
    } finally {
      setStreaming("");
      setBusy(null);
    }
  };

  /** Ends the visit. No transcript: the answers are saved, and test questions are not the person's learner memory. */
  const endVisit = useCallback(() => {
    if (!sessionId.current) return;
    const body = JSON.stringify({ sessionId: sessionId.current, status: "completed" });
    sessionId.current = null;
    void fetch("/api/sessions/finalize", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => undefined);
  }, []);

  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    window.addEventListener("pagehide", endVisit);
    return () => {
      here.current = false;
      silence();
      window.removeEventListener("pagehide", endVisit);
      endVisit();
    };
  }, [endVisit, silence]);

  const start = async () => {
    setBusy("start");
    setError(null);
    try {
      endVisit();
      const started = await twinClient.calibrations.cards.start.mutate({ slug });
      sessionId.current = started.sessionId;
      // They left while it was starting.
      if (!here.current) return endVisit();
      setVisit(started);
      setCards(started.run.cards);
      const next = started.run.cards.find((card) => !card.verdict);
      if (next && next.reply === null) await ask(next, started.sessionId);
      else {
        if (next?.reply) void speak(next.id, next.reply);
        setBusy(null);
      }
    } catch (error) {
      setError(messageOf(error));
      setBusy(null);
    }
  };

  const mark = async (card: Card, rating: "like" | "off", reasons: OffReason[] = [], correction: string | null = null) => {
    setBusy("mark");
    setError(null);
    silence();
    try {
      const { complete, score: newScore } = await twinClient.calibrations.cards.mark.mutate({ answerId: card.id, rating, reasons, correction });
      if (newScore) setScore(newScore);
      update(card.id, { verdict: { rating, reasons, correction } });
      void queryClient.invalidateQueries({ queryKey: ["twin.calibrations.list", slug] });
      const next = cards.find((other) => other.id !== card.id && !other.verdict);
      if (complete || !next) endVisit();
      else if (next.reply === null && sessionId.current) return await ask(next, sessionId.current);
    } catch (error) {
      setError(messageOf(error));
    }
    setBusy(null);
  };

  // The next question takes the keyboard's place from the button that was just pressed.
  const question = useRef<HTMLElement>(null);
  const currentId = cards.find((card) => !card.verdict)?.id;
  useEffect(() => question.current?.focus(), [currentId, visit]);

  const marked = cards.filter((card) => card.verdict);
  const current = cards.find((card) => !card.verdict);
  const liked = marked.filter((card) => card.verdict?.rating === "like").length;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6">
      <Link href={dashRoute(`/twin/${slug}/calibration`)} className="flex w-fit items-center gap-2 px-2 text-sm text-foreground/90 hover:text-foreground">
        <ArrowLeft className="size-4" aria-hidden />
        Calibrations
      </Link>
      <main className="mx-auto flex w-full max-w-[656px] flex-1 flex-col pt-8 pb-10">
        {!visit ? (
          <div className="flex flex-col items-center text-center">
            <TwinPortrait name={twinName} photoUrl={photoUrl} className="size-16 rounded-2xl text-2xl" />
            <h1 className="mt-3 text-lg font-semibold">{resume ? "Pick up where you left off" : "Does it sound like you?"}</h1>
            <p className="mt-2 max-w-sm text-sm text-muted-foreground">
              {resume
                ? `You marked ${resume.marked} of ${resume.total} answers in this pack. Your answers are saved.`
                : "Your twin answers 10 questions. Tell us which answers sound like you. You can stop and come back any time."}
            </p>
            {score ? <PackProgress score={score} className="mt-6" /> : null}
            {blocked ? <p role="alert" className="mt-6 max-w-sm text-sm">{blocked}</p> : (
              <>
                <p className="mt-2 max-w-sm text-body-s text-muted-foreground">Starting ends any call you have open.</p>
                <div className="mt-6"><Button loading={busy === "start"} onClick={() => void start()}>{resume ? "Continue" : "Start"}</Button></div>
              </>
            )}
          </div>
        ) : (
          <>
            {score && !visit.run.test && !score.reliable ? (
              <p className="mb-3 text-center text-xs font-medium text-muted-foreground tabular-nums">Pack {Math.min(score.runsDone + 1, score.target)} of {score.target}</p>
            ) : null}
            <Progress cards={cards} />
            {visit.run.test ? <p className="mt-3 text-center text-xs text-muted-foreground">This is a team test. It’s saved separately from the coach’s.</p> : null}
            {current ? (
              <section ref={question} tabIndex={-1} key={current.id} aria-label={`Question ${marked.length + 1} of ${cards.length}`} className="outline-none mt-8 flex flex-col gap-4">
                {current.skill ? <p className="text-xs text-muted-foreground">{current.skill}</p> : null}
                <Bubble speaker="you">{current.question}</Bubble>
                <div aria-live="polite">
                  {current.reply !== null ? (
                    <div className="flex flex-col items-start gap-2">
                      <Bubble speaker="twin">{current.reply}</Bubble>
                      {voiceId ? (
                        <button type="button" className={PILL} onClick={() => (speaking === current.id ? silence() : void speak(current.id, current.reply ?? ""))}>
                          {speaking === current.id ? <><Square className="size-3.5" aria-hidden />Stop</> : <><Volume2 className="size-4" aria-hidden />Listen</>}
                        </button>
                      ) : null}
                      {voiceFailed && speaking === null ? <p className="text-xs text-muted-foreground">Couldn’t play your twin’s voice. You can still read and mark the answer.</p> : null}
                    </div>
                  ) : streaming.trim() ? (
                    <Bubble speaker="twin">{streaming.trimStart()}</Bubble>
                  ) : busy === "ask" ? (
                    <p className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner className="size-4" />Your twin is answering…</p>
                  ) : null}
                </div>
                {current.reply !== null ? (
                  <Mark key={current.id} busy={busy !== null} onMark={(rating, reasons, correction) => void mark(current, rating, reasons, correction)} />
                ) : busy === null ? (
                  <div><Button variant="secondary" onClick={() => void (sessionId.current ? ask(current, sessionId.current) : start())}>Try again</Button></div>
                ) : null}
              </section>
            ) : (
              <section ref={question} tabIndex={-1} className="mt-10 flex flex-col items-center text-center outline-none" aria-live="polite">
                <h1 className="text-lg font-semibold">All done</h1>
                <p className="mt-2 text-sm text-muted-foreground">{liked} of {cards.length} answers sounded like you.</p>
                {score && !visit.run.test ? <PackProgress score={score} className="mt-6" /> : null}
                <div className="mt-6 flex gap-3">
                  <Button nativeButton={false} render={<Link href={dashRoute(`/twin/${slug}/calibration/cards/${visit.run.id}`)} />}>See your answers</Button>
                  <Button variant="secondary" loading={busy === "start"} onClick={() => void start()}>10 more questions</Button>
                </div>
              </section>
            )}
          </>
        )}
        {error ? (
          <p role="alert" className="mt-6 text-sm">{error}</p>
        ) : null}
      </main>
    </div>
  );
}

/** Six packs make the score reliable: a dot per pack until then, then the score, which keeps updating. */
function PackProgress({ score, className }: { score: TwinScore; className?: string }) {
  if (score.reliable) {
    return (
      <div className={cn("flex flex-col items-center gap-1", className)}>
        <p className="text-2xl font-semibold tabular-nums">{score.accuracy === null ? "—" : `${score.accuracy}%`}</p>
        <p className="text-xs text-muted-foreground">of answers felt like you · {score.runsDone} packs</p>
      </div>
    );
  }
  const done = Math.min(score.runsDone, score.target);
  return (
    <div className={cn("flex flex-col items-center gap-2", className)}>
      <div role="progressbar" aria-label="Packs done" aria-valuemin={0} aria-valuemax={score.target} aria-valuenow={done} className="flex gap-1.5">
        {Array.from({ length: score.target }, (_, pack) => (
          <span key={pack} className={cn("size-2.5 rounded-full", pack < done ? "bg-(--brand)" : "bg-muted")} />
        ))}
      </div>
      <p className="text-xs text-muted-foreground tabular-nums">{done} of {score.target} packs done · your score shows after {score.target}</p>
    </div>
  );
}

function Progress({ cards }: { cards: Card[] }) {
  const marked = cards.filter((card) => card.verdict).length;
  return (
    <div className="flex flex-col gap-2">
      <div role="progressbar" aria-label="Answers marked" aria-valuemin={0} aria-valuemax={cards.length} aria-valuenow={marked} className="flex gap-1">
        {cards.map((card) => (
          <span key={card.id} className={cn("h-1.5 flex-1 rounded-full", card.verdict?.rating === "like" ? "bg-success" : card.verdict ? "bg-caution" : "bg-muted")} />
        ))}
      </div>
      <p className="text-center text-xs text-muted-foreground tabular-nums">{marked} of {cards.length}</p>
    </div>
  );
}

/** Feels like me, or Feels off: what was off (at least one), and what they would have said (optional). */
function Mark({ busy, onMark }: { busy: boolean; onMark: (rating: "like" | "off", reasons?: OffReason[], correction?: string | null) => void }) {
  const [off, setOff] = useState(false);
  const [reasons, setReasons] = useState<OffReason[]>([]);
  const [correction, setCorrection] = useState("");
  const reasonsRef = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (off) reasonsRef.current?.querySelector("button")?.focus();
  }, [off]);
  if (!off) {
    return (
      <div className="flex flex-wrap gap-3">
        <Button variant="secondary" disabled={busy} onClick={() => onMark("like")}><FeelsLikeMeIcon className="size-4" />Feels like me</Button>
        <Button variant="secondary" disabled={busy} onClick={() => setOff(true)}><FeelsOffIcon className="size-4" />Feels off</Button>
      </div>
    );
  }
  return (
    <form
      className="flex flex-col gap-4 rounded-tt-lg border border-(--card-border) bg-card p-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (reasons.length) onMark("off", reasons, correction.trim() || null);
      }}
    >
      <fieldset ref={reasonsRef} className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-medium">What was off?</legend>
        <div className="flex flex-wrap gap-2">
          {OFF_REASONS.map(({ code, label }) => {
            const on = reasons.includes(code);
            return (
              <button
                key={code}
                type="button"
                aria-pressed={on}
                disabled={busy}
                onClick={() => setReasons((all) => (on ? all.filter((reason) => reason !== code) : [...all, code]))}
                className={cn("h-8 rounded-full border px-4 text-body-s outline-none focus-visible:ring-3 focus-visible:ring-ring/50", on ? "border-foreground bg-foreground text-background" : "hover:bg-muted")}
              >
                {label}
              </button>
            );
          })}
        </div>
      </fieldset>
      <label className="flex flex-col gap-2 text-sm font-medium">
        <span>What would you have said? <span className="font-normal text-muted-foreground">(optional)</span></span>
        <Textarea value={correction} maxLength={4000} rows={3} disabled={busy} onChange={(event) => setCorrection(event.target.value)} />
      </label>
      <div className="flex gap-3">
        <Button type="submit" loading={busy} disabled={!reasons.length}>Save</Button>
        <Button variant="ghost" type="button" disabled={busy} onClick={() => setOff(false)}>Back</Button>
      </div>
    </form>
  );
}
