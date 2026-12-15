import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "./minutes-test-db";
import { AUTO_RENEW_GRACE_MS, autoRenewWaitsUntil, cardLabel, payingAutoRenew, PAYING_STATUSES } from "@/lib/billing/autorenew-state";
import type { BillingInvoice } from "@/lib/generated/prisma/client";

type DueInvoice = Pick<BillingInvoice, "orgId" | "kind" | "subscriptionId" | "periodStart" | "issuedAt" | "dueDate">;
const FIRST = new Date("2099-12-11T06:00:00Z");
const GRACE_END = new Date("2099-12-18T00:00:00Z");
const DAY = 86_400_000;

describe("auto-renew pure display and UTC grace dates", () => {
  test("rule 45: grace is exactly four days after overdue midnight", () => {
    expect(AUTO_RENEW_GRACE_MS).toBe(4 * DAY);
    expect(PAYING_STATUSES).toEqual(["authenticated", "active", "pending"]);
  });
  test.each(["2099-12-13T00:00:00Z", "2099-12-13T23:59:59.999Z", "2099-12-14T04:30:00+05:30"])("rule 45: due date %s ends grace at UTC midnight", (due) => {
    expect(autoRenewWaitsUntil(new Date(due))).toEqual(GRACE_END);
  });
  test.each([
    ["2028-02-25", "2028-03-01"], ["2027-02-25", "2027-03-02"], ["2099-12-29", "2100-01-03"], ["2026-04-28", "2026-05-03"],
  ])("rule 45: due %s crosses calendar boundary to %s", (due, expected) => {
    expect(autoRenewWaitsUntil(new Date(due))).toEqual(new Date(expected));
  });
  test.each([
    [null, "saved card"], [{ cardNetwork: null, cardLast4: null }, "saved card"],
    [{ cardNetwork: "Visa", cardLast4: null }, "saved card"], [{ cardNetwork: null, cardLast4: "0008" }, "card ending 0008"],
    [{ cardNetwork: "MasterCard", cardLast4: "0008" }, "MasterCard card ending 0008"],
  ] as const)("rule 47: card label handles %j", (card, expected) => {
    expect(cardLabel(card)).toBe(expected);
  });
});

describe.skipIf(!localMinutesDb)("payingAutoRenew boundaries (rules 44–46)", () => {
  let f: MinutesFixture;
  let renewId: string;
  const invoice = (patch: Partial<DueInvoice> = {}): DueInvoice => ({
    orgId: f.org.id, kind: "renewal", subscriptionId: `paid-${f.org.id}`, periodStart: new Date("2099-12-11"), issuedAt: new Date("2099-12-11T00:00:05Z"), dueDate: new Date("2099-12-13"), ...patch,
  });
  beforeEach(async () => {
    f = minutesFixture(); await f.create();
    await db.orgBilling.create({ data: { orgId: f.org.id, meteroidCustomerId: `customer-${f.org.id}`, plan: "paid", paidSubscriptionId: `paid-${f.org.id}` } });
    renewId = randomUUID();
    await db.billingAutoRenew.create({ data: { id: renewId, orgId: f.org.id, razorpaySubscriptionId: randomUUID(), razorpayPlanId: "plan-test", meteroidSubscriptionId: `paid-${f.org.id}`,
      amount: 30000, currency: "USD", status: "active", firstChargeAt: FIRST } });
  });
  afterEach(async () => { await f.clean(); });
  test.each(["authenticated", "active", "pending"])("rule 44: %s can pay its renewal", async (status) => {
    await db.billingAutoRenew.update({ where: { id: renewId }, data: { status } });
    expect(await payingAutoRenew(invoice(), FIRST)).toMatchObject({ id: renewId, status });
  });
  test.each(["created", "halted", "paused", "ended"])("rules 44–46: %s cannot pay renewal", async (status) => {
    await db.billingAutoRenew.update({ where: { id: renewId }, data: { status, ...(status === "ended" ? { endedAt: FIRST, endReason: "stopped" } : {}) } });
    expect(await payingAutoRenew(invoice(), FIRST)).toBeNull();
  });
  test.each(["upgrade", "pack", "other"])("rule 44: %s never paid by auto-renew", async (kind) => {
    expect(await payingAutoRenew(invoice({ kind }), FIRST)).toBeNull();
  });
  test.each([null, "other-subscription"])("rule 44: subscription %j cannot borrow auto-renew", async (subscriptionId) => {
    expect(await payingAutoRenew(invoice({ subscriptionId }), FIRST)).toBeNull();
  });
  test("rule 44: another org cannot borrow auto-renew even with the same Meteroid subscription id", async () => {
    expect(await payingAutoRenew(invoice({ orgId: "another-org" }), FIRST)).toBeNull();
  });
  test("rule 44: no auto-renew row means Pay now", async () => {
    await db.billingAutoRenew.delete({ where: { id: renewId } });
    expect(await payingAutoRenew(invoice(), FIRST)).toBeNull();
  });
  test.each([
    ["2099-12-09T05:59:59.999Z", false], ["2099-12-09T06:00:00.000Z", true],
    ["2099-12-09T06:00:00.001Z", true], ["2099-12-11T00:00:00Z", true], ["2100-01-11T00:00:00Z", true],
  ] as const)("rule 44: period starting %s is auto-paid=%s at firstChargeAt minus two days", async (starts, expected) => {
    expect(Boolean(await payingAutoRenew(invoice({ periodStart: new Date(starts) }), FIRST))).toBe(expected);
  });
  test.each([
    ["2099-12-09T05:59:59.999Z", false], ["2099-12-09T06:00:00.000Z", true], ["2099-12-11T00:00:00Z", true],
  ] as const)("rule 44: without periodStart falls back to issuedAt %s (auto-paid=%s)", async (issued, expected) => {
    expect(Boolean(await payingAutoRenew(invoice({ periodStart: null, issuedAt: new Date(issued) }), FIRST))).toBe(expected);
  });
  test("rule 44: an old period cannot be rescued by a recent issuedAt", async () => {
    expect(await payingAutoRenew(invoice({ periodStart: new Date("2099-11-11"), issuedAt: FIRST }), FIRST)).toBeNull();
  });
  test.each(["authenticated", "active", "pending"])("rule 45: %s pays until one millisecond before grace ends", async (status) => {
    await db.billingAutoRenew.update({ where: { id: renewId }, data: { status } });
    expect(await payingAutoRenew(invoice(), new Date(GRACE_END.getTime() - 1))).toMatchObject({ id: renewId });
    expect(await payingAutoRenew(invoice(), GRACE_END)).toBeNull();
    expect(await payingAutoRenew(invoice(), new Date(GRACE_END.getTime() + 1))).toBeNull();
  });
  test("rule 44: before the scheduled first charge, the renewal already waits for auto-renew", async () => {
    expect(await payingAutoRenew(invoice(), new Date(FIRST.getTime() - DAY))).toMatchObject({ id: renewId });
  });
});
