import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { as, seed } from "./seed-data";

/** The copilot is per org (org metadata `copilot`, lib/org.ts): off, the studio has no Home, no copilot, nothing that builds with it. */
test.use(as("admin"));

// Like credits.spec.ts: the generated Prisma client loads under Bun, not in Playwright's process.
const setCopilot = (on: boolean) => execFileSync("bun", ["-e", `
  import "./e2e/use-test-db";
  import { db } from "./lib/db";
  const org = await db.organization.findUniqueOrThrow({ where: { slug: process.argv[1] }, select: { metadata: true } });
  const metadata = { ...JSON.parse(org.metadata ?? "{}"), copilot: process.argv[2] === "on" };
  await db.organization.update({ where: { slug: process.argv[1] }, data: { metadata: JSON.stringify(metadata) } });
  await db.$disconnect();
`, seed().org.slug, on ? "on" : "off"]);

test("an org without the copilot flag sees no copilot anywhere; with it, everything is back", async ({ page }) => {
  setCopilot(false);
  try {
    await page.goto("/");
    await expect(page).toHaveURL(/\/twin$/);
    await expect(page.getByRole("link", { name: "Home", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open Copilot" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Create new" })).toHaveCount(0);
    expect((await page.request.get("/api/copilot/me")).status()).toBe(404);
    expect((await page.request.post("/api/eve/v1/session", { data: {} })).status()).toBe(404);

    await page.goto("/roleplay");
    await expect(page.getByRole("heading", { level: 2, name: "Created role plays" })).toBeVisible();
    await expect(page.getByRole("link", { name: "New", exact: true })).toHaveCount(0);
    await page.goto("/roleplay/new");
    await expect(page).toHaveURL(/\/roleplay$/);
  } finally {
    setCopilot(true);
  }

  await page.goto("/twin");
  await expect(page.getByRole("link", { name: "Home", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Copilot" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create new" })).toBeVisible();
  await page.goto("/roleplay");
  await expect(page.getByRole("link", { name: "New", exact: true })).toBeVisible();
});
