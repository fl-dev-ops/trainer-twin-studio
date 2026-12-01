"use client";

import { useParams } from "next/navigation";
import { RoleplaySessionReportPage } from "@/components/roleplay/roleplay-session-report-page";
import { api, useApi } from "@/lib/api";

/**
 * /r/<sessionId>: a learner's own role-play report (summary, scores, rubric, goals, transcript and recording),
 * linked from the "Email the report to the learner" email. Scoped to the signed-in learner's own session; studio
 * members see it too. Signed out redirects to sign-in; not their session is a 404 (both handled by useApi).
 */
export default function LearnerRoleplayReportPage() {
  const { id } = useParams<{ id: string }>();
  const session = useApi(["roleplay.sessions.getForLearner", id], () => api.roleplay.sessions.getForLearner.query({ id }));
  return <RoleplaySessionReportPage session={session} backHref="/" />;
}
