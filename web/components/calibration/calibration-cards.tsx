"use client";

import Link from "next/link";
import { TRPCClientError } from "@trpc/client";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { FeelsLikeMeIcon, FeelsOffIcon } from "@/components/calibration/call-icons";
import { Bubble, TwinPortrait } from "@/components/calibration/parts";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { OFF_REASONS, type OffReason } from "@/lib/calibration/reasons";
import { dashRoute } from "@/lib/routes";
import { twinClient } from "@/lib/twin/client";
import type { TwinOutputs } from "@/lib/twin/trpc";
import { cn } from "@/lib/utils";

/**
 * Calibrating by cards: one question at a time, the twin's answer, "Feels like me" or "Feels off" (with what was off,
 * and what they would have said). Every answer and mark is saved by the server as it happens, so leaving loses nothing.
 */

type Started = TwinOutputs["calibrations"]["cards"]["start"];
type Card = Started["run"]["cards"][number];

const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : "Something went wrong. Try again.");

export function CalibrationCards({ slug, twinName, photoUrl, blocked }: { slug: string; twinName: string; photoUrl: string | null; blocked: string | null }) {
  const queryClient = useQueryClient();
  const [visit, setVisit] = useState<Started | null>(null);
  const [cards, setCards] = useState<Card[]>([]);
  const [busy, setBusy] = useState<"start" | "ask" | "mark" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sessionId = useRef<string | null>(null);

  const update = (id: string, change: Partial<Card>) => setCards((all) => all.map((card) => (card.id === id ? { ...card, ...change } : card)));

  const ask = async (card: Card, session: string) => {
    setBusy("ask");
    setError(null);
    try {
      const { reply } = await twinClient.calibrations.cards.ask.mutate({ sessionId: session, answerId: card.id });
      update(card.id, { reply });
    } catch (error) {
      // The visit ended elsewhere (another tab, a call): nothing to end here, and Try again opens a new one.
      const ended = error instanceof TRPCClientError && (error.data as { refusal?: unknown } | undefined)?.refusal === "calibration_ended";
      if (ended) sessionId.current = null;
      setError(ended ? "You opened your twin somewhere else. Your answers are saved." : messageOf(error));
    } finally {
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
      window.removeEventListener("pagehide", endVisit);
      endVisit();
    };
  }, [endVisit]);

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
      else setBusy(null);
    } catch (error) {
      setError(messageOf(error));
      setBusy(null);
    }
  };

  const mark = async (card: Card, rating: "like" | "off", reasons: OffReason[] = [], correction: string | null = null) => {
    setBusy("mark");
    setError(null);
    try {
      const { complete } = await twinClient.calibrations.cards.mark.mutate({ answerId: card.id, rating, reasons, correction });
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
            <h1 className="mt-3 text-lg font-semibold">Does it sound like you?</h1>
            <p className="mt-2 max-w-sm text-sm text-muted-foreground">
              Your twin answers 10 questions. Tell us which answers sound like you. You can stop and come back any time.
            </p>
            {blocked ? <p role="alert" className="mt-6 max-w-sm text-sm">{blocked}</p> : (
              <>
                <p className="mt-2 max-w-sm text-body-s text-muted-foreground">Starting ends any call you have open.</p>
                <div className="mt-6"><Button loading={busy === "start"} onClick={() => void start()}>Start</Button></div>
              </>
            )}
          </div>
        ) : (
          <>
            <Progress cards={cards} />
            {visit.run.test ? <p className="mt-3 text-center text-xs text-muted-foreground">This is a team test. It’s saved separately from the coach’s.</p> : null}
            {current ? (
              <section ref={question} tabIndex={-1} key={current.id} aria-label={`Question ${marked.length + 1} of ${cards.length}`} className="outline-none mt-8 flex flex-col gap-4">
                {current.skill ? <p className="text-xs text-muted-foreground">{current.skill}</p> : null}
                <Bubble speaker="you">{current.question}</Bubble>
                <div aria-live="polite">
                  {current.reply !== null ? <Bubble speaker="twin">{current.reply}</Bubble> : busy === "ask" ? (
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
