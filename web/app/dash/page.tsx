import { redirect } from "next/navigation";
import { CopilotHome } from "@/components/copilot/home";
import { getSessionOrg } from "@/lib/org";
import { dashRoute } from "@/lib/routes";

/** Home: the copilot on the whole screen, for orgs with the copilot. Others start at their first section. */
export default async function HomePage() {
  const org = await getSessionOrg();
  if (!org?.copilot) redirect(org?.hideTwin ? dashRoute("/roleplay") : dashRoute("/twin"));
  return <CopilotHome />;
}
