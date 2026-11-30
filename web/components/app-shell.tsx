"use client";

import type { CSSProperties, ReactNode } from "react";
import { usePathname } from "next/navigation";
import { AppSidebar } from "@/components/app-sidebar";
import type { SwitchableOrg } from "@/components/org-switcher";
import { LoadingTable } from "@/components/page-skeletons";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";

/** Dash pages that render without the studio chrome. */
const FULLSCREEN = [
  "/voice/cloning",
  "/dash/voice/cloning",
  "/twin/brain/voice",
  "/dash/twin/brain/voice",
  "/twin/brain/avatar",
  "/dash/twin/brain/avatar",
  "/talk",
  "/dash/talk",
  "/calibration",
  "/dash/calibration",
];

const isFullscreen = (pathname: string) =>
  FULLSCREEN.some((p) => pathname === p || pathname.startsWith(`${p}/`)) ||
  pathname.endsWith("/calibrate") ||
  pathname.includes("/calibrate/");

/**
 * What the dash shows before the page hydrates (pages render only in the browser): the common page skeleton, or
 * nothing on full-screen routes, whose own loading.tsx takes over a moment later.
 */
export function ShellFallback() {
  return isFullscreen(usePathname()) ? null : <LoadingTable />;
}

export function AppShell({ children, hideRoleplay = false, hideTwin = false, bots = false, orgs = [], orgId = null }: {
  children: ReactNode;
  hideRoleplay?: boolean;
  /** A role-play-only org (org metadata flag): no Twin group. */
  hideTwin?: boolean;
  /** The org may use bots (org metadata flag). */
  bots?: boolean;
  /** The studio orgs this person can switch between, and the one this page is in. */
  orgs?: SwitchableOrg[];
  orgId?: string | null;
}) {
  const pathname = usePathname();

  if (isFullscreen(pathname)) return children;

  return (
    <SidebarProvider
      className="h-svh min-h-0 overflow-hidden"
      style={{ "--sidebar-width-left": "18rem" } as CSSProperties}
    >
      <AppSidebar hideRoleplay={hideRoleplay} hideTwin={hideTwin} bots={bots} orgs={orgs} orgId={orgId} />
      {/* Prototype: flat content panel, flush against the rail (reference .main). */}
      <SidebarInset className="min-h-0 overflow-hidden">
        {/* Desktop collapses via the sidebar logo; on mobile the sidebar is a drawer and needs an opener. */}
        <div className="flex h-12 shrink-0 items-center px-3 md:hidden">
          <SidebarTrigger />
        </div>
        <div className="flex min-h-0 flex-1 flex-col w-full overflow-hidden">{children}</div>
      </SidebarInset>
    </SidebarProvider>
  );
}
