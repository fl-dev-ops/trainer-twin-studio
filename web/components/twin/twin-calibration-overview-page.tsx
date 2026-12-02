"use client";

import type { Route } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, Check } from "lucide-react";
import { SessionTime } from "@/components/sessions/session-time";
import { TwinFace } from "@/components/twin/twin-face";
import { packSlots } from "@/lib/calibration/pack-slots";
import type { TwinOutputs } from "@/lib/twin/trpc";
import { cn } from "@/lib/utils";
import { dashRoute } from "@/lib/routes";

export function TwinCalibrationOverviewPage({ id, data }: { id: string; data: TwinOutputs["calibrations"]["list"] }) {
  const twinTitle = data.name;
  // The twin's numbers are the coach's finished packs (lib/calibration/score.ts): counts until the score is reliable,
  // then the score. Team packs are tests, and earlier voice calls are kept apart; neither counts.
  const { score, cards: packs, calibrations: calls, resume } = data;
  const { slots, notCounted } = packSlots(packs, score.target);
  const firstEmpty = slots.find((slot) => slot.state === "empty")?.number;

  return (
    <div className="h-full w-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[800px] px-4 md:px-0 pt-5 pb-10">
        <header className="flex min-h-10 items-center justify-between gap-4">
          <Link
            href={dashRoute(`/twin/${id}`)}
            className="inline-flex items-center gap-2 text-sm text-(--foreground) hover:text-muted-foreground transition-colors"
          >
            <ArrowLeft className="size-4" />
            <span>{twinTitle}</span>
          </Link>
        </header>

        <div className="mt-6 flex flex-col items-center text-center">
          <TwinFace face={data.face} size="2xl" shape="rounded" />
          <h1 className="mt-3 text-xl font-semibold leading-7">{twinTitle}</h1>
        </div>

        <div className="mt-6 grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Stat label="Packs" value={score.runsDone} note={score.reliable ? "✓ Score is reliable" : `of ${score.target} for a score`} good={score.reliable} />
          <Stat label="Feels off" value={score.answers - score.liked} note="answers" caution />
          {score.reliable ? (
            <Stat label="Score" value={score.accuracy === null ? "—" : `${score.accuracy}%`} note="Answers that felt like you" />
          ) : (
            <Stat label="Felt like you" value={score.answers ? `${score.liked} of ${score.answers}` : "—"} note={`Your score shows after ${score.target} packs`} />
          )}
        </div>

        <div className="mt-10">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <h2 className="m-0 text-section-title font-semibold leading-6 tracking-title">Packs</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {score.reliable ? "Your score keeps updating with every pack." : `Finish ${score.target} packs of 10 questions to unlock your score.`}
              </p>
            </div>
            <Link
              href={dashRoute(`/twin/${id}/calibrate`)}
              className="inline-flex h-9 shrink-0 items-center self-start rounded-full bg-(--brand) px-4 text-sm font-medium text-white transition-colors hover:bg-brand-hover outline-none focus-visible:ring-2 focus-visible:ring-(--brand) focus-visible:ring-offset-2 sm:self-auto"
            >
              {resume ? `Continue pack · ${resume.marked} of ${resume.total}` : "Calibrate now"}
            </Link>
          </div>

          <ol className="mt-4 flex flex-col overflow-hidden rounded-tt-lg border border-(--card-border) bg-card p-0 shadow-card" aria-label="Packs">
            {slots.map((slot, idx) => {
              const first = idx === 0;
              if (slot.state === "empty") {
                const next = slot.number === firstEmpty && !slots.some((other) => other.state === "open");
                return (
                  <li key={`empty-${slot.number}`}>
                    {next ? (
                      <SlotRow first={first} href={dashRoute(`/twin/${id}/calibrate`)} number={slot.number} detail="Next · 10 questions" action="Start" />
                    ) : (
                      <SlotRow first={first} number={slot.number} detail="Not started" />
                    )}
                  </li>
                );
              }
              const { pack } = slot;
              const liked = `${pack.marked - pack.off} of ${pack.marked} felt like you`;
              return (
                <li key={pack.id}>
                  {slot.state === "done" ? (
                    <SlotRow first={first} href={dashRoute(`/twin/${id}/calibration/cards/${pack.id}`)} number={slot.number} title={pack.title} at={pack.at} detail={liked} done />
                  ) : (
                    <SlotRow
                      first={first}
                      href={pack.resumable ? dashRoute(`/twin/${id}/calibrate`) : pack.marked ? dashRoute(`/twin/${id}/calibration/cards/${pack.id}`) : undefined}
                      number={slot.number}
                      title={pack.marked ? pack.title : undefined}
                      at={pack.at}
                      detail={`In progress · ${pack.marked} of ${pack.total} marked`}
                      action={pack.resumable ? "Continue" : undefined}
                    />
                  )}
                </li>
              );
            })}
          </ol>
        </div>

        {notCounted.length ? (
          <section className="mt-10" aria-labelledby="not-counted-title">
            <h2 id="not-counted-title" className="m-0 text-section-title font-semibold leading-6 tracking-title">Not counted</h2>
            <p className="mt-1 text-sm text-muted-foreground">Team tests, and packs missing answers. They don’t count toward the score.</p>
            <div className="mt-4 flex flex-col overflow-hidden rounded-tt-lg border border-(--card-border) bg-card p-0 shadow-card">
              {notCounted.map((pack, idx) => (
                <Row
                  key={pack.id}
                  first={idx === 0}
                  href={pack.resumable ? dashRoute(`/twin/${id}/calibrate`) : dashRoute(`/twin/${id}/calibration/cards/${pack.id}`)}
                  title={pack.marked ? pack.title : "10 questions"}
                  at={pack.at}
                  detail={`${pack.marked ? `${pack.marked - pack.off} of ${pack.marked} felt like you` : "Nothing marked yet"} · ${pack.test ? "team test" : "missing answers"}${pack.resumable ? " · tap to continue" : ""}`}
                />
              ))}
            </div>
          </section>
        ) : null}

        {calls.length ? (
          <section className="mt-10" aria-labelledby="calls-title">
            <h2 id="calls-title" className="m-0 text-section-title font-semibold leading-6 tracking-title">Earlier calls</h2>
            <p className="mt-1 text-sm text-muted-foreground">Calibration calls from before packs. They don’t count toward the score.</p>
            <div className="mt-4 flex flex-col overflow-hidden rounded-tt-lg border border-(--card-border) bg-card p-0 shadow-card">
              {calls.map((c, idx) => (
                <Row
                  key={c.id}
                  first={idx === 0}
                  href={dashRoute(`/twin/${id}/calibration/${c.id}`)}
                  title={c.title}
                  at={c.at}
                  detail={`${c.seconds !== null ? `${Math.max(1, Math.round(c.seconds / 60))} min · ` : ""}${c.turns} turns`}
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

function Stat({ label, value, note, good, caution }: { label: string; value: ReactNode; note: string; good?: boolean; caution?: boolean }) {
  return (
    <article className="flex flex-col justify-between rounded-tt-md border border-(--card-border) bg-card p-4 text-left shadow-xs">
      <p className="m-0 text-overline font-medium tracking-overline uppercase text-muted-foreground">{label}</p>
      <p className={cn("mt-2 text-2xl font-semibold tabular-nums", caution && "text-caution")}>{value}</p>
      <p className={cn("m-0 mt-1 text-xs", good ? "text-success" : "text-muted-foreground")}>{note}</p>
    </article>
  );
}

/** One pack slot: its number, then what is in it. A link when there is somewhere to go. */
function SlotRow({ first, href, number, title, at, detail, action, done }: {
  first: boolean; href?: Route; number: number; title?: string; at?: string; detail: string; action?: string; done?: boolean;
}) {
  const body = (
    <>
      <span
        aria-hidden
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums",
          done ? "bg-success/15 text-success" : href ? "bg-(--brand)/10 text-(--brand)" : "bg-muted text-muted-foreground",
        )}
      >
        {done ? <Check className="size-4" /> : number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn("text-sm font-semibold", href ? "text-(--foreground)" : "text-muted-foreground")}>
          Pack {number}{title ? <span className="font-normal text-muted-foreground"> · {title}</span> : null}
        </span>
        <span className="text-body-s text-muted-foreground">
          {at ? <><SessionTime iso={at} /> · </> : null}{detail}
        </span>
      </div>
      {action ? <span className="shrink-0 text-sm font-medium text-(--brand)">{action}</span> : href ? <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" /> : null}
    </>
  );
  const className = cn("flex items-center gap-3 p-4 px-5 text-left", !first && "border-t border-(--border)");
  return href ? (
    <Link href={href} className={cn(className, "transition-colors hover:bg-(--sidebar) outline-none focus-visible:bg-(--sidebar)")}>{body}</Link>
  ) : (
    <div className={className}>{body}</div>
  );
}

function Row({ first, href, title, at, detail }: { first: boolean; href: Route; title: string; at: string; detail: string }) {
  return (
    <Link
      href={href}
      className={cn(
        "flex items-center justify-between p-4 px-5 text-left transition-colors hover:bg-(--sidebar) outline-none focus-visible:bg-(--sidebar)",
        !first && "border-t border-(--border)",
      )}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm font-semibold text-(--foreground)">{title}</span>
        <span className="text-body-s text-muted-foreground">
          <SessionTime iso={at} /> · {detail}
        </span>
      </div>
      <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  );
}
