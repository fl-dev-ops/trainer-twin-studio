import { beforeSettings } from "@/lib/context-upload";
import { db } from "@/lib/db";
import { sendRoleplayReportEmail } from "@/lib/email";
import { orgHomeUrl } from "@/lib/invite/links";
import type { RoleplayReport } from "@/lib/roleplay/session-report";
import { isSessionReport } from "@/lib/session-report";

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

type ShareOutcome = "sent" | "disabled" | "no-learner" | "no-report" | "send-failed";

/**
 * Emails the learner their role-play report when the role play has "Email the report to the learner" on.
 * Called from the end-roleplay-session workflow after the report is stored. A no-op (never throws) when the
 * toggle is off, there is no learner email, or the report is not a completed role-play report. The Resend
 * idempotency key (roleplay-report:<sessionId>) makes a workflow-step retry safe.
 */
export async function shareRoleplayReportIfEnabled(sessionId: string): Promise<{ outcome: ShareOutcome }> {
  const session = await db.interviewSession.findUnique({
    where: { id: sessionId },
    select: {
      report: true,
      reportStatus: true,
      user: { select: { name: true, email: true } },
      agent: { select: { name: true, data: true } },
      organization: { select: { slug: true } },
    },
  });
  if (!session?.user?.email) return { outcome: "no-learner" };
  if (!beforeSettings(session.agent.data, "ROLEPLAY").autoShareReport) return { outcome: "disabled" };
  if (session.reportStatus !== "completed" || !isSessionReport(session.report) || asRecord(session.report).kind !== "roleplay") {
    return { outcome: "no-report" };
  }

  const report = session.report as RoleplayReport;
  // <org>.<base>/r/<sessionId>: the learner opens their full report (transcript and recording) signed in as themselves.
  const reportUrl = session.organization?.slug ? `${orgHomeUrl(session.organization.slug).replace(/\/+$/, "")}/r/${sessionId}` : null;
  const result = await sendRoleplayReportEmail({
    to: session.user.email,
    learnerName: session.user.name?.trim() || "there",
    roleplayName: session.agent.name?.trim() || "practice",
    summary: report.summary ?? "",
    score: typeof report.score === "number" ? report.score : null,
    focusNextTime: report.focusNextTime ?? null,
    rubric: (report.rubricScores ?? []).map((row) => ({ criterion: row.criterion, points: row.points, maxPoints: row.maxPoints })),
    goals: (report.goalResults ?? []).map((row) => ({ goal: row.goal, status: row.status })),
    reportUrl,
    idempotencyKey: `roleplay-report:${sessionId}`,
  });
  return { outcome: result.success ? "sent" : "send-failed" };
}
