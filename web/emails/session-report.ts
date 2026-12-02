/**
 * A learner's role-play practice report, emailed when the trainer turned on "Email the report to the learner".
 * Self-contained: summary, overall score, scoring rubric and learner goals. No transcript or recording.
 */
import { renderEmailLayout } from "./layout";
import { detailsText, emailButton, emailDetails, emailNote, emailParagraph, type EmailDetail } from "./components";

export type ReportRubricRow = { criterion: string; points: number; maxPoints: number };
export type ReportGoalRow = { goal: string; status: "met" | "partly" | "not_met" };

export type RoleplayReportEmailArgs = {
  to: string;
  learnerName: string;
  roleplayName: string;
  summary: string;
  /** Overall score 0-100, or null when the role play has no rubric/score. */
  score: number | null;
  focusNextTime?: string | null;
  rubric: ReportRubricRow[];
  goals: ReportGoalRow[];
  /** Link to the learner's full report page (summary, scores, rubric, goals, transcript and recording). */
  reportUrl?: string | null;
  idempotencyKey?: string;
};

const GOAL_LABEL: Record<ReportGoalRow["status"], string> = { met: "Met", partly: "Partly", not_met: "Missed" };

export function roleplayReportEmail(args: RoleplayReportEmailArgs) {
  const subject = args.score !== null
    ? `Your ${args.roleplayName} report — ${args.score} / 100`
    : `Your ${args.roleplayName} report`;

  const scoreRows: EmailDetail[] = args.score !== null
    ? [["Overall score", `${args.score} / 100 · ${args.score >= 70 ? "Pass" : "Not yet"}`]]
    : [];
  const rubricRows: EmailDetail[] = args.rubric.map((row) => [row.criterion, `${row.points} / ${row.maxPoints}`]);
  const goalRows: EmailDetail[] = args.goals.map((row) => [row.goal, GOAL_LABEL[row.status]]);

  const html = renderEmailLayout({
    title: "Your practice report",
    previewText: subject,
    contentHtml:
      emailParagraph(`Hi ${args.learnerName}, here's how your ${args.roleplayName} session went.`)
      + emailParagraph(args.summary)
      + (scoreRows.length ? emailDetails(scoreRows) : "")
      + (args.focusNextTime ? emailNote(`Biggest opportunity: ${args.focusNextTime}`) : "")
      + (rubricRows.length ? `<p style="margin:24px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:600;color:#18181b;">Scoring rubric</p>${emailDetails(rubricRows)}` : "")
      + (goalRows.length ? `<p style="margin:24px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:600;color:#18181b;">Your goals</p>${emailDetails(goalRows)}` : "")
      + (args.reportUrl ? emailButton("View full report", args.reportUrl) : ""),
  });

  const textParts = [
    args.score !== null ? `Your ${args.roleplayName} report — ${args.score} / 100` : `Your ${args.roleplayName} report`,
    "",
    `Hi ${args.learnerName}, here's how your ${args.roleplayName} session went.`,
    "",
    args.summary,
    ...(scoreRows.length ? ["", detailsText(scoreRows)] : []),
    ...(args.focusNextTime ? ["", `Biggest opportunity: ${args.focusNextTime}`] : []),
    ...(rubricRows.length ? ["", "Scoring rubric", detailsText(rubricRows)] : []),
    ...(goalRows.length ? ["", "Your goals", detailsText(goalRows)] : []),
    ...(args.reportUrl ? ["", `View full report: ${args.reportUrl}`] : []),
  ];

  return { subject, html, text: textParts.join("\n") };
}
