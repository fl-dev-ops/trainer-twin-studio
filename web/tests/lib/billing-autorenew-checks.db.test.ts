import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";
import { BILLING_CHECKS } from "../../scripts/check-billing";
import type { Prisma } from "@/lib/generated/prisma/client";

type Snapshot = Prisma.TransactionClient;
const HOUR = 3_600_000;
function checkStartingWith(prefix: string) {
  const check = BILLING_CHECKS.find((item) => item.rule.startsWith(prefix));
  if (!check) throw new Error(`Missing billing invariant: ${prefix}`);
  return check;
}
const checks = {
  paid: checkStartingWith("every paid org has"), trial: checkStartingWith("every trial org"), paused: checkStartingWith("every paused org"),
  overdue: checkStartingWith("no unpaused paid org"), invoice: checkStartingWith("every invoice copy"),
  payment: checkStartingWith("every invoice a Razorpay payment"), link: checkStartingWith("every unpaid invoice older"),
  noLink: checkStartingWith("no unpaid renewal auto-renew"), currency: checkStartingWith("every paid org's latest"),
  applied: checkStartingWith("every applied auto-renew charge"), follows: checkStartingWith("no live auto-renew follows"),
  age: checkStartingWith("no auto-renew charge is left"), emails: checkStartingWith("every invoice older than an hour"),
};

describe.skipIf(!localMinutesDb)("auto-renew release invariants (isolated SQL snapshots)", () => {
  let f: MinutesFixture;
  let invoiceId: string;
  let renewId: string;
  const sub = () => `paid-${f.org.id}`;
  beforeEach(async () => {
    f = minutesFixture(); await f.create();
    await db.orgBilling.create({ data: { orgId: f.org.id, meteroidCustomerId: `customer-${f.org.id}`, plan: "paid", paidSubscriptionId: sub(), billingDetails: { phone: "+19876543210" } } });
    renewId = randomUUID(); invoiceId = randomUUID();
    await db.billingAutoRenew.create({ data: { id: renewId, orgId: f.org.id, razorpaySubscriptionId: randomUUID(), razorpayPlanId: "plan-test", meteroidSubscriptionId: sub(), amount: 30000,
      currency: "USD", status: "active", firstChargeAt: new Date(Date.now() - 3 * 86_400_000), createdAt: new Date(Date.now() - 6 * HOUR) } });
    await db.billingInvoice.create({ data: { id: invoiceId, orgId: f.org.id, number: "INV-CHECK", kind: "renewal", status: "unpaid", totalCents: 30000, currency: "USD", subscriptionId: sub(),
      issuedAt: new Date(), periodStart: new Date(), dueDate: new Date(Date.now() + 2 * 86_400_000), createdAt: new Date(Date.now() - 2 * HOUR), issuedEmailAt: new Date() } });
  });
  afterEach(async () => { await f.clean(); });

  async function snapshot<T>(fn: (tx: Snapshot) => Promise<T>) {
    return db.$transaction(async (tx) => {
      // Parallel suites deliberately violate invariants. PostgreSQL resolves these temporary tables first.
      for (const table of ["OrgBilling", "BillingInvoice", "BillingPayment", "BillingAutoRenew", "BillingAutoCharge"]) {
        await tx.$executeRawUnsafe(`CREATE TEMP TABLE "${table}" ON COMMIT DROP AS SELECT * FROM public."${table}" WHERE "orgId" = $1`, f.org.id);
      }
      return fn(tx);
    });
  }
  async function broken(tx: Snapshot, check: (typeof BILLING_CHECKS)[number]) {
    const [row] = await tx.$queryRawUnsafe<{ n: number }[]>(check.sql);
    return row.n;
  }
  async function applied(tx: Snapshot, invoicePatch: string = "") {
    await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET status = 'paid', "razorpayPaymentId" = 'pay-check', "paidAt" = (now() at time zone 'utc'), "paidEmailAt" = (now() at time zone 'utc') ${invoicePatch}`);
    await tx.$executeRawUnsafe(`INSERT INTO "BillingAutoCharge" (id, "autoRenewId", "orgId", amount, currency, status, "invoiceId", "chargedAt", "appliedAt", "createdAt")
      VALUES ('pay-check', $1, $2, 30000, 'USD', 'applied', $3, (now() at time zone 'utc'), (now() at time zone 'utc') - interval '2 hours', (now() at time zone 'utc'))`, renewId, f.org.id, invoiceId);
    await tx.$executeRawUnsafe(`INSERT INTO "BillingPayment" (id, "invoiceId", "orgId", "razorpaySubscriptionId", status, amount, currency, "paidAt", "createdAt")
      VALUES ('pay-check', $1, $2, 'sub-check', 'applied', 30000, 'USD', (now() at time zone 'utc'), (now() at time zone 'utc'))`, invoiceId, f.org.id);
  }

  test("Checks: every check passes with an active auto-renew and a linkless renewal", async () => {
    const results = await snapshot(async (tx) => Promise.all(BILLING_CHECKS.map(async (check) => ({ rule: check.rule, broken: await broken(tx, check) }))));
    expect(results).toHaveLength(13);
    expect(results.filter((r) => r.broken !== 0)).toEqual([]);
  });
  test("Checks: every check passes after the charge settles and its payment/email is recorded", async () => {
    expect(await snapshot(async (tx) => {
      await applied(tx);
      const results = [];
      for (const check of BILLING_CHECKS) results.push({ rule: check.rule, broken: await broken(tx, check) });
      return results.filter((r) => r.broken !== 0);
    })).toEqual([]);
  });
  test("Checks: Paid without a paid subscription id is caught", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "OrgBilling" SET "paidSubscriptionId" = NULL`);
      return broken(tx, checks.paid);
    })).toBe(1);
  });
  test("Checks: Trial with a paid subscription but no unpaid upgrade is caught", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "OrgBilling" SET plan = 'trial'`);
      return broken(tx, checks.trial);
    })).toBe(1);
  });
  test("Checks: fresh subscription awaiting its invoice copy has one-hour allowance", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "OrgBilling" SET plan = 'trial'`);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "createdAt" = (now() at time zone 'utc')`);
      return broken(tx, checks.trial);
    })).toBe(0);
  });
  test.each(["no overdue renewal", "not paid"])("Checks: paused org with %s is caught", async (violation) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "OrgBilling" SET "pausedAt" = (now() at time zone 'utc')`);
      if (violation === "not paid") await tx.$executeRawUnsafe(`UPDATE "OrgBilling" SET plan = 'trial'`);
      return broken(tx, checks.paused);
    })).toBe(1);
  });
  test.each(["zero total", "negative total", "unbilled org"])("Checks: invoice with %s is caught", async (violation) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(violation === "unbilled org" ? `UPDATE "BillingInvoice" SET "orgId" = 'missing-org'` : `UPDATE "BillingInvoice" SET "totalCents" = ${violation === "zero total" ? 0 : -1}`);
      return broken(tx, checks.invoice);
    })).toBe(1);
  });
  test.each(["issued", "paid"])("Checks: missing %s email on old invoice is caught", async (event) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(event === "issued" ? `UPDATE "BillingInvoice" SET "issuedEmailAt" = NULL` : `UPDATE "BillingInvoice" SET status = 'paid', "paidAt" = (now() at time zone 'utc') - interval '2 hours', "paidEmailAt" = NULL`);
      return broken(tx, checks.emails);
    })).toBe(1);
  });
  test("Checks: no issued email needed for void invoice", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET status = 'void', "issuedEmailAt" = NULL`);
      return broken(tx, checks.emails);
    })).toBe(0);
  });
  test("rule 41 Checks: accepted Razorpay payment remaining unpaid beyond an hour is caught", async () => {
    expect(await snapshot(async (tx) => {
      await applied(tx);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET status = 'unpaid', "updatedAt" = (now() at time zone 'utc') - interval '2 hours'`);
      return broken(tx, checks.payment);
    })).toBe(1);
  });
  test.each(["authenticated", "active", "pending"])("rules 44–45 Checks: %s permits overdue renewal during grace", async (status) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET status = $1`, status);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "dueDate" = (now() at time zone 'utc')::date - 4`);
      return broken(tx, checks.overdue);
    })).toBe(0);
  });
  test("rule 45 Checks: grace expires at UTC midnight five days after due date", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "dueDate" = (now() at time zone 'utc')::date - 5`);
      return broken(tx, checks.overdue);
    })).toBe(1);
  });
  test.each(["created", "halted", "paused", "ended"])("rules 45–46 Checks: %s cannot excuse an overdue renewal", async (status) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET status = $1`, status);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "dueDate" = (now() at time zone 'utc')::date - 3`);
      return broken(tx, checks.overdue);
    })).toBe(1);
  });
  test("rule 44 Checks: missing Pay now link is a violation when auto-renew follows another subscription", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET "meteroidSubscriptionId" = 'old-subscription'`);
      return broken(tx, checks.link);
    })).toBe(1);
  });
  test.each(["upgrade", "pack", "other"])("rule 44 Checks: %s always needs its own payment link", async (kind) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET kind = $1`, kind);
      return broken(tx, checks.link);
    })).toBe(1);
  });
  test("rule 44 Checks: missing links have a one-hour workflow allowance", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET status = 'halted'`);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "createdAt" = (now() at time zone 'utc') - interval '59 minutes'`);
      return broken(tx, checks.link);
    })).toBe(0);
  });
  test("rule 44 Checks: missing phone does not demand a payment link", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET status = 'halted'`);
      await tx.$executeRawUnsafe(`UPDATE "OrgBilling" SET "billingDetails" = '{}'::jsonb`);
      return broken(tx, checks.link);
    })).toBe(0);
  });
  test.each([
    ["1 millisecond", 1], ["0 milliseconds", 0], ["-1 millisecond", 0],
  ] as const)("rule 44 Checks: period starts %s before first charge minus two days yields %s link violations", async (before, expected) => {
    expect(await snapshot(async (tx) => {
      // The production column is a date, so place the boundary exactly on its midnight value.
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET "firstChargeAt" = (SELECT "periodStart" + interval '2 days' + $1::interval FROM "BillingInvoice" LIMIT 1)`, before);
      return broken(tx, checks.link);
    })).toBe(expected);
  });
  test("rule 44 Checks: a renewal beyond the grace needs a payment link", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "dueDate" = (now() at time zone 'utc')::date - 5`);
      return broken(tx, checks.link);
    })).toBe(1);
  });
  test("rule 44 Checks: link created after enabling auto-renew is caught", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "paymentLinkId" = 'plink-check', "updatedAt" = (now() at time zone 'utc')`);
      return broken(tx, checks.noLink);
    })).toBe(1);
  });
  test("rule 44 Checks: existing link from before enabling auto-renew is allowed", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "paymentLinkId" = 'plink-old', "updatedAt" = (now() at time zone 'utc') - interval '7 hours'`);
      return broken(tx, checks.noLink);
    })).toBe(0);
  });
  test.each(["halted", "paused", "ended"])("rule 46 Checks: fallback link is permitted for %s", async (status) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET status = $1`, status);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "paymentLinkId" = 'plink-fallback', "updatedAt" = (now() at time zone 'utc')`);
      return broken(tx, checks.noLink);
    })).toBe(0);
  });
  test.each(["plan", "auto-renew"])("rules 36–37 Checks: mismatching %s currency is caught", async (target) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(target === "plan" ? `UPDATE "BillingInvoice" SET currency = 'INR'` : `UPDATE "BillingAutoRenew" SET currency = 'INR'`);
      return broken(tx, checks.currency);
    })).toBe(1);
  });
  test("rules 36–37 Checks: ended auto-renew and void plan invoice currencies are ignored", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET currency = 'INR', status = 'ended'`);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET currency = 'INR', status = 'void'`);
      return broken(tx, checks.currency);
    })).toBe(0);
  });
  test("rules 36–37 Checks: only latest current plan invoice determines plan currency", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET currency = 'INR', "issuedAt" = (now() at time zone 'utc') - interval '1 month'`);
      await tx.$executeRawUnsafe(`INSERT INTO "BillingInvoice" SELECT * FROM "BillingInvoice"`);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET id = 'latest', currency = 'USD', "issuedAt" = (now() at time zone 'utc') WHERE ctid IN (SELECT ctid FROM "BillingInvoice" LIMIT 1)`);
      return broken(tx, checks.currency);
    })).toBe(0);
  });
  test.each(["wrong reference", "missing invoice", "unpaid too long"])("rule 41 Checks: applied charge with %s is caught", async (violation) => {
    expect(await snapshot(async (tx) => {
      await applied(tx);
      if (violation === "wrong reference") await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "razorpayPaymentId" = 'different-payment'`);
      if (violation === "missing invoice") await tx.$executeRawUnsafe(`DELETE FROM "BillingInvoice"`);
      if (violation === "unpaid too long") await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET status = 'unpaid'`);
      return broken(tx, checks.applied);
    })).toBe(1);
  });
  test("rule 41 Checks: applied charge whose invoice has no Razorpay reference must be caught", async () => {
    expect(await snapshot(async (tx) => {
      await applied(tx);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET "razorpayPaymentId" = NULL`);
      return broken(tx, checks.applied);
    })).toBe(1);
  });
  test("rule 41 Checks: newly recorded charge allows Meteroid one hour to show paid", async () => {
    expect(await snapshot(async (tx) => {
      await applied(tx);
      await tx.$executeRawUnsafe(`UPDATE "BillingInvoice" SET status = 'unpaid'`);
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoCharge" SET "appliedAt" = (now() at time zone 'utc') - interval '59 minutes'`);
      return broken(tx, checks.applied);
    })).toBe(0);
  });
  test.each(["missing", "duplicate"])("rule 41 Checks: invoice Razorpay payment %s in ledger is caught", async (violation) => {
    expect(await snapshot(async (tx) => {
      await applied(tx);
      await tx.$executeRawUnsafe(violation === "missing" ? `DELETE FROM "BillingPayment"` : `UPDATE "BillingPayment" SET status = 'duplicate'`);
      return broken(tx, checks.payment);
    })).toBe(1);
  });
  test.each(["old-subscription", null])("rule 49 Checks: follows %j instead of current paid subscription is caught after a day", async (subscriptionId) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "OrgBilling" SET "paidSubscriptionId" = $1`, subscriptionId);
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET "updatedAt" = (now() at time zone 'utc') - interval '25 hours'`);
      return broken(tx, checks.follows);
    })).toBe(1);
  });
  test("rule 49 Checks: subscription handover has a daily sync allowance", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET "meteroidSubscriptionId" = 'old', "updatedAt" = (now() at time zone 'utc') - interval '23 hours'`);
      return broken(tx, checks.follows);
    })).toBe(0);
  });
  test("rule 49 Checks: ended rows may follow old subscriptions", async () => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "BillingAutoRenew" SET status = 'ended', "meteroidSubscriptionId" = 'old', "updatedAt" = (now() at time zone 'utc') - interval '25 hours'`);
      return broken(tx, checks.follows);
    })).toBe(0);
  });
  test.each([
    ["unapplied", "26 hours", 1], ["unapplied", "24 hours", 0],
    ["unapplied", "24 hours 59 minutes 59 seconds", 0], ["unapplied", "25 hours 1 second", 1],
    ["mismatch", "26 hours", 0], ["duplicate", "26 hours", 0], ["applied", "26 hours", 0],
  ] as const)("rule 43 Checks: %s charge aged %s yields %s violation", async (status, age, expected) => {
    expect(await snapshot(async (tx) => {
      await tx.$executeRawUnsafe(`INSERT INTO "BillingAutoCharge" (id, "autoRenewId", "orgId", amount, currency, status, "chargedAt", "createdAt")
        VALUES ('pay-aged', $1, $2, 30000, 'USD', $3, (now() at time zone 'utc') - $4::interval, (now() at time zone 'utc'))`, renewId, f.org.id, status, age);
      return broken(tx, checks.age);
    })).toBe(expected);
  });
});
