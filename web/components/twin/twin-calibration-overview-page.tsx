"use client";

import Link from "next/link";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { SessionTime } from "@/components/sessions/session-time";
import { TwinFace } from "@/components/twin/twin-face";
import type { TwinOutputs } from "@/lib/twin/trpc";
import { accuracyOf } from "@/lib/twin/stats";
import { cn } from "@/lib/utils";
import { dashRoute } from "@/lib/routes";

export function TwinCalibrationOverviewPage({ id, data }: { id: string; data: TwinOutputs["calibrations"]["list"] }) {
  const twinTitle = data.name;
  const calibrations = data.calibrations;

  // Jev's counts per calibration (raw until scored): the trainer's real turns, and the "Feels off" they meant.
  const totalTurns = calibrations.reduce((acc, c) => acc + c.turns, 0);
  const totalOff = calibrations.reduce((acc, c) => acc + c.off, 0);
  const overall = accuracyOf({ turns: totalTurns, off: totalOff });
  const accuracy = overall === null ? "—" : `${overall}%`;

  return (
    <div className="h-full w-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[800px] px-4 md:px-0 pt-5 pb-10">
        {/* Header Back navigation */}
        <header className="flex min-h-10 items-center justify-between gap-4">
          <Link
            href={dashRoute(`/twin/${id}`)}
            className="inline-flex items-center gap-2 text-sm text-(--foreground) hover:text-muted-foreground transition-colors"
          >
            <ArrowLeft className="size-4" />
            <span>{twinTitle}</span>
          </Link>
        </header>

        {/* Profile Card / Heading matching reference cal-who */}
        <div className="mt-6 flex flex-col items-center text-center">
          <TwinFace face={data.face} size="2xl" shape="rounded" />
          <h1 className="mt-3 text-xl font-semibold leading-7">{twinTitle}</h1>
        </div>

        {/* 4 Stats Metrics matching reference cal-metrics--4 */}
        <div className="mt-6 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <article className="flex flex-col justify-between rounded-tt-md border border-(--card-border) bg-card p-4 text-left shadow-xs">
            <p className="m-0 text-overline font-medium tracking-overline uppercase text-muted-foreground">Total sessions</p>
            <p className="mt-2 text-2xl font-semibold tabular-nums">{calibrations.length}</p>
            <p className="m-0 mt-1 text-xs text-muted-foreground">calibrations</p>
          </article>

          <article className="flex flex-col justify-between rounded-tt-md border border-(--card-border) bg-card p-4 text-left shadow-xs">
            <p className="m-0 text-overline font-medium tracking-overline uppercase text-muted-foreground">Turns</p>
            <p className="mt-2 text-2xl font-semibold tabular-nums">{totalTurns}</p>
            <p className="m-0 mt-1 text-xs text-muted-foreground">your turns</p>
          </article>

          <article className="flex flex-col justify-between rounded-tt-md border border-(--card-border) bg-card p-4 text-left shadow-xs">
            <p className="m-0 text-overline font-medium tracking-overline uppercase text-muted-foreground">Feels off</p>
            <p className="mt-2 text-2xl font-semibold tabular-nums text-caution">{totalOff}</p>
            <p className="m-0 mt-1 text-xs text-muted-foreground">responses</p>
          </article>

          <article className="flex flex-col justify-between rounded-tt-md border border-(--card-border) bg-card p-4 text-left shadow-xs">
            <p className="m-0 text-overline font-medium tracking-overline uppercase text-muted-foreground">Overall accuracy</p>
            <p className="mt-2 text-2xl font-semibold tabular-nums">{accuracy}</p>
            <p className="m-0 mt-1 text-xs text-muted-foreground">Turns that felt like you</p>
          </article>
        </div>

        {/* Calibrations List section matching reference cal-list */}
        <div className="mt-10">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <h2 className="m-0 text-section-title font-semibold leading-6 tracking-title">Calibrations</h2>
              <p className="mt-1 text-sm text-muted-foreground">Conversations you’ve had with this twin</p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {data.cardsOn ? (
                <Link
                  href={dashRoute(`/twin/${id}/calibrate/cards`)}
                  className="inline-flex h-9 shrink-0 items-center rounded-full bg-button-secondary px-4 text-sm font-medium transition-colors hover:bg-button-secondary/85 outline-none focus-visible:ring-2 focus-visible:ring-(--brand) focus-visible:ring-offset-2"
                >
                  Check 10 answers
                </Link>
              ) : null}
              <Link
                href={dashRoute(`/twin/${id}/calibrate`)}
                className="inline-flex h-9 shrink-0 items-center rounded-full bg-(--brand) px-4 text-sm font-medium text-white transition-colors hover:bg-brand-hover outline-none focus-visible:ring-2 focus-visible:ring-(--brand) focus-visible:ring-offset-2"
              >
                Calibrate now
              </Link>
            </div>
          </div>

          <div className="mt-4 flex flex-col overflow-hidden rounded-tt-lg border border-(--card-border) bg-card p-0 shadow-card">
            {calibrations.length === 0 ? (
              <p className="p-6 text-center text-sm text-muted-foreground">No calibrations yet. Talk to your twin and rate its answers.</p>
            ) : null}
            {calibrations.map((c, idx) => (
              <Link
                key={c.id}
                href={dashRoute(`/twin/${id}/calibration/${c.id}`)}
                className={cn(
                  "flex items-center justify-between p-4 px-5 text-left transition-colors hover:bg-(--sidebar) outline-none focus-visible:bg-(--sidebar)",
                  idx > 0 && "border-t border-(--border)"
                )}
              >
                <div className="flex flex-col gap-0.5 min-w-0">
                  <span className="text-sm font-semibold text-(--foreground)">{c.title}</span>
                  <span className="text-body-s text-muted-foreground">
                    <SessionTime iso={c.at} />
                    {c.seconds !== null ? ` · ${Math.max(1, Math.round(c.seconds / 60))} min` : ""} · {c.turns} turns
                  </span>
                </div>
                <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" />
              </Link>
            ))}
          </div>
        </div>

        {data.cards.length ? (
          <section className="mt-10" aria-labelledby="cards-title">
            <h2 id="cards-title" className="m-0 text-section-title font-semibold leading-6 tracking-title">Question rounds</h2>
            <p className="mt-1 text-sm text-muted-foreground">Answers you marked one by one, kept apart from your calls</p>
            <div className="mt-4 flex flex-col overflow-hidden rounded-tt-lg border border-(--card-border) bg-card p-0 shadow-card">
              {data.cards.map((run, idx) => (
                <Link
                  key={run.id}
                  href={dashRoute(`/twin/${id}/calibration/cards/${run.id}`)}
                  className={cn(
                    "flex items-center justify-between p-4 px-5 text-left transition-colors hover:bg-(--sidebar) outline-none focus-visible:bg-(--sidebar)",
                    idx > 0 && "border-t border-(--border)"
                  )}
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-semibold text-(--foreground)">{run.title}</span>
                    <span className="text-body-s text-muted-foreground">
                      <SessionTime iso={run.at} />
                      {` · ${run.marked - run.off} of ${run.marked} sounded like you`}
                      {run.complete ? "" : ` · ${run.marked} of ${run.total} marked`}
                      {run.test ? " · team test" : ""}
                    </span>
                  </div>
                  <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" />
                </Link>
              ))}
            </div>
          </section>
        ) : null}

      </div>
    </div>
  );
}
