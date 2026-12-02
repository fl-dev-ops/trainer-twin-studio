import type { Route } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Bubble, RatingLabel, TwinPortrait } from "@/components/calibration/parts";
import { SessionTime } from "@/components/sessions/session-time";
import { offReasonLabel } from "@/lib/calibration/reasons";
import type { TwinOutputs } from "@/lib/twin/trpc";

/** A cards calibration: each question, the twin's answer, its mark, and what the person would have said. */
export function CardsReview({ backHref, run }: { backHref: Route; run: TwinOutputs["calibrations"]["cards"]["get"] }) {
  const liked = run.answers.filter((answer) => answer.rating === "like").length;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6">
      <Link href={backHref} className="flex w-fit items-center gap-2 px-2 text-sm text-foreground/90 hover:text-foreground">
        <ArrowLeft className="size-4" aria-hidden />
        Calibrations
      </Link>
      <div className="mx-auto flex w-full max-w-[656px] flex-col items-center pt-8 pb-10">
        <TwinPortrait name={run.twinName} photoUrl={run.photoUrl} className="size-16 rounded-2xl text-2xl" />
        <h1 className="mt-3 text-lg font-semibold">{run.twinName}</h1>
        <p className="mt-2 text-sm">
          {run.answers.length ? `${liked} of ${run.answers.length} answers sounded like you` : "No answers marked yet"}
        </p>
        <p className="mt-1 text-body-s text-muted-foreground">
          <SessionTime iso={run.startedAt} />
          {run.complete ? "" : " · in progress"}
          {run.test ? " · team test" : ""}
        </p>
        <ol className="mt-8 flex w-full flex-col gap-8">
          {run.answers.map((answer) => (
            <li key={answer.id} className="flex flex-col gap-3">
              {answer.skill ? <p className="text-xs text-muted-foreground">{answer.skill}</p> : null}
              <Bubble speaker="you">{answer.question}</Bubble>
              <Bubble speaker="twin">{answer.reply}</Bubble>
              <RatingLabel rating={answer.rating} />
              {answer.reasons.length ? <p className="text-xs text-muted-foreground">What was off: {answer.reasons.map(offReasonLabel).join(", ")}</p> : null}
              {answer.correction ? (
                <div className="rounded-tt-md border border-(--card-border) bg-card p-4">
                  <p className="text-xs font-medium text-muted-foreground">The better answer</p>
                  <p className="mt-1 text-sm whitespace-pre-wrap">{answer.correction}</p>
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
