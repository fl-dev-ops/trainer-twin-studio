"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import {
  BrandMark,
  BotIcon,
  HomeIcon,
  PersonaIcon,
  RoleplayIcon,
  SessionsIcon,
  SetupIcon,
  TwinIcon,
  UsersIcon,
} from "@/components/icons";
import { OrgSwitcher, type SwitchableOrg } from "@/components/org-switcher";
import { SidebarAccountMenu } from "@/components/sidebar-account-menu";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { dashRoute } from "@/lib/routes";

const NAV_GROUPS = [
  {
    label: "Twin",
    items: [
      { title: "Twin agents", href: dashRoute("/twin"), icon: SetupIcon },
      { title: "Twin sessions", href: dashRoute("/twin/sessions"), icon: SessionsIcon },
      { title: "Twin users", href: dashRoute("/twin/users"), icon: UsersIcon },
      // Knowledge opens from the brain canvas, so it lights this item too.
      {
        title: "Twin’s brain",
        href: dashRoute("/twin/brain"),
        icon: TwinIcon,
        also: ["/twin/knowledge"],
      },
    ],
  },
  {
    label: "Bots",
    items: [
      // A bot is a twin's public side for signed-out visitors (lib/bots).
      { title: "Website bots", href: dashRoute("/bots"), icon: BotIcon },
    ],
  },
  {
    label: "Role play",
    items: [
      { title: "Scenarios", href: dashRoute("/roleplay"), icon: RoleplayIcon },
      {
        title: "Role play sessions",
        href: dashRoute("/roleplay/sessions"),
        icon: SessionsIcon,
      },
      { title: "Roleplay users", href: dashRoute("/roleplay/users"), icon: UsersIcon },
      { title: "Personas", href: dashRoute("/personas"), icon: PersonaIcon },
    ],
  },
];

type NavItem = {
  title: string;
  href: string;
  icon: typeof TwinIcon;
  also?: string[];
};
const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => group.items);
const NAV_HREFS = [
  ...NAV_ITEMS.flatMap((item) => [item.href, ...(item.also ?? [])]),
  "/usage",
  "/billing",
  "/settings",
].map((href) => href.split("?")[0]);

const matches = (pathname: string, href: string) =>
  pathname === href || pathname.startsWith(`${href}/`);

/** Only the most specific link is active: /twin/sessions lights "Twin sessions", not "Twin agents" too. */
function isActive(pathname: string, href: string, tab: string | null) {
  const [path, query] = href.split("?");
  if (query && new URLSearchParams(query).get("tab") !== tab) return false;
  const own = [
    path,
    ...(NAV_ITEMS.find((item) => item.href === href)?.also ?? []),
  ];
  const hit = own
    .filter((path) => matches(pathname, path))
    .sort((a, b) => b.length - a.length)[0];
  if (!hit) return false;
  return !NAV_HREFS.some(
    (other) =>
      !own.includes(other) &&
      other.length > hit.length &&
      matches(pathname, other),
  );
}

/** The brand doubles as the sidebar toggle on desktop and mobile. */
function Brand() {
  const { state, isMobile } = useSidebar();
  const collapsed = !isMobile && state === "collapsed";
  return (
    <div className="flex min-h-8 items-center justify-between gap-2 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:items-center">
      <SidebarTrigger
        iconOnly={collapsed}
        aria-label="Toggle menu"
        variant="ghost"
      >
        <BrandMark className="fill-brand" />
        <span className="text-base font-semibold leading-none tracking-title group-data-[collapsible=icon]:hidden">
          TrainerTwin
        </span>
      </SidebarTrigger>
      <ThemeToggle />
    </div>
  );
}

/** hideRoleplay: a twin-only org gets no Role play group; hideTwin: a role-play-only org gets no Twin group; bots: only orgs with bots see Bots; copilot: only orgs with the copilot see Home. */
export function AppSidebar({
  hideRoleplay = false,
  hideTwin = false,
  bots = false,
  copilot = false,
  orgs = [],
  orgId = null,
}: {
  hideRoleplay?: boolean;
  hideTwin?: boolean;
  bots?: boolean;
  /** The org has the copilot: Home is its page; off, there is no Home. */
  copilot?: boolean;
  orgs?: SwitchableOrg[];
  orgId?: string | null;
}) {
  const pathname = usePathname();
  const tab = useSearchParams().get("tab");
  const groups = NAV_GROUPS.filter((group) => !(hideRoleplay && group.label === "Role play") && !(hideTwin && group.label === "Twin") && !(!bots && group.label === "Bots"));

  return (
    <Sidebar variant="sidebar" collapsible="icon">
      <SidebarHeader>
        <Brand />
        {orgs.length >= 2 ? (
          <SidebarMenu>
            <SidebarMenuItem>
              <OrgSwitcher orgs={orgs} orgId={orgId} />
            </SidebarMenuItem>
          </SidebarMenu>
        ) : null}
      </SidebarHeader>
      <SidebarContent className="group-data-[collapsible=icon]:overflow-y-auto">
        <nav aria-label="Sections" className="flex flex-col gap-4">
          {/* Home: the copilot on the whole screen. The floating button opens it beside any page; this is its own page. */}
          {copilot ? (
            <SidebarGroup>
              <SidebarGroupContent>
                <SidebarMenu className="gap-1">
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      render={<Link href={dashRoute("/")} />}
                      isActive={pathname === "/"}
                      aria-current={pathname === "/" ? "page" : undefined}
                      tooltip="Home"
                      variant="nav"
                    >
                      <HomeIcon />
                      <span>Home</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ) : null}
          {groups.map((group) => (
            <SidebarGroup key={group.label}>
              <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu className="gap-1">
                  {group.items.map((item) => (
                    <SidebarMenuItem key={item.href}>
                      <SidebarMenuButton
                        render={<Link href={item.href} />}
                        isActive={isActive(pathname, item.href, tab)}
                        aria-label={item.title}
                        aria-current={
                          isActive(pathname, item.href, tab) ? "page" : undefined
                        }
                        tooltip={item.title}
                        variant="nav"
                      >
                        <item.icon />
                        <span>{item.title}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <SidebarAccountMenu />
      </SidebarFooter>
    </Sidebar>
  );
}
