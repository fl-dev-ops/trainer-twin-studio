import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";
import { fundOrg } from "../setup/meteroid";

describe.skipIf(!localMinutesDb)("rule 50: real auto-renew repricing CLI (local DB, MSW providers)", () => {
  let f: MinutesFixture;
  const subscriptionId = () => `paid-${f.org.id}`;
  const liveId = () => `auto-${f.org.id}`;
  const live = () => db.billingAutoRenew.findUniqueOrThrow({ where: { id: liveId() } });
  const invoice = (suffix: string, patch: object = {}) => db.billingInvoice.create({ data: {
    id: `${f.org.id}-${suffix}`, orgId: f.org.id, number: `INV-${suffix}`, kind: "renewal", status: "paid", totalCents: 35000,
    currency: "INR", subscriptionId: subscriptionId(), issuedAt: new Date("2026-12-01"), dueDate: new Date("2026-12-03"), ...patch,
  } });
  async function run(args: string[] = [], fixture: object = {}) {
    const child = Bun.spawn([process.execPath, "--preload", "./tests/setup/billing-autorenew-reprice-preload.ts", "scripts/billing-autorenew-reprice.ts", "--org", f.org.slug, ...args], {
      cwd: process.cwd(), env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL!, RAZORPAY_KEY_ID: "rzp_test_reprice", RAZORPAY_KEY_SECRET: "test-secret", METEROID_API_KEY: "test-meteroid-key", METEROID_API_URL: "https://meteroid.test/api/v1", BILLING_REPRICE_FIXTURE: JSON.stringify(fixture) },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, exitCode, requests: stderr.split("\n").filter((line) => line.startsWith('{"service":')).map((line) => JSON.parse(line) as { service: string; method: string; path?: string; body?: Record<string, unknown> }) };
  }
  beforeEach(async () => {
    f = minutesFixture(); await f.create(); await fundOrg({ orgId: f.org.id, minutes: 0 });
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { plan: "paid", currency: "INR", paidSubscriptionId: subscriptionId() } });
    await db.billingAutoRenew.create({ data: { id: liveId(), orgId: f.org.id, razorpaySubscriptionId: `rzp-${f.org.id}`, razorpayPlanId: "plan_old", meteroidSubscriptionId: subscriptionId(), status: "active", amount: 30000, currency: "INR", firstChargeAt: new Date("2026-11-11"), nextChargeAt: new Date("2099-12-11") } });
    await invoice("latest");
  });
  afterEach(async () => { await db.billingAutoRenew.deleteMany({ where: { orgId: f.org.id } }); await f.clean(); });

  test("report only shows the latest amount without any provider calls or writes", async () => {
    const before = await live(); const result = await run();
    expect(result.exitCode).toBe(0); expect(result.stdout).toContain("30000 INR; new price 35000 INR");
    expect(result.stdout).toContain("report only: add --apply"); expect(result.requests).toEqual([]); expect(await live()).toEqual(before);
  });
  test.each([false, true])("same amount is a no-op (apply=%s)", async (apply) => {
    const before = await live(); const result = await run(["--amount", "30000", ...(apply ? ["--apply"] : [])]);
    expect(result.exitCode).toBe(0); expect(result.stdout).toContain("nothing to change"); expect(result.requests).toEqual([]); expect(await live()).toEqual(before);
  });
  test.each([
    ["MONTHLY", "monthly", 1], ["QUARTERLY", "monthly", 3], ["SEMIANNUAL", "monthly", 6], ["ANNUAL", "yearly", 1],
  ] as const)("%s applies a new plan only at cycle end", async (period, razorpayPeriod, interval) => {
    const result = await run(["--apply"], { period });
    expect(result.exitCode).toBe(0);
    expect(result.requests).toEqual([
      { service: "meteroid", method: "GET", id: subscriptionId() },
      { service: "razorpay", method: "POST", path: "/plans", body: { period: razorpayPeriod, interval, item: { name: "TrainerTwin Repriced org", amount: 35000, currency: "INR" }, notes: { orgId: f.org.id, meteroidSubscriptionId: subscriptionId() } } },
      { service: "razorpay", method: "PATCH", path: `/subscriptions/rzp-${f.org.id}`, body: { plan_id: "plan_repriced", schedule_change_at: "cycle_end", customer_notify: false } },
    ]);
    expect(await live()).toMatchObject({ amount: 35000, razorpayPlanId: "plan_repriced", currency: "INR", status: "active" });
  });
  test("USD stays USD and explicit tax-inclusive amount overrides the invoice total", async () => {
    await db.billingAutoRenew.update({ where: { id: liveId() }, data: { currency: "USD" } });
    const result = await run(["--apply", "--amount", "45001"]);
    expect(result.exitCode).toBe(0); expect(result.requests[1].body).toMatchObject({ item: { amount: 45001, currency: "USD" } });
    expect(await live()).toMatchObject({ amount: 45001, currency: "USD" });
  });
  test("price comes from latest non-void upgrade/renewal of the followed subscription", async () => {
    await invoice("old", { totalCents: 31000, issuedAt: new Date("2026-11-01") });
    await invoice("void", { totalCents: 80000, status: "void", issuedAt: new Date("2026-12-05") });
    for (const kind of ["pack", "other"]) await invoice(kind, { kind, totalCents: 90000, issuedAt: new Date("2026-12-06") });
    await invoice("other-sub", { subscriptionId: "another-sub", totalCents: 99000, issuedAt: new Date("2026-12-07") });
    const result = await run(["--apply"]); expect(result.exitCode).toBe(0); expect((await live()).amount).toBe(35000);
  });
  test("a newer upgrade invoice can supply the changed price", async () => {
    await invoice("upgrade", { kind: "upgrade", totalCents: 40000, issuedAt: new Date("2026-12-05") });
    expect((await run(["--apply"])).exitCode).toBe(0); expect((await live()).amount).toBe(40000);
  });
  test.each(["created", "authenticated"])("%s before the first cycle refuses with actionable instructions and no Razorpay writes", async (status) => {
    await db.billingAutoRenew.update({ where: { id: liveId() }, data: { status } }); const before = await live();
    const result = await run(["--apply"]); expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("hasn't made its first charge yet"); expect(result.stdout).toContain("turn auto-renew off and on again");
    expect(result.requests.filter((r) => r.service === "razorpay")).toEqual([]); expect(await live()).toEqual(before);
  });
  test("Razorpay's future-cycle refusal preserves the row and explains how to restart", async () => {
    const before = await live(); const result = await run(["--apply"], { changeStatus: 400, changeError: "Can't update subscription when cycle start is in future" });
    expect(result.exitCode).toBe(1); expect(result.stdout).toContain("before its first billing cycle starts");
    expect(result.stdout).toContain("turn auto-renew off and on again"); expect(await live()).toEqual(before);
  });
  test.each([{ planStatus: 503 }, { changeStatus: 503 }, { changeStatus: 400, changeError: "mandate refused" }])("provider error %j never changes the app row", async (fixture) => {
    const before = await live(); const result = await run(["--apply"], fixture); expect(result.exitCode).toBe(1); expect(await live()).toEqual(before);
    expect(result.stderr).toMatch(/plan refused|change refused|mandate refused/);
  });
  test.each(["DAILY", "WEEKLY", "unknown"])("unsupported period %s fails before making a Razorpay plan", async (period) => {
    const before = await live(); const result = await run(["--apply"], { period });
    expect(result.exitCode).toBe(1); expect(result.stderr).toContain(`unsupported period ${period}`); expect(result.requests).toHaveLength(1); expect(await live()).toEqual(before);
  });
  test.each(["0", "-1", "1.5", "NaN", "Infinity", "nope"])("invalid amount %s is refused without network or DB changes", async (amount) => {
    const before = await live(); const result = await run(["--apply", "--amount", amount]);
    expect(result.exitCode).toBe(1); expect(result.stderr).toContain("no new amount: pass --amount"); expect(result.requests).toEqual([]); expect(await live()).toEqual(before);
  });
  test("no plan invoice requires an explicit amount", async () => {
    await db.billingInvoice.deleteMany({ where: { orgId: f.org.id } });
    const result = await run(); expect(result.exitCode).toBe(1); expect(result.stderr).toContain("no new amount: pass --amount"); expect(result.requests).toEqual([]);
    expect((await run(["--apply", "--amount", "35000"])).exitCode).toBe(0); expect((await live()).amount).toBe(35000);
  });
  test("ended auto-renew cannot be repriced", async () => {
    await db.billingAutoRenew.update({ where: { id: liveId() }, data: { status: "ended", endedAt: new Date(), endReason: "turned_off" } });
    const result = await run(["--apply"]); expect(result.exitCode).toBe(1); expect(result.stderr).toContain("has no auto-renew"); expect(result.requests).toEqual([]);
  });
});
