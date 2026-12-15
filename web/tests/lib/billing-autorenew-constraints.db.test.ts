import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";
import type { Prisma } from "@/lib/generated/prisma/client";

describe.skipIf(!localMinutesDb)("auto-renew SQL constraints (rules 36–43)", () => {
  let f: MinutesFixture;
  const run = <T>(query: PromiseLike<T>) => Promise.resolve(query);
  const renew = (patch: Partial<Prisma.BillingAutoRenewUncheckedCreateInput> = {}) => ({
    id: randomUUID(), orgId: f.org.id, razorpaySubscriptionId: randomUUID(), razorpayPlanId: "plan-test",
    meteroidSubscriptionId: `paid-${f.org.id}`, amount: 30000, currency: "USD", firstChargeAt: new Date("2099-01-01"), ...patch,
  });
  const invoice = () => db.billingInvoice.create({ data: {
    id: randomUUID(), orgId: f.org.id, number: "INV-CONSTRAINT", kind: "renewal", status: "unpaid", totalCents: 30000,
    currency: "USD", issuedAt: new Date("2099-01-01"), dueDate: new Date("2099-01-03"),
  } });
  beforeEach(async () => {
    f = minutesFixture(); await f.create();
    await db.orgBilling.create({ data: { orgId: f.org.id, meteroidCustomerId: `customer-${f.org.id}` } });
  });
  afterEach(async () => { await f.clean(); });

  test("rule 36: migrated default currency is USD", async () => {
    expect((await db.orgBilling.findUniqueOrThrow({ where: { orgId: f.org.id } })).currency).toBe("USD");
  });
  test.each(["inr", "usd", "US", "USDD", "123", "₹", "", " USD", "USD\n"])("rule 36: org currency rejects malformed %j", async (currency) => {
    await expect(run(db.orgBilling.update({ where: { orgId: f.org.id }, data: { currency } }))).rejects.toThrow();
  });
  test.each(["USD", "INR", "EUR"])("rule 36: DB currency format accepts %s", async (currency) => {
    expect((await db.orgBilling.update({ where: { orgId: f.org.id }, data: { currency } })).currency).toBe(currency);
  });
  test.each(["created", "authenticated", "active", "pending", "halted", "paused"])("rules 39–48: live status %s is accepted with no end", async (status) => {
    expect(await db.billingAutoRenew.create({ data: renew({ status }) })).toMatchObject({ status, endedAt: null, endReason: null });
  });
  test.each(["cancelled", "expired", "completed", "on", "retrying", "ACTIVE", ""])("rules 39–48: internal row refuses Razorpay/UI/unknown status %j", async (status) => {
    await expect(run(db.billingAutoRenew.create({ data: renew({ status }) }))).rejects.toThrow();
  });
  test.each([
    { status: "ended" }, { status: "ended", endedAt: new Date() }, { status: "ended", endReason: "turned_off" },
    { status: "active", endedAt: new Date() }, { status: "active", endReason: "stopped" },
    { status: "created", endedAt: new Date(), endReason: "not_started" },
  ])("rules 40,48,49: refuses incomplete or contradictory end %j", async (patch) => {
    await expect(run(db.billingAutoRenew.create({ data: renew(patch) }))).rejects.toThrow();
  });
  test.each(["turned_off", "not_started", "plan_ended", "stopped", "completed"])("rules 40,48,49: ended reason %s accepted", async (endReason) => {
    expect(await db.billingAutoRenew.create({ data: renew({ status: "ended", endedAt: new Date(), endReason }) })).toMatchObject({ status: "ended", endReason });
  });
  test.each(["cancelled", "expired", "", "other"])("rules 40,48,49: unknown end reason %j refused", async (endReason) => {
    await expect(run(db.billingAutoRenew.create({ data: renew({ status: "ended", endedAt: new Date(), endReason }) }))).rejects.toThrow();
  });
  test.each([0, -1])("rule 39: auto-renew amount %s refused", async (amount) => {
    await expect(run(db.billingAutoRenew.create({ data: renew({ amount }) }))).rejects.toThrow();
  });
  test("rule 39: one-subunit auto-renew amount accepted", async () => {
    expect((await db.billingAutoRenew.create({ data: renew({ amount: 1 }) })).amount).toBe(1);
  });
  test.each(["usd", "US", "USDD", "123", "", "USD\n"])("rule 37: auto-renew currency %j refused", async (currency) => {
    await expect(run(db.billingAutoRenew.create({ data: renew({ currency }) }))).rejects.toThrow();
  });
  test.each([null, "0000", "4242", "9999"])("rule 47: card last four %j accepted", async (cardLast4) => {
    expect((await db.billingAutoRenew.create({ data: renew({ cardLast4 }) })).cardLast4).toBe(cardLast4);
  });
  test.each(["", "123", "12345", "abcd", "42 2", "４２４２", "4242\n"])("rule 47: invalid last four %j refused", async (cardLast4) => {
    await expect(run(db.billingAutoRenew.create({ data: renew({ cardLast4 }) }))).rejects.toThrow();
  });
  test.each(["created", "authenticated", "active", "pending", "halted", "paused"])("rule 39: partial unique index counts %s as live", async (status) => {
    await db.billingAutoRenew.create({ data: renew({ status }) });
    await expect(run(db.billingAutoRenew.create({ data: renew() }))).rejects.toThrow();
    expect(await db.billingAutoRenew.count({ where: { orgId: f.org.id } })).toBe(1);
  });
  test("rules 39,40: many ended rows permit one new live row", async () => {
    for (let i = 0; i < 3; i++) await db.billingAutoRenew.create({ data: renew({ status: "ended", endedAt: new Date(), endReason: "turned_off" }) });
    await db.billingAutoRenew.create({ data: renew() });
    expect(await db.billingAutoRenew.count({ where: { orgId: f.org.id } })).toBe(4);
  });
  test("rule 39: concurrent inserts leave exactly one live row", async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => run(db.billingAutoRenew.create({ data: renew() }))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(7);
  });
  test("rule 39: Razorpay subscription id cannot be reused even after ending", async () => {
    const first = await db.billingAutoRenew.create({ data: renew({ status: "ended", endedAt: new Date(), endReason: "stopped" }) });
    await expect(run(db.billingAutoRenew.create({ data: renew({ razorpaySubscriptionId: first.razorpaySubscriptionId }) }))).rejects.toThrow();
  });
  test("rule 39: live unique index is scoped to the org", async () => {
    const other = minutesFixture(); await other.create();
    try {
      await db.orgBilling.create({ data: { orgId: other.org.id, meteroidCustomerId: `customer-${other.org.id}` } });
      await db.billingAutoRenew.create({ data: renew() });
      expect(await db.billingAutoRenew.create({ data: renew({ orgId: other.org.id, meteroidSubscriptionId: `paid-${other.org.id}` }) })).toMatchObject({ orgId: other.org.id });
    } finally { await other.clean(); }
  });
  test.each([{ orgId: "missing-org" }, { startedByUserId: "missing-user" }])("rule 39: auto-renew foreign key rejects %j", async (patch) => {
    await expect(run(db.billingAutoRenew.create({ data: renew(patch) }))).rejects.toThrow();
  });
  test.each(["unapplied", "mismatch", "duplicate"])("rule 43: %s charge has no applied invoice", async (status) => {
    const row = await db.billingAutoRenew.create({ data: renew() });
    expect(await db.billingAutoCharge.create({ data: { id: randomUUID(), autoRenewId: row.id, orgId: f.org.id, amount: 30000, currency: "USD", status, chargedAt: new Date() } })).toMatchObject({ status, invoiceId: null, appliedAt: null });
  });
  test.each([
    { status: "applied", invoice: false, at: false }, { status: "applied", invoice: true, at: false },
    { status: "applied", invoice: false, at: true }, { status: "unapplied", invoice: true, at: true },
    { status: "mismatch", invoice: true, at: true }, { status: "duplicate", invoice: true, at: true },
    { status: "captured", invoice: false, at: false },
  ])("rule 41: rejects invalid charge application %j", async ({ status, invoice: hasInvoice, at }) => {
    const row = await db.billingAutoRenew.create({ data: renew() }); const inv = await invoice();
    await expect(run(db.billingAutoCharge.create({ data: { id: randomUUID(), autoRenewId: row.id, orgId: f.org.id, amount: 30000, currency: "USD", status,
      invoiceId: hasInvoice ? inv.id : null, appliedAt: at ? new Date() : null, chargedAt: new Date() } }))).rejects.toThrow();
  });
  test.each(["unapplied", "mismatch", "duplicate"])("rule 41 data CHECK: %s is not applied unless BOTH invoice and appliedAt are set", async (status) => {
    const row = await db.billingAutoRenew.create({ data: renew() }); const inv = await invoice();
    const base = { autoRenewId: row.id, orgId: f.org.id, amount: 30000, currency: "USD", status, chargedAt: new Date() };
    // The documented biconditional checks the conjunction, and deliberately does not ban lone metadata fields.
    expect(await db.billingAutoCharge.create({ data: { ...base, id: randomUUID(), invoiceId: inv.id } })).toMatchObject({ status, invoiceId: inv.id, appliedAt: null });
    expect(await db.billingAutoCharge.create({ data: { ...base, id: randomUUID(), appliedAt: new Date() } })).toMatchObject({ status, invoiceId: null, appliedAt: expect.any(Date) });
  });
  test.each([0, -1])("rule 41: charge amount %s refused", async (amount) => {
    const row = await db.billingAutoRenew.create({ data: renew() });
    await expect(run(db.billingAutoCharge.create({ data: { id: randomUUID(), autoRenewId: row.id, orgId: f.org.id, amount, currency: "USD", status: "unapplied", chargedAt: new Date() } }))).rejects.toThrow();
  });
  test("rule 41: at most one applied charge per invoice and payment id", async () => {
    const row = await db.billingAutoRenew.create({ data: renew() }); const inv = await invoice();
    const data = { id: randomUUID(), autoRenewId: row.id, orgId: f.org.id, amount: 30000, currency: "USD", status: "applied", invoiceId: inv.id, chargedAt: new Date(), appliedAt: new Date() };
    await db.billingAutoCharge.create({ data });
    await expect(run(db.billingAutoCharge.create({ data: { ...data, id: randomUUID() } }))).rejects.toThrow();
    await expect(run(db.billingAutoCharge.create({ data: { ...data, invoiceId: null, appliedAt: null, status: "unapplied" } }))).rejects.toThrow();
  });
  test("rule 42: many unapplied charges may wait with NULL invoice ids", async () => {
    const row = await db.billingAutoRenew.create({ data: renew() });
    for (let i = 0; i < 3; i++) await db.billingAutoCharge.create({ data: { id: randomUUID(), autoRenewId: row.id, orgId: f.org.id, amount: 30000, currency: "USD", status: "unapplied", chargedAt: new Date() } });
    expect(await db.billingAutoCharge.count({ where: { autoRenewId: row.id } })).toBe(3);
  });
  test("rule 41: charge cannot name an unknown auto-renew or invoice", async () => {
    const row = await db.billingAutoRenew.create({ data: renew() });
    const data = { id: randomUUID(), autoRenewId: row.id, orgId: f.org.id, amount: 30000, currency: "USD", status: "unapplied", chargedAt: new Date() };
    await expect(run(db.billingAutoCharge.create({ data: { ...data, autoRenewId: "missing-renew" } }))).rejects.toThrow();
    await expect(run(db.billingAutoCharge.create({ data: { ...data, status: "applied", invoiceId: "missing-invoice", appliedAt: new Date() } }))).rejects.toThrow();
  });
  test.each([
    { paymentLinkId: null, razorpaySubscriptionId: null }, { paymentLinkId: "plink-test", razorpaySubscriptionId: "sub-test" },
  ])("rule 41: BillingPayment rejects zero or two sources %j", async (source) => {
    const inv = await invoice();
    await expect(run(db.billingPayment.create({ data: { id: randomUUID(), invoiceId: inv.id, orgId: f.org.id, status: "applied", amount: 30000, currency: "USD", paidAt: new Date(), ...source } }))).rejects.toThrow();
  });
  test.each([
    { paymentLinkId: "plink-test", razorpaySubscriptionId: null }, { paymentLinkId: null, razorpaySubscriptionId: "sub-test" },
  ])("rule 41: BillingPayment accepts exactly one source %j", async (source) => {
    const inv = await invoice();
    expect(await db.billingPayment.create({ data: { id: randomUUID(), invoiceId: inv.id, orgId: f.org.id, status: "applied", amount: 30000, currency: "USD", paidAt: new Date(), ...source } })).toMatchObject(source);
  });
  test("rules 41,49: deleting billed org cascades auto-renew, charges and payments", async () => {
    const row = await db.billingAutoRenew.create({ data: renew() }); const inv = await invoice(); const id = randomUUID();
    await db.billingAutoCharge.create({ data: { id, autoRenewId: row.id, orgId: f.org.id, amount: 30000, currency: "USD", status: "applied", invoiceId: inv.id, chargedAt: new Date(), appliedAt: new Date() } });
    await db.billingPayment.create({ data: { id, invoiceId: inv.id, orgId: f.org.id, status: "applied", amount: 30000, currency: "USD", paidAt: new Date(), razorpaySubscriptionId: row.razorpaySubscriptionId } });
    await db.orgBilling.delete({ where: { orgId: f.org.id } });
    expect(await db.billingAutoRenew.count({ where: { orgId: f.org.id } })).toBe(0);
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(0);
    expect(await db.billingPayment.count({ where: { orgId: f.org.id } })).toBe(0);
  });
});
