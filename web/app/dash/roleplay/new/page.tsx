"use client";

import { redirect } from "next/navigation";
import { useCopilotEnabled } from "@/components/copilot/panel";
import { RoleplayCreatePage } from "@/components/roleplay/roleplay-create-page";
import { dashRoute } from "@/lib/routes";
import { api, useApi } from "@/lib/api";

/** A new role play: one box; the copilot writes it from the trainer's words. */
export default function NewRoleplayRoute() {
  const copilot = useCopilotEnabled();
  const personas = useApi(["roleplay.builder.personas"], () => api.roleplay.builder.personas.query());
  // The copilot writes new role plays: an org without it has no New role play.
  if (!copilot) redirect(dashRoute("/roleplay"));
  return <RoleplayCreatePage personas={personas} />;
}
