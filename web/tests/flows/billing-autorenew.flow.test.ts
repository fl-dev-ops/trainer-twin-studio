import "./flow-env";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { http, HttpResponse } from "msw";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "../lib/minutes-test-db";
import { fundOrg } from "../setup/meteroid";
import { outsideServices, razorpayWebhook } from "./harness";
import { sellerReply } from "../setup/billing-meteroid-fixture";
import { billingOverview, invoiceIssuedEmail, invoiceOverdue, invoicePayNowEmail, invoicePaid, invoiceReminder, paidSubscriptionEnded, syncInvoice, syncOrgInvoices } from "@/lib/billing/billing";
import { ensurePaymentLink } from "@/lib/billing/razorpay";
import { applyCharge, applyCharges, cardChangeFor, cardChanged, syncAutoRenew, turnOffAutoRenew, turnOnAutoRenew } from "@/lib/billing/autorenew";
import { payingAutoRenew, autoRenewWaitsUntil } from "@/lib/billing/autorenew-state";
import { Prisma } from "@/lib/generated/prisma/client";

/**
 * Auto-renew (specs/billing.md rules 38–52), real DB; Meteroid, Razorpay and Resend faked (MSW). Razorpay's own page
 * (saving the card) is a person's step: here its result arrives as Razorpay's webhooks, as it does in production.
 */

const starts: { name: string; id: string }[] = [];
mock.module("workflow/api", () => ({ start: async (fn: { name: string }, [id]: [string]) => {
  starts.push({ name: fn.name, id });
  if (fn.name === "invoiceIssued") { await ensurePaymentLink(id).catch(() => null); await invoiceIssuedEmail(id); }
  if (fn.name === "invoicePaid") await invoicePaid(id);
  return { runId: `run-${id}` };
} }));
mock.module("@/lib/schedule-org-credits", () => ({ scheduleOrgSync: async () => {}, scheduleOrgUsage: async () => {} }));

// Fake service payloads: loose JSON on purpose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = Record<string, any>;
const details = { legalName: "Renew Ltd", country: "AE", line1: "1 Marina Walk", city: "Dubai", emails: ["accounts@example.com"], phone: "+971501234567" };
const RENEWS_ON = "2099-12-11";
function grpcFields(frame: Buffer) {
  let at = 5; const fields: Record<number, string> = {};
  const integer = () => { let n = 0, shift = 0, b; do { b = frame[at++]; n |= (b & 127) << shift; shift += 7; } while (b & 128); return n; };
  while (at < frame.length) { const tag = integer(); const length = integer(); fields[tag >> 3] = frame.subarray(at, at + length).toString(); at += length; }
  return fields;
}

describe.skipIf(!localMinutesDb)("auto-renew (real DB; MSW Meteroid/Razorpay/Resend)", () => {
  let f: MinutesFixture;
  const outside = outsideServices();
  const invoices = new Map<string, Raw>();
  const plans: Raw[] = [], subs = new Map<string, Raw>(), cancels: string[] = [], marks: Record<number, string>[] = [], links: Raw[] = [];
  const rzpInvoices = new Map<string, Raw[]>(); const payments = new Map<string, Raw>();
  const envNames = ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET", "METEROID_GRPC_URL"];
  const oldEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  let meteroidSub: Raw;
  /** Meteroid reads an invoice as unpaid for a moment after it's marked paid (seen in the lab, 3 Dec). */
  let lag = false;
  const sub = () => `paid-${f.org.id}`;
  const rzpSub = (number: number) => `${f.org.id}-sub_rzp_${number}`;
  const rzpPayment = (id: string) => `${f.org.id}-${id}`;
  const billing = () => db.orgBilling.findUniqueOrThrow({ where: { orgId: f.org.id } });
  const live = () => db.billingAutoRenew.findFirstOrThrow({ where: { orgId: f.org.id }, orderBy: { createdAt: "desc" } });
  const row = (id: string) => db.billingInvoice.findUniqueOrThrow({ where: { id } });
  const emails = (key: string) => outside.emails.filter((email) => email.idempotencyKey?.startsWith(key));

  function invoice(id: string, patch: Raw = {}) {
    const value = {
      id, invoice_number: `INV-${id}`, status: "FINALIZED", payment_status: "UNPAID", invoice_type: "RECURRING", customer_id: `customer_${f.org.id}`, subscription_id: sub(),
      currency: "USD", total: 30000, subtotal: 30000, tax_amount: 0, finalized_at: `${RENEWS_ON}T00:00:05Z`, invoice_date: RENEWS_ON, due_date: "2099-12-13",
      transactions: [], customer_details: { name: details.legalName, email: details.emails[0], billing_address: { line1: details.line1, city: details.city, country: "AE" } },
      line_items: [{ name: "Paid plan", quantity: "1", unit_price: "300", start_date: RENEWS_ON, end_date: "2100-01-11" }], ...patch,
    };
    invoices.set(id, value); return value;
  }
  function markPaid(id: string, reference: string) {
    Object.assign(invoices.get(id)!, { payment_status: "PAID", paid_at: `${RENEWS_ON}T01:00:00Z`, transactions: [...invoices.get(id)!.transactions, { provider_transaction_id: reference, status: "SETTLED", payment_type: "PAYMENT", amount: invoices.get(id)!.total, processed_at: `${RENEWS_ON}T01:00:00Z` }] });
  }
  /** The upgrade, already paid: the org is on Paid, its plan $300/month. */
  async function paidOrg() {
    invoice(`up-${f.org.id}`, { invoice_date: "2099-11-11", finalized_at: "2099-11-11T00:00:05Z", due_date: "2099-11-13", line_items: [{ name: "Paid plan", quantity: "1", unit_price: "300", start_date: "2099-11-11", end_date: RENEWS_ON }] });
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { plan: "trial", paidSubscriptionId: sub() } });
    await syncInvoice(`up-${f.org.id}`, f.org.id);
    markPaid(`up-${f.org.id}`, "bank-001");
    await syncInvoice(`up-${f.org.id}`, f.org.id, true);
    expect(await billing()).toMatchObject({ plan: "paid", paidSubscriptionId: sub() });
  }
  /** Razorpay's webhooks after the customer saved their card on its page. */
  async function cardSaved() {
    const { razorpaySubscriptionId } = await live();
    subs.get(razorpaySubscriptionId)!.status = "authenticated";
    payments.set(rzpPayment("pay_check"), { id: rzpPayment("pay_check"), amount: 50, currency: "USD", status: "refunded", card: { network: "Visa", last4: "4242" }, created_at: 4_000_000_000 });
    return razorpayWebhook("subscription.authenticated", { subscription: { entity: subs.get(razorpaySubscriptionId) }, payment: { entity: payments.get(rzpPayment("pay_check")) } });
  }
  /** Razorpay took the renewal's money (amount in the smallest unit). */
  async function charged(paymentId: string, amount = 30000, currency = "USD", webhook = true) {
    const { razorpaySubscriptionId } = await live();
    const sub = subs.get(razorpaySubscriptionId)!; sub.status = "active"; sub.charge_at = Date.parse("2100-01-11T00:00:00Z") / 1000;
    const payment = { id: paymentId, amount, currency, status: "captured", invoice_id: `inv_${paymentId}`, created_at: Date.parse(`${RENEWS_ON}T00:00:00Z`) / 1000, card: { network: "Visa", last4: "4242" }, base_amount: 2500000, fee: 50000, tax: 9000, method: "card", international: true };
    payments.set(paymentId, payment);
    rzpInvoices.set(razorpaySubscriptionId, [...(rzpInvoices.get(razorpaySubscriptionId) ?? []), { id: `inv_${paymentId}`, status: "paid", amount, currency, payment_id: paymentId, subscription_id: razorpaySubscriptionId }]);
    if (webhook) return razorpayWebhook("subscription.charged", { subscription: { entity: sub }, payment: { entity: payment } });
  }

  beforeEach(async () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_autorenew"; process.env.RAZORPAY_KEY_SECRET = "test-secret"; process.env.RAZORPAY_WEBHOOK_SECRET = "autorenew-webhook-secret"; process.env.METEROID_GRPC_URL = "https://meteroid-grpc.test";
    lag = false;
    starts.length = plans.length = cancels.length = marks.length = links.length = 0; invoices.clear(); subs.clear(); rzpInvoices.clear(); payments.clear();
    outside.start(); f = minutesFixture(); await f.create(); await fundOrg({ orgId: f.org.id, minutes: 0 });
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { billingDetails: details } });
    meteroidSub = { id: sub(), status: "ACTIVE", plan_name: "Renew – $300/month", customer_id: `customer_${f.org.id}`, currency: "USD", period: "MONTHLY", current_period_end: RENEWS_ON };
    outside.use(
      http.post("https://meteroid-grpc.test/meteroid.api.invoicingentities.v1.InvoicingEntitiesService/GetInvoicingEntity", () => new HttpResponse(sellerReply())),
      http.get("https://meteroid.test/api/v1/subscriptions/:id", () => HttpResponse.json(meteroidSub)),
      http.get("https://meteroid.test/api/v1/invoices", () => HttpResponse.json({ data: [...invoices.values()] })),
      http.get("https://meteroid.test/api/v1/invoices/:id", ({ params }) => HttpResponse.json(invoices.get(String(params.id)) ?? {})),
      http.post("https://meteroid-grpc.test/:service/MarkInvoiceAsPaid", async ({ request }) => {
        const fields = grpcFields(Buffer.from(await request.arrayBuffer())); marks.push(fields); if (!lag) markPaid(fields[1], fields[4]);
        return new HttpResponse(null, { headers: { "grpc-status": "0" } });
      }),
      http.post("https://api.razorpay.com/v1/plans", async ({ request }) => { const body = await request.json() as Raw; const plan = { ...body, id: `plan_${plans.length + 1}` }; plans.push(plan); return HttpResponse.json(plan); }),
      http.post("https://api.razorpay.com/v1/subscriptions", async ({ request }) => {
        const body = await request.json() as Raw; const id = rzpSub(subs.size + 1);
        const value = { ...body, id, status: "created", short_url: `https://rzp.io/${id}`, charge_at: body.start_at, paid_count: 0, customer_id: null };
        subs.set(id, value); return HttpResponse.json(value);
      }),
      http.get("https://api.razorpay.com/v1/subscriptions/:id", ({ params }) => HttpResponse.json(subs.get(String(params.id)) ?? {})),
      http.post("https://api.razorpay.com/v1/subscriptions/:id/cancel", ({ params }) => { cancels.push(String(params.id)); subs.get(String(params.id))!.status = "cancelled"; return HttpResponse.json(subs.get(String(params.id))); }),
      http.get("https://api.razorpay.com/v1/invoices", ({ request }) => HttpResponse.json({ items: rzpInvoices.get(new URL(request.url).searchParams.get("subscription_id")!) ?? [] })),
      http.get("https://api.razorpay.com/v1/invoices/:id", ({ params }) => HttpResponse.json([...rzpInvoices.values()].flat().find((i) => i.id === params.id) ?? { id: params.id, subscription_id: null })),
      http.get("https://api.razorpay.com/v1/payments/:id", ({ params }) => HttpResponse.json(payments.get(String(params.id)) ?? {})),
      http.post("https://api.razorpay.com/v1/payment_links", async ({ request }) => { const body = await request.json() as Raw; const link = { ...body, id: `${f.org.id}-plink_${links.length + 1}`, short_url: `https://rzp.io/l${links.length + 1}` }; links.push(link); return HttpResponse.json(link); }),
      http.post("https://api.razorpay.com/v1/payment_links/:id/cancel", ({ params }) => HttpResponse.json({ id: params.id, status: "cancelled" })),
    );
  });
  afterEach(async () => {
    await db.billingAutoCharge.deleteMany({ where: { orgId: f.org.id } });
    await db.billingAutoRenew.deleteMany({ where: { orgId: f.org.id } });
    await f.clean(); outside.stop(); expect(outside.unexpected).toEqual([]); outside.reset(); outside.resetHandlers();
    for (const [name, value] of Object.entries(oldEnv)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });

  test("rule 38: only a Paid org that isn't paused, with details, can turn it on", async () => {
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: "Auto-renew is available on the Paid plan." });
    await paidOrg();
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { pausedAt: new Date() } });
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("paused") });
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { pausedAt: null, billingDetails: Prisma.DbNull } });
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 400 });
    expect(plans).toEqual([]);
  });

  test("rule 39: turning on makes a plan and a subscription following Meteroid's, and returns Razorpay's page (the same until done)", async () => {
    await paidOrg();
    const { checkoutUrl, subscriptionId, notes, keyId } = await turnOnAutoRenew(f.org.id, f.trainer.id);
    expect(checkoutUrl).toBe(`https://rzp.io/${rzpSub(1)}`);
    // Checkout on the Billing page: the card-check payment carries this auto-renew's id (Razorpay links it to nothing else).
    expect({ subscriptionId, keyId, notes }).toEqual({ subscriptionId: rzpSub(1), keyId: "rzp_test_autorenew", notes: { autoRenewId: (await live()).id } });
    expect(plans).toEqual([expect.objectContaining({ period: "monthly", interval: 1, item: expect.objectContaining({ amount: 30000, currency: "USD" }) })]);
    expect(subs.get(rzpSub(1))).toMatchObject({ plan_id: "plan_1", total_count: 1200, customer_notify: 0, start_at: Date.parse(`${RENEWS_ON}T06:00:00Z`) / 1000 });
    expect(await live()).toMatchObject({ status: "created", amount: 30000, currency: "USD", meteroidSubscriptionId: sub(), startedByUserId: f.trainer.id });
    expect((await billingOverview(f.org.id) as Raw).autoRenew).toMatchObject({ status: "created", checkoutUrl });
    expect((await turnOnAutoRenew(f.org.id, f.trainer.id)).checkoutUrl).toBe(checkoutUrl);
    expect(subs.size).toBe(1);
    // Razorpay's page expired before the card was saved: a new one.
    subs.get(rzpSub(1))!.status = "expired";
    expect((await turnOnAutoRenew(f.org.id, f.trainer.id)).checkoutUrl).toBe(`https://rzp.io/${rzpSub(2)}`);
    expect(await db.billingAutoRenew.findMany({ where: { orgId: f.org.id }, orderBy: { createdAt: "asc" }, select: { status: true, endReason: true } }))
      .toEqual([{ status: "ended", endReason: "not_started" }, { status: "created", endReason: null }]);
  });

  test("a Paid subscription Meteroid doesn't have says so (not \"couldn't be reached\")", async () => {
    await paidOrg();
    outside.use(http.get("https://meteroid.test/api/v1/subscriptions/:id", () => HttpResponse.json({ code: "NOT_FOUND", message: "Resource not found" }, { status: 404 })));
    const log = console.error; console.error = () => {};
    try {
      await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: "We couldn't find your plan in our billing system. Contact TrainerTwin." });
    } finally { console.error = log; }
    expect(plans).toEqual([]);
  });

  test("rule 37: a plan billed in another currency than the org's can't auto-renew", async () => {
    await paidOrg();
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { currency: "INR" } });
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409 });
    expect(plans).toEqual([]);
  });

  test("rules 39, 41, 44: card saved, renewal charged: one charge settles the invoice once; no link, no reminder, one email", async () => {
    await paidOrg();
    await turnOnAutoRenew(f.org.id, f.trainer.id);
    await cardSaved(); await cardSaved();
    expect(await live()).toMatchObject({ status: "authenticated", cardNetwork: "Visa", cardLast4: "4242", checkoutUrl: null });
    expect(emails("billing-autorenew-on-")).toHaveLength(1);
    expect(emails("billing-autorenew-on-")[0].text).toContain("to your saved card");
    expect(emails("billing-autorenew-on-")[0].text).not.toMatch(/4242|Visa/);

    // The renewal arrives first; auto-renew will pay it: no payment link, no Pay now, no reminder.
    invoice(`renew-${f.org.id}`);
    await syncInvoice(`renew-${f.org.id}`, f.org.id);
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ kind: "renewal", status: "unpaid", paymentLinkId: null });
    const renewalLinks = () => links.filter((link) => link.reference_id === `renew-${f.org.id}`);
    expect(renewalLinks()).toEqual([]);
    // No issued email: nothing to do yet; the paid email carries the invoice (one email a month).
    expect(outside.emails.filter((email) => email.idempotencyKey?.startsWith(`billing-issued-renew-${f.org.id}`))).toEqual([]);
    expect((await row(`renew-${f.org.id}`)).issuedEmailAt).not.toBeNull();
    expect(await invoiceReminder(`renew-${f.org.id}`, new Date("2099-12-12T09:00:00Z"))).toBe(false);
    expect((await billingOverview(f.org.id) as Raw).dueInvoice).toMatchObject({ autoPay: true, payUrl: null });

    // Razorpay charges the card (webhook twice): Meteroid is marked once; receipt says which card.
    await charged(rzpPayment("pay_renew")); await charged(rzpPayment("pay_renew"));
    expect(marks).toEqual([expect.objectContaining({ 1: `renew-${f.org.id}`, 2: "300.00", 4: rzpPayment("pay_renew") })]);
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ status: "paid", razorpayPaymentId: rzpPayment("pay_renew") });
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: rzpPayment("pay_renew") } })).toMatchObject({ status: "applied", invoiceId: `renew-${f.org.id}` });
    expect(await db.billingPayment.findUniqueOrThrow({ where: { id: rzpPayment("pay_renew") } })).toMatchObject({ status: "applied", razorpaySubscriptionId: rzpSub(1), paymentLinkId: null, feeInr: 50000 });
    const paid = outside.emails.filter((email) => email.idempotencyKey === `billing-paid-renew-${f.org.id}`);
    expect(paid).toHaveLength(1);
    expect(paid[0].subject).toBe("Your TrainerTwin plan has renewed: payment of $300.00 received");
    expect(paid[0].text).toContain("We've charged $300.00 to your saved card");
    expect(paid[0].text).not.toMatch(/4242|Visa/);
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id, status: "applied", invoiceId: `renew-${f.org.id}` } })).toBe(1);
  });

  test("rule 42: a charge before its invoice waits, and settles the invoice as it arrives (one email, the paid one)", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    await charged(rzpPayment("pay_early"));
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: rzpPayment("pay_early") } })).toMatchObject({ status: "unapplied", invoiceId: null });
    expect(marks).toEqual([]);
    invoice(`renew-${f.org.id}`);
    await syncInvoice(`renew-${f.org.id}`, f.org.id);
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ status: "paid", razorpayPaymentId: rzpPayment("pay_early"), issuedEmailAt: expect.any(Date) });
    expect(marks).toHaveLength(1);
    expect(outside.emails.filter((email) => email.idempotencyKey === `billing-issued-renew-${f.org.id}`)).toEqual([]);
    expect(outside.emails.filter((email) => email.idempotencyKey === `billing-paid-renew-${f.org.id}`)).toHaveLength(1);
  });

  test("rule 41: three settlements of one charge at once, while Meteroid still reads unpaid, mark Meteroid once", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    await charged(rzpPayment("pay_race")); // before its invoice: waits
    invoice(`renew-${f.org.id}`);
    lag = true;
    await Promise.all([applyCharges(f.org.id), applyCharges(f.org.id), applyCharge(rzpPayment("pay_race")), syncInvoice(`renew-${f.org.id}`, f.org.id)]);
    expect(marks).toHaveLength(1);
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: rzpPayment("pay_race") } })).toMatchObject({ status: "applied", invoiceId: `renew-${f.org.id}` });
  });

  test("rule 43: a charge that matches no invoice for a day becomes a mismatch to refund", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    await charged(rzpPayment("pay_wrong"), 35000);
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: rzpPayment("pay_wrong") } })).toMatchObject({ status: "unapplied" });
    const log = console.error; console.error = () => {};
    try { await syncAutoRenew(f.org.id, new Date(Date.parse(`${RENEWS_ON}T00:00:00Z`) + 2 * 86_400_000)); } finally { console.error = log; }
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: rzpPayment("pay_wrong") } })).toMatchObject({ status: "mismatch", invoiceId: null });
    expect(marks).toEqual([]);
    // Staff are told once, to refund it; the customer isn't emailed.
    const refund = emails(`billing-refund-needed-${rzpPayment("pay_wrong")}`);
    expect(refund).toHaveLength(1);
    expect(refund[0]).toMatchObject({ to: ["devops@foreverlearning.in"], subject: "Refund needed: $350.00 auto-renew charge for Minutes test" });
    expect(refund[0].text).toContain(`https://dashboard.razorpay.com/app/payments/${rzpPayment("pay_wrong")}`);
    expect(outside.emails.filter((email) => email.to.includes("accounts@example.com") && /refund/i.test(email.subject))).toEqual([]);
    expect((await row(`renew-${f.org.id}`)).status).toBe("unpaid");
  });

  test("rules 45, 46: a failed card is retried without pausing; retries used up, the renewal goes back to Pay now and pauses", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    const { razorpaySubscriptionId } = await live();
    subs.get(razorpaySubscriptionId)!.status = "pending";
    await razorpayWebhook("subscription.pending", { subscription: { entity: subs.get(razorpaySubscriptionId) } });
    await razorpayWebhook("subscription.pending", { subscription: { entity: subs.get(razorpaySubscriptionId) } });
    expect((await billingOverview(f.org.id) as Raw).autoRenew).toMatchObject({ status: "retrying" });
    expect(emails("billing-autorenew-failed-")).toHaveLength(1);
    // The last day before it pauses: due 13 Dec, overdue from 14 Dec, 4 days more: pauses 18 Dec 00:00 UTC, so pay by 17 Dec.
    expect(emails("billing-autorenew-failed-")[0].text).toContain("Pay by: 17 Dec 2099");
    expect(emails("billing-autorenew-failed-")[0].text).toContain("before 17 Dec 2099");
    expect(emails("billing-autorenew-failed-")[0].text).not.toMatch(/4242|Visa/);
    // Past its due date while Razorpay retries: not paused.
    expect(await invoiceOverdue(`renew-${f.org.id}`, new Date("2099-12-15T09:00:00Z"))).toMatchObject({ action: "none" });
    expect((await billing()).pausedAt).toBeNull();
    // Razorpay gives up: a payment link, and the org is paused (it's past due) with the paused email.
    subs.get(razorpaySubscriptionId)!.status = "halted";
    await razorpayWebhook("subscription.halted", { subscription: { entity: subs.get(razorpaySubscriptionId) } });
    const link = links.find((value) => value.reference_id === `renew-${f.org.id}`)!;
    expect((await row(`renew-${f.org.id}`)).paymentLinkId).toBe(link.id);
    // Past due (Razorpay halts about 3 days after the charge day): no longer waiting, so it pauses.
    expect(await invoiceOverdue(`renew-${f.org.id}`, new Date("2099-12-15T09:00:00Z"))).toMatchObject({ action: "paused" });
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ overdueEmailAt: expect.any(Date) });
    expect((await billing()).pausedAt).not.toBeNull();
    const paused = outside.emails.find((email) => email.idempotencyKey === `billing-paused-renew-${f.org.id}`)!;
    expect(paused.text).toContain(`Pay online: ${link.short_url}`);
    expect(paused.text).toContain("We couldn't collect the payment for your plan renewal");
    expect((await billingOverview(f.org.id) as Raw).autoRenew).toMatchObject({ status: "stopped" });
  });

  test("rule 51: a late 'activated' after 'pending' doesn't hide the failure (Razorpay's status now wins)", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const { razorpaySubscriptionId } = await live();
    subs.get(razorpaySubscriptionId)!.status = "pending";
    await razorpayWebhook("subscription.pending", { subscription: { entity: { ...subs.get(razorpaySubscriptionId), status: "pending" } } });
    // The 'activated' from a moment earlier arrives last.
    await razorpayWebhook("subscription.activated", { subscription: { entity: { ...subs.get(razorpaySubscriptionId), status: "active" } } });
    expect(await live()).toMatchObject({ status: "pending" });
  });

  test("rule 45: never waits more than 4 days past due; then the paused email can be paid (the card couldn't be updated)", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    expect(links.filter((link) => link.reference_id === `renew-${f.org.id}`)).toEqual([]);
    expect(await invoiceOverdue(`renew-${f.org.id}`, new Date("2099-12-17T23:00:00Z"))).toMatchObject({ action: "none" });
    expect(await invoiceOverdue(`renew-${f.org.id}`, new Date("2099-12-19T01:00:00Z"))).toMatchObject({ action: "paused" });
    const link = links.find((value) => value.reference_id === `renew-${f.org.id}`)!;
    expect(link).toBeDefined();
    expect(outside.emails.find((email) => email.idempotencyKey === `billing-paused-renew-${f.org.id}`)?.text).toContain(`Pay online: ${link.short_url}`);
  });

  test("rule 40: turning off cancels the Razorpay subscription, emails once, and renewals go back to Pay now", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    expect(links.filter((link) => link.reference_id === `renew-${f.org.id}`)).toEqual([]);
    await turnOffAutoRenew(f.org.id);
    expect(cancels).toEqual([rzpSub(1)]);
    expect(await live()).toMatchObject({ status: "ended", endReason: "turned_off" });
    expect(emails("billing-autorenew-off-")).toHaveLength(1);
    const link = links.find((value) => value.reference_id === `renew-${f.org.id}`)!;
    expect((await row(`renew-${f.org.id}`)).paymentLinkId).toBe(link.id);
    // Not due yet: its invoice email goes now, with Pay now (the first one was skipped while auto-renew was to pay it).
    const payNow = emails(`billing-issued-renew-${f.org.id}`);
    expect(payNow).toHaveLength(1);
    expect(payNow[0].idempotencyKey).toBe(`billing-issued-renew-${f.org.id}-paynow`);
    expect(payNow[0].text).toContain(`Pay online: ${link.short_url}`);
    expect(payNow[0].text).not.toContain("Auto-renew is on");
    await expect(turnOffAutoRenew(f.org.id)).rejects.toMatchObject({ status: 409 });
    // Razorpay's late cancelled event changes nothing more (no "stopped" email).
    await razorpayWebhook("subscription.cancelled", { subscription: { entity: subs.get(rzpSub(1)) } });
    expect(emails("billing-autorenew-stopped-")).toEqual([]);
  });

  test("rule 46: back to Pay now, an overdue renewal gets only the paused email, and a paid or linkless one none", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `renew-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id);
    expect(await invoicePayNowEmail(id)).toBe(false); // no link yet: auto-renew still pays it
    await turnOffAutoRenew(f.org.id);
    expect(emails(`billing-issued-${id}`)).toHaveLength(1);
    // Overdue (from 14 Dec): the paused email covers it.
    expect(await invoicePayNowEmail(id, new Date("2099-12-14T00:00:00Z"))).toBe(false);
    await db.billingInvoice.update({ where: { id }, data: { status: "paid" } });
    expect(await invoicePayNowEmail(id)).toBe(false);
    expect(emails(`billing-issued-${id}`)).toHaveLength(1);
  });

  test("rule 48: the bank or cardholder cancelling stops auto-renew with one email", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    subs.get(rzpSub(1))!.status = "cancelled";
    await razorpayWebhook("subscription.cancelled", { subscription: { entity: subs.get(rzpSub(1)) } });
    await razorpayWebhook("subscription.cancelled", { subscription: { entity: subs.get(rzpSub(1)) } });
    expect(await live()).toMatchObject({ status: "ended", endReason: "stopped" });
    expect(emails("billing-autorenew-stopped-")).toHaveLength(1);
  });

  test("rule 49: the Paid plan ending cancels auto-renew", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    expect(await paidSubscriptionEnded(sub())).toBe(true);
    expect(cancels).toEqual([rzpSub(1)]);
    expect(await live()).toMatchObject({ status: "ended", endReason: "plan_ended" });
  });

  test("rule 31: a Pay now payment on an invoice auto-renew already settled is a duplicate", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    await db.billingInvoice.update({ where: { id: `renew-${f.org.id}` }, data: { paymentLinkId: `${f.org.id}-plink_old`, paymentLinkUrl: "https://rzp.io/old" } });
    await charged(rzpPayment("pay_card"));
    payments.set(rzpPayment("pay_link"), { id: rzpPayment("pay_link"), amount: 30000, currency: "USD", status: "captured", method: "card", created_at: Date.parse(`${RENEWS_ON}T02:00:00Z`) / 1000 });
    const log = console.error; console.error = () => {};
    try {
      const result = await razorpayWebhook("payment_link.paid", { payment_link: { entity: { id: `${f.org.id}-plink_old`, notes: { invoiceId: `renew-${f.org.id}` } } }, payment: { entity: { id: rzpPayment("pay_link"), amount: 30000, currency: "USD" } } });
      expect(result.body).toMatchObject({ result: { status: "duplicate" } });
    } finally { console.error = log; }
    expect(marks).toHaveLength(1);
  });

  test("rule 52: the daily check records a charge whose webhook was lost, and settles it", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    await charged(rzpPayment("pay_lost"), 30000, "USD", false);
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(0);
    await syncOrgInvoices(f.org.id);
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ status: "paid", razorpayPaymentId: rzpPayment("pay_lost") });
    expect(await live()).toMatchObject({ status: "active" });
    expect(marks).toHaveLength(1);
  });

  test("rule 47: a changed card is shown only when the payment is this subscription's", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    payments.set(rzpPayment("pay_other"), { id: rzpPayment("pay_other"), amount: 50, currency: "USD", status: "refunded", invoice_id: "inv_other", card: { network: "Mastercard", last4: "5558" } });
    await expect(cardChanged(f.org.id, rzpPayment("pay_other"))).rejects.toMatchObject({ status: 404 });
    payments.set(rzpPayment("pay_change"), { id: rzpPayment("pay_change"), amount: 50, currency: "USD", status: "refunded", invoice_id: "inv_change", card: { network: "Mastercard", last4: "0008" } });
    rzpInvoices.set(rzpSub(1), [{ id: "inv_change", status: "paid", amount: 50, currency: "USD", payment_id: rzpPayment("pay_change"), subscription_id: rzpSub(1) }]);
    await cardChanged(f.org.id, rzpPayment("pay_change"));
    expect(await live()).toMatchObject({ cardNetwork: "Mastercard", cardLast4: "0008" });
    // A real card-change payment is linked to nothing on Razorpay's side: the checkout's notes name the auto-renew.
    payments.set(rzpPayment("pay_notes"), { id: rzpPayment("pay_notes"), amount: 50, currency: "USD", status: "refunded", invoice_id: null, notes: { autoRenewId: (await live()).id }, card: { network: "Visa", last4: "1111" } });
    await cardChanged(f.org.id, rzpPayment("pay_notes"));
    expect(await live()).toMatchObject({ cardNetwork: "Visa", cardLast4: "1111" });
    payments.set(rzpPayment("pay_forged"), { id: rzpPayment("pay_forged"), amount: 50, currency: "USD", status: "refunded", invoice_id: null, notes: { autoRenewId: "someone-elses" }, card: { network: "Visa", last4: "9999" } });
    await expect(cardChanged(f.org.id, rzpPayment("pay_forged"))).rejects.toMatchObject({ status: 404 });
    // The refunded card check is not a renewal charge: the daily check doesn't record it.
    await applyCharges(f.org.id); await syncAutoRenew(f.org.id);
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(0);
  });
  test.each([
    ["CANCELLED", "ended"], ["ENDED", "ended"], ["DRAFT", "non-live"],
  ])("rule 39: refuses %s Meteroid subscription (%s)", async (status) => {
    await paidOrg(); meteroidSub.status = status;
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no next renewal") });
    expect(plans).toEqual([]); expect(subs.size).toBe(0);
  });

  test.each(["ACTIVE", "PENDING_ACTIVATION", "PENDING_CHARGE"])("rule 39: accepts live Meteroid status %s", async (status) => {
    await paidOrg(); meteroidSub.status = status;
    await turnOnAutoRenew(f.org.id, f.trainer.id); expect(await live()).toMatchObject({ status: "created" });
  });

  test.each([null, "DAILY", "WEEKLY", "UNKNOWN"])("rule 38: refuses unsupported period %s", async (period) => {
    await paidOrg(); meteroidSub.period = period;
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("billing period") });
    expect(subs.size).toBe(0);
  });

  test.each([
    ["MONTHLY", "monthly", 1, 1200], ["QUARTERLY", "monthly", 3, 400],
    ["SEMIANNUAL", "monthly", 6, 200], ["ANNUAL", "yearly", 1, 100],
  ])("rule 39: %s maps to Razorpay %s x %i and %i charges", async (period, razorpayPeriod, interval, count) => {
    await paidOrg(); meteroidSub.period = period;
    await turnOnAutoRenew(f.org.id, f.trainer.id);
    expect(plans[0]).toMatchObject({ period: razorpayPeriod, interval, item: { amount: 30000, currency: "USD" }, notes: { orgId: f.org.id, meteroidSubscriptionId: sub() } });
    expect(subs.get(rzpSub(1))).toMatchObject({ total_count: count, customer_notify: 0, start_at: Date.parse(`${RENEWS_ON}T06:00:00Z`) / 1000, notes: { orgId: f.org.id, meteroidSubscriptionId: sub() } });
  });

  test("rule 39: refuses a live plan without a next renewal", async () => {
    await paidOrg(); meteroidSub.current_period_end = null;
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no next renewal") });
    expect(subs.size).toBe(0);
  });

  test("rule 38: unsupported org currency is refused before provider writes", async () => {
    await paidOrg(); await db.orgBilling.update({ where: { orgId: f.org.id }, data: { currency: "EUR" } });
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("EUR") });
    expect(plans).toEqual([]);
  });

  test("rule 39: refuses a plan without a non-void plan invoice", async () => {
    await paidOrg(); await db.billingInvoice.updateMany({ where: { orgId: f.org.id }, data: { status: "void" } });
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no invoice yet") });
    expect(plans).toEqual([]);
  });

  test.each(["invoice", "subscription"])("rule 37: refuses currency mismatch from the %s", async (source) => {
    await paidOrg();
    if (source === "invoice") await db.billingInvoice.updateMany({ where: { orgId: f.org.id }, data: { currency: "INR" } });
    else meteroidSub.currency = "INR";
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("currency") });
    expect(plans).toEqual([]);
  });

  test.each([[-1, false], [0, true], [1, true]])("rule 39: first charge one hour away plus %i ms is allowed=%s", async (offset, allowed) => {
    await paidOrg(); const first = Date.parse(`${RENEWS_ON}T06:00:00Z`);
    const now = spyOn(Date, "now").mockReturnValue(first - 3_600_000 - Number(offset));
    try {
      if (allowed) await turnOnAutoRenew(f.org.id, f.trainer.id);
      else await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("within the hour") });
    } finally { now.mockRestore(); }
    expect(subs.size).toBe(allowed ? 1 : 0);
  });

  test("rule 39: price is the latest non-void upgrade or renewal, ignoring newer pack, other and void invoices", async () => {
    await paidOrg();
    const base = await row(`up-${f.org.id}`);
    for (const [kind, status, totalCents, day] of [["renewal", "paid", 32000, 12], ["renewal", "void", 99000, 13], ["pack", "unpaid", 2500, 14], ["other", "unpaid", 70000, 15]] as const) {
      await db.billingInvoice.create({ data: { ...base, paymentLinkId: null, paymentLinkUrl: null, id: `${kind}-${day}-${f.org.id}`, kind, status, totalCents, number: `${kind}-${day}`, issuedAt: new Date(`2099-11-${day}T00:00:00Z`), razorpayPaymentId: null } });
    }
    await turnOnAutoRenew(f.org.id, f.trainer.id);
    expect(plans[0].item.amount).toBe(32000); expect((await live()).amount).toBe(32000);
  });

  test("rule 39: concurrent turn-ons create one live row and one provider subscription", async () => {
    await paidOrg();
    const results = await Promise.all(Array.from({ length: 12 }, () => turnOnAutoRenew(f.org.id, f.trainer.id)));
    expect(new Set(results.map((r) => r.subscriptionId)).size).toBe(1);
    expect(subs.size).toBe(1); expect(plans).toHaveLength(1);
    expect(await db.billingAutoRenew.count({ where: { orgId: f.org.id, status: { not: "ended" } } })).toBe(1);
  });

  test("rule 39: turn-on while on refuses 409 without creating another plan", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: "Auto-renew is already on." });
    expect(plans).toHaveLength(1); expect(subs.size).toBe(1);
  });

  test.each(["cancelled", "expired", "completed"])("rule 39: abandoned created subscription %s can be replaced", async (status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id);
    const previous = await live(); subs.get(previous.razorpaySubscriptionId)!.status = status;
    const next = await turnOnAutoRenew(f.org.id, f.trainer.id);
    expect(next.subscriptionId).not.toBe(previous.razorpaySubscriptionId);
    expect(await db.billingAutoRenew.findUniqueOrThrow({ where: { id: previous.id } })).toMatchObject({ status: "ended", endReason: "not_started", checkoutUrl: null });
  });

  test("rule 40: abandoning checkout ends not_started with no off email", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await turnOffAutoRenew(f.org.id);
    expect(await live()).toMatchObject({ status: "ended", endReason: "not_started", endedAt: expect.any(Date) });
    expect(emails("billing-autorenew-off-")).toEqual([]); expect(cancels).toEqual([rzpSub(1)]);
  });

  test.each(["cancelled", "completed", "expired"])("rule 40: cancellation tolerates already %s at Razorpay", async (status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    subs.get(rzpSub(1))!.status = status;
    outside.use(http.post("https://api.razorpay.com/v1/subscriptions/:id/cancel", () => HttpResponse.json({ error: { description: "already ended" } }, { status: 400 })));
    await turnOffAutoRenew(f.org.id);
    expect(await live()).toMatchObject({ status: "ended", endReason: "turned_off" }); expect(emails("billing-autorenew-off-")).toHaveLength(1);
  });

  test("rule 40: provider cancellation failure returns 502 and preserves row, links and emails", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id); const before = await live();
    outside.use(http.post("https://api.razorpay.com/v1/subscriptions/:id/cancel", () => HttpResponse.json({ error: { description: "temporary error" } }, { status: 503 })));
    await expect(turnOffAutoRenew(f.org.id)).rejects.toMatchObject({ status: 502 });
    expect(await live()).toEqual(before); expect(emails("billing-autorenew-off-")).toEqual([]);
    expect((await row(`renew-${f.org.id}`)).paymentLinkId).toBeNull();
  });

  test("rule 40: turn-off when off refuses 409", async () => {
    await expect(turnOffAutoRenew(f.org.id)).rejects.toMatchObject({ status: 409 }); expect(cancels).toEqual([]);
  });

  test.each(["upgrade", "pack", "other", "other-subscription", "wrong-amount", "wrong-currency"])("rule 41: charge never settles %s", async (variant) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `excluded-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id);
    await db.billingInvoice.update({ where: { id }, data: variant === "other-subscription" ? { subscriptionId: "another-subscription" } : variant === "wrong-amount" ? { totalCents: 29999 } : variant === "wrong-currency" ? { currency: "INR" } : { kind: variant } });
    await charged(`pay-excluded-${f.org.id}`);
    expect(marks).toEqual([]); expect((await row(id)).status).toBe("unpaid");
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: `pay-excluded-${f.org.id}` } })).toMatchObject({ status: "unapplied", invoiceId: null });
  });

  test("rule 41: settles the oldest matching unpaid renewal, one invoice per charge", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    for (const [name, day] of [["new", "12"], ["old", "11"], ["oldest-wrong", "10"]]) {
      const id = `${name}-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id);
      await db.billingInvoice.update({ where: { id }, data: { issuedAt: new Date(`2099-12-${day}T00:00:00Z`), ...(name === "oldest-wrong" ? { totalCents: 29999 } : {}) } });
    }
    await charged(`pay-oldest-${f.org.id}`);
    expect(marks).toEqual([expect.objectContaining({ 1: `old-${f.org.id}` })]);
    expect((await row(`new-${f.org.id}`)).status).toBe("unpaid");
  });

  test.each(["PAID", "VOID"])("rule 41: Meteroid already %s refreshes without consuming the charge", async (status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `renew-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id);
    if (status === "PAID") markPaid(id, "bank-another"); else invoices.get(id)!.status = "VOID";
    const paymentId = `pay-prepaid-${f.org.id}`; await charged(paymentId);
    expect(marks).toEqual([]); expect((await row(id)).status).toBe(status === "PAID" ? "paid" : "void");
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status: "unapplied", invoiceId: null });
  });

  test("rule 41: Meteroid already has this reference, so record settlement without another mark", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `renew-${f.org.id}`, paymentId = `pay-reference-${f.org.id}`;
    invoice(id); await syncInvoice(id, f.org.id); markPaid(id, paymentId); await charged(paymentId);
    expect(marks).toEqual([]); expect(await row(id)).toMatchObject({ status: "paid", razorpayPaymentId: paymentId });
    expect(await db.billingPayment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status: "applied", paymentLinkId: null, razorpaySubscriptionId: rzpSub(1) });
  });

  test("rule 41: failed Meteroid mark leaves no accepted payment or applied charge", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-mark-fails-${f.org.id}`; await charged(paymentId);
    const id = `renew-${f.org.id}`; invoice(id);
    const base = await row(`up-${f.org.id}`);
    await db.billingInvoice.create({ data: { ...base, paymentLinkId: null, paymentLinkUrl: null, id, number: `INV-${id}`, kind: "renewal", status: "unpaid", paidAt: null, razorpayPaymentId: null } });
    outside.use(http.post("https://meteroid-grpc.test/:service/MarkInvoiceAsPaid", () => new HttpResponse(null, { headers: { "grpc-status": "14", "grpc-message": "unavailable" } })));
    await expect(applyCharge(paymentId)).rejects.toThrow();
    expect((await row(id)).razorpayPaymentId).toBeNull();
    expect(await db.billingPayment.findUnique({ where: { id: paymentId } })).toBeNull();
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status: "unapplied", appliedAt: null, invoiceId: null });
  });

  test.each(["authorized", "failed", "refunded", "created"])("rule 41: %s payment does not become an auto charge", async (status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-notcaptured-${f.org.id}`;
    await razorpayWebhook("subscription.charged", { subscription: { entity: subs.get(rzpSub(1)) }, payment: { entity: { id: paymentId, status, amount: 30000, currency: "USD", created_at: Date.parse(`${RENEWS_ON}T00:00:00Z`) / 1000 } } });
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(0); expect(marks).toEqual([]);
  });

  test("rules 41, 42: twenty concurrent webhooks, apply calls and invoice syncs mark once while Meteroid lags", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-many-${f.org.id}`, id = `renew-${f.org.id}`;
    await charged(paymentId); invoice(id); lag = true;
    const subState = subs.get(rzpSub(1)), payment = payments.get(paymentId);
    await Promise.all(Array.from({ length: 20 }, (_, n) => n % 4 === 0 ? applyCharge(paymentId) : n % 4 === 1 ? applyCharges(f.org.id) : n % 4 === 2 ? syncInvoice(id, f.org.id) : razorpayWebhook("subscription.charged", { subscription: { entity: subState }, payment: { entity: payment } })));
    expect(marks).toHaveLength(1); expect(await db.billingPayment.count({ where: { id: paymentId } })).toBe(1);
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status: "applied", invoiceId: id });
  });

  test.each([[-1, "unapplied"], [0, "unapplied"], [1, "mismatch"]])("rule 43: mismatch at 24 hours plus %i ms is %s", async (offset, status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-boundary-${f.org.id}`; await charged(paymentId, 1, "INR");
    await syncAutoRenew(f.org.id, new Date(Date.parse(`${RENEWS_ON}T00:00:00Z`) + 86_400_000 + Number(offset)));
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status, invoiceId: null }); expect(marks).toEqual([]);
  });

  test.each(["authenticated", "active", "pending", "halted", "paused", "ended", "created"])("rule 44: payingAutoRenew status %s", async (status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id);
    await db.billingAutoRenew.update({ where: { id: (await live()).id }, data: { status, ...(status === "ended" ? { endedAt: new Date(), endReason: "stopped" } : {}) } });
    const id = `renew-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id);
    const paying = await payingAutoRenew(await row(id), new Date(`${RENEWS_ON}T06:00:00Z`));
    expect(Boolean(paying)).toBe(["authenticated", "active", "pending"].includes(status));
  });

  test.each([[-1, false], [0, true], [1, true]])("rule 44: period starts firstChargeAt minus two days plus %i ms pays=%s", async (offset, expected) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `renew-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id); const source = await row(id);
    const start = new Date((await live()).firstChargeAt.getTime() - 2 * 86_400_000 + Number(offset));
    expect(Boolean(await payingAutoRenew({ ...source, periodStart: start }, new Date(`${RENEWS_ON}T06:00:00Z`)))).toBe(expected);
    expect(Boolean(await payingAutoRenew({ ...source, periodStart: null, issuedAt: start }, new Date(`${RENEWS_ON}T06:00:00Z`)))).toBe(expected);
  });

  test("rule 44: other subscription and non-renewals cannot be auto-paid", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `renew-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id); const source = await row(id);
    for (const kind of ["upgrade", "pack", "other"]) expect(await payingAutoRenew({ ...source, kind })).toBeNull();
    for (const subscriptionId of [null, "another"]) expect(await payingAutoRenew({ ...source, subscriptionId })).toBeNull();
  });

  test("rule 45: exact grace boundary is overdue day plus four days at 00:00 UTC", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `renew-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id); const source = await row(id);
    await db.billingAutoRenew.update({ where: { id: (await live()).id }, data: { status: "pending" } });
    const boundary = new Date("2099-12-18T00:00:00Z"); expect(autoRenewWaitsUntil(source.dueDate)).toEqual(boundary);
    expect(await payingAutoRenew(source, new Date(boundary.getTime() - 1))).not.toBeNull();
    expect(await invoiceOverdue(id, new Date(boundary.getTime() - 1))).toMatchObject({ action: "none" }); expect((await billing()).pausedAt).toBeNull();
    expect(await payingAutoRenew(source, boundary)).toBeNull();
    expect(await invoiceOverdue(id, boundary)).toMatchObject({ action: "paused" });
    expect((await row(id)).paymentLinkId).not.toBeNull();
    expect(outside.emails.find((e) => e.idempotencyKey === `billing-paused-${id}`)?.text).toContain("Pay online:");
  });

  test("rule 45: a successful charge resets failure episode and next failure emails once", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const state = subs.get(rzpSub(1))!; state.status = "pending";
    await razorpayWebhook("subscription.pending", { subscription: { entity: state } }); await razorpayWebhook("subscription.pending", { subscription: { entity: state } });
    expect(emails("billing-autorenew-failed-")).toHaveLength(1);
    await charged(`pay-reset-${f.org.id}`); expect((await live()).failedEmailAt).toBeNull();
    state.status = "pending"; state.charge_at += 31 * 86_400;
    await razorpayWebhook("subscription.pending", { subscription: { entity: state } }); await razorpayWebhook("subscription.pending", { subscription: { entity: state } });
    expect(emails("billing-autorenew-failed-")).toHaveLength(2);
  });

  test.each([["cancelled", "stopped"], ["expired", "stopped"], ["completed", "completed"]])("rule 48: external %s ends as %s and ignores late events", async (status, endReason) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const state = subs.get(rzpSub(1))!; state.status = status;
    await razorpayWebhook(`subscription.${status}`, { subscription: { entity: state } });
    const ended = await live(); expect(ended).toMatchObject({ status: "ended", endReason, endedAt: expect.any(Date), checkoutUrl: null });
    for (const event of ["subscription.authenticated", "subscription.activated", "subscription.pending", "subscription.resumed", "subscription.charged", `subscription.${status}`]) {
      const result = await razorpayWebhook(event, { subscription: { entity: { ...state, status: "active" } }, payment: { entity: { id: `late-${f.org.id}`, status: "captured", amount: 30000, currency: "USD", created_at: 4_000_000_000 } } });
      expect(result).toMatchObject({ status: 200, body: { result: { status: "ignored" } } });
    }
    expect(await live()).toEqual(ended); expect(emails("billing-autorenew-stopped-")).toHaveLength(1);
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(0);
  });

  test("rule 47: cardChangeFor refuses off, unfinished checkout and unavailable key", async () => {
    await expect(cardChangeFor(f.org.id)).rejects.toMatchObject({ status: 409 });
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id);
    await expect(cardChangeFor(f.org.id)).rejects.toMatchObject({ status: 409 });
    await cardSaved(); delete process.env.RAZORPAY_KEY_ID;
    await expect(cardChangeFor(f.org.id)).rejects.toMatchObject({ status: 503 });
    process.env.RAZORPAY_KEY_ID = " rzp_test_autorenew ";
    expect(await cardChangeFor(f.org.id)).toEqual({ keyId: "rzp_test_autorenew", subscriptionId: rzpSub(1), notes: { autoRenewId: (await live()).id } });
  });

  test("rule 47: checkout callback authenticates created row and shows its unlinked card", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id);
    const source = await live(); subs.get(rzpSub(1))!.status = "authenticated";
    payments.set(`pay-callback-${f.org.id}`, { id: `pay-callback-${f.org.id}`, status: "refunded", notes: { autoRenewId: source.id }, card: { network: "Mastercard", last4: "0008" } });
    await cardChanged(f.org.id, `pay-callback-${f.org.id}`);
    expect(await live()).toMatchObject({ status: "authenticated", cardLast4: "0008", cardNetwork: "Mastercard", checkoutUrl: null });
    expect(emails("billing-autorenew-on-")).toHaveLength(1);
  });

  test.each(["12", "abcd", "12345", ""])("rule 47: malformed card last4 %s is not persisted", async (last4) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved(); const source = await live();
    payments.set(`pay-badcard-${f.org.id}`, { id: `pay-badcard-${f.org.id}`, notes: { autoRenewId: source.id }, card: { network: "Bad", last4 } });
    await cardChanged(f.org.id, `pay-badcard-${f.org.id}`); expect(await live()).toMatchObject({ cardLast4: "4242", cardNetwork: "Visa" });
  });

  test("rule 52: daily sync ends a row following a subscription no longer current", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { paidSubscriptionId: "new-paid-subscription" } });
    await syncAutoRenew(f.org.id); expect(await live()).toMatchObject({ status: "ended", endReason: "plan_ended" }); expect(cancels).toEqual([rzpSub(1)]);
  });

  test("rule 52: light refresh while created makes exactly one Razorpay call", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id);
    const seen: string[] = []; const record = ({ request }: { request: Request }) => { if (request.url.includes("api.razorpay.com")) seen.push(request.url); };
    const { meteroidServer } = await import("../lib/minutes-test-db"); meteroidServer.events.on("request:start", record);
    try { await syncAutoRenew(f.org.id, new Date(), { light: true }); } finally { meteroidServer.events.removeListener("request:start", record); }
    expect(seen).toEqual([`https://api.razorpay.com/v1/subscriptions/${rzpSub(1)}`]);
  });

  test("rule 52: daily sync skips refunded card checks but fills missing card and replays authenticated", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id);
    const paymentId = `pay-refund-${f.org.id}`; subs.get(rzpSub(1))!.status = "authenticated";
    payments.set(paymentId, { id: paymentId, status: "refunded", amount: 50, currency: "USD", card: { network: "Mastercard", last4: "5558" } });
    rzpInvoices.set(rzpSub(1), [{ id: "card-check", status: "paid", payment_id: paymentId }]);
    await syncAutoRenew(f.org.id); await syncAutoRenew(f.org.id);
    expect(await live()).toMatchObject({ status: "authenticated", cardNetwork: "Mastercard", cardLast4: "5558" });
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(0); expect(emails("billing-autorenew-on-")).toHaveLength(1);
  });

  test.each([["subscription.resumed", "pending", "pending"], ["subscription.paused", "active", "active"], ["subscription.updated", "paused", "paused"], ["subscription.activated", "halted", "halted"]])("rule 51: %s follows current Razorpay %s", async (event, status, expected) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const state = subs.get(rzpSub(1))!; state.status = status;
    expect(await razorpayWebhook(event, { subscription: { entity: { ...state, status: "active" } } })).toMatchObject({ status: 200, body: { result: { status: "handled" } } });
    expect((await live()).status).toBe(expected);
  });

  test.each(["authenticated", "activated", "charged", "pending", "halted", "cancelled", "completed", "expired", "paused", "resumed", "updated"])("rule 51: signed subscription.%s for unknown subscription is ignored", async (event) => {
    expect(await razorpayWebhook(`subscription.${event}`, { subscription: { entity: { id: `unknown-${f.org.id}`, status: "active" } } })).toMatchObject({ status: 200, body: { result: { status: "ignored", reason: "unknown subscription" } } });
    expect(await db.billingAutoRenew.count({ where: { orgId: f.org.id } })).toBe(0);
  });

  test("rule 51: bad webhook signature returns 401 before changing auto-renew", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); const before = await live();
    const { POST } = await import("@/app/api/razorpay/webhook/route");
    const result = await POST(new Request("http://dash.test/api/razorpay/webhook", { method: "POST", body: JSON.stringify({ event: "subscription.cancelled", payload: { subscription: { entity: subs.get(rzpSub(1)) } } }), headers: { "x-razorpay-signature": "forged" } }));
    expect(result.status).toBe(401); expect(await live()).toEqual(before);
  });

  test("rule 41: a charge cannot settle an old renewal after the org moved to another paid subscription", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-oldplan-${f.org.id}`, id = `old-renew-${f.org.id}`; await charged(paymentId);
    invoice(id); await syncInvoice(id, f.org.id);
    const later = `old-later-${f.org.id}`; invoice(later); await syncInvoice(later, f.org.id);
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { paidSubscriptionId: "new-current-plan" } });
    await charged(`pay-stale-${f.org.id}`);
    expect((await row(later)).status).toBe("unpaid");
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: `pay-stale-${f.org.id}` } })).toMatchObject({ status: "unapplied", invoiceId: null });
    expect(marks.filter((m) => m[1] === later)).toEqual([]);
  });

  test("rule 39: turning auto-renew off and on at the same price reuses the org's Razorpay plan", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const plan = (await live()).razorpayPlanId; await turnOffAutoRenew(f.org.id); await turnOnAutoRenew(f.org.id, f.trainer.id);
    expect((await live()).razorpayPlanId).toBe(plan); expect(plans).toHaveLength(1);
  });

  test.each([["subscription.activated", "active"], ["subscription.resumed", "active"], ["subscription.updated", "active"], ["subscription.paused", "paused"]])("rule 51: signed %s applies its current status %s idempotently", async (event, status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const state = subs.get(rzpSub(1))!; state.status = status;
    await razorpayWebhook(event, { subscription: { entity: state } });
    await razorpayWebhook(event, { subscription: { entity: state } });
    expect(await live()).toMatchObject({ status, nextChargeAt: new Date(state.charge_at * 1000) });
    expect(emails("billing-autorenew-on-")).toHaveLength(1);
  });

  test("rule 51: updated event while checkout is still created leaves checkout unfinished", async () => {
    await paidOrg(); const checkout = await turnOnAutoRenew(f.org.id, f.trainer.id);
    await razorpayWebhook("subscription.updated", { subscription: { entity: subs.get(rzpSub(1)) } });
    expect(await live()).toMatchObject({ status: "created", checkoutUrl: checkout.checkoutUrl, onEmailAt: null });
  });

  test.each(["cancelled", "expired", "completed"])("rule 48: subscription.%s before card save ends silently as not_started", async (status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); subs.get(rzpSub(1))!.status = status;
    await razorpayWebhook(`subscription.${status}`, { subscription: { entity: subs.get(rzpSub(1)) } });
    expect(await live()).toMatchObject({ status: "ended", endReason: "not_started" }); expect(emails("billing-autorenew-")).toEqual([]);
  });

  test("rule 46: halted immediately makes an overdue renewal payable and pauses with one payable email", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const day = new Date().toISOString().slice(0, 10), due = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    await db.billingAutoRenew.update({ where: { id: (await live()).id }, data: { firstChargeAt: new Date(`${due}T00:00:00Z`), nextChargeAt: new Date(`${day}T00:00:00Z`) } });
    const id = `renew-${f.org.id}`; invoice(id, { due_date: due, invoice_date: due, finalized_at: `${due}T00:00:05Z`, line_items: [{ name: "Paid plan", quantity: "1", unit_price: "300", start_date: due, end_date: day }] });
    await syncInvoice(id, f.org.id); expect((await row(id)).paymentLinkId).toBeNull();
    subs.get(rzpSub(1))!.status = "halted";
    await razorpayWebhook("subscription.halted", { subscription: { entity: subs.get(rzpSub(1)) } });
    await razorpayWebhook("subscription.halted", { subscription: { entity: subs.get(rzpSub(1)) } });
    const current = await row(id); expect(current.paymentLinkId).not.toBeNull(); expect((await billing()).pausedAt).not.toBeNull();
    const paused = outside.emails.filter((e) => e.idempotencyKey === `billing-paused-${id}`);
    expect(paused).toHaveLength(1); expect(paused[0].text).toContain(`Pay online: ${current.paymentLinkUrl}`);
  });

  test("rule 48: bank cancellation restores Pay now for unpaid renewals", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `renew-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id); expect((await row(id)).paymentLinkId).toBeNull();
    subs.get(rzpSub(1))!.status = "cancelled"; await razorpayWebhook("subscription.cancelled", { subscription: { entity: subs.get(rzpSub(1)) } });
    expect((await row(id)).paymentLinkId).not.toBeNull(); expect(emails("billing-autorenew-stopped-")).toHaveLength(1);
    expect(emails(`billing-issued-${id}`)).toHaveLength(1);
    // Razorpay repeats the event: no second invoice email.
    await razorpayWebhook("subscription.cancelled", { subscription: { entity: subs.get(rzpSub(1)) } });
    expect(emails(`billing-issued-${id}`)).toHaveLength(1);
  });

  test.each(["INR", "USD"])("rules 37, 39, 41: %s plan and captured charge retain currency and all fee fields", async (currency) => {
    await paidOrg();
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { currency } });
    meteroidSub.currency = currency;
    await db.billingInvoice.updateMany({ where: { orgId: f.org.id }, data: { currency } });
    await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    expect(plans[0].item).toMatchObject({ amount: 30000, currency });
    const id = `renew-${f.org.id}`, paymentId = `pay-fees-${f.org.id}`;
    invoice(id, { currency }); await syncInvoice(id, f.org.id); await charged(paymentId, 30000, currency);
    expect(await db.billingPayment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
      amount: 30000, currency, amountInr: 2500000, feeInr: 50000, taxInr: 9000, method: "card", international: true,
      razorpaySubscriptionId: rzpSub(1), paymentLinkId: null, status: "applied",
    });
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status: "applied", currency, invoiceId: id, appliedAt: expect.any(Date) });
  });

  test("rule 47: cardChanged refuses when auto-renew is off", async () => {
    await expect(cardChanged(f.org.id, "no-payment")).rejects.toMatchObject({ status: 409 });
  });

  test("rule 47: forged autoRenewId cannot be rescued by a valid invoice", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-forged-validinvoice-${f.org.id}`;
    rzpInvoices.set(rzpSub(1), [{ id: "valid-invoice", subscription_id: rzpSub(1) }]);
    payments.set(paymentId, { id: paymentId, invoice_id: "valid-invoice", notes: { autoRenewId: "someone-else" }, card: { network: "Visa", last4: "9999" } });
    await expect(cardChanged(f.org.id, paymentId)).rejects.toMatchObject({ status: 404 }); expect((await live()).cardLast4).toBe("4242");
  });

  test.each([{ label: "null", notes: null }, { label: "array", notes: [] }, { label: "empty", notes: {} }, { label: "forged", notes: { autoRenewId: "wrong" } }])("rule 47: unrelated unlinked payment with notes $label is refused", async ({ notes }) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-unrelated-${f.org.id}`; payments.set(paymentId, { id: paymentId, notes, card: { network: "Visa", last4: "9999" } });
    await expect(cardChanged(f.org.id, paymentId)).rejects.toMatchObject({ status: 404 }); expect((await live()).cardLast4).toBe("4242");
  });

  test("rule 52: daily sync fills missing card even when the captured charge is already known", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-known-${f.org.id}`; await charged(paymentId);
    await db.billingAutoRenew.update({ where: { id: (await live()).id }, data: { cardLast4: null, cardNetwork: null } });
    await syncAutoRenew(f.org.id); expect(await live()).toMatchObject({ cardLast4: "4242", cardNetwork: "Visa" });
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(1);
  });

  test.each(["pending", "halted", "paused", "cancelled", "completed", "expired"])("rule 52: daily sync replays lost Razorpay %s status", async (status) => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved(); subs.get(rzpSub(1))!.status = status;
    await syncAutoRenew(f.org.id); const expected = ["cancelled", "completed", "expired"].includes(status) ? "ended" : status;
    expect((await live()).status).toBe(expected);
  });

  test("rule 51: missing webhook signature returns 401", async () => {
    const { POST } = await import("@/app/api/razorpay/webhook/route");
    expect((await POST(new Request("http://dash.test/api/razorpay/webhook", { method: "POST", body: "{}" }))).status).toBe(401);
  });

  test("rule 41: invoice reference, applied charge and subscription payment exist in the transaction before Meteroid is marked", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const paymentId = `pay-order-${f.org.id}`, id = `renew-${f.org.id}`;
    await charged(paymentId); invoice(id);
    const base = await row(`up-${f.org.id}`);
    await db.billingInvoice.create({ data: { ...base, id, number: id, kind: "renewal", status: "unpaid", paidAt: null, paymentLinkId: null, paymentLinkUrl: null, razorpayPaymentId: null } });
    const observer = `autorenew_order_${f.org.id.replaceAll("-", "_")}`;
    const keys = ["BillingInvoice", "BillingAutoCharge", "BillingPayment"].map((table) => `${observer}:${table}`);
    let observedBeforeMark = false;
    // Transaction-scoped locks expose the order of uncommitted real ledger writes to the fake payment provider.
    await db.$executeRawUnsafe(`CREATE FUNCTION "${observer}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."orgId" = TG_ARGV[0] THEN
          IF TG_TABLE_NAME = 'BillingInvoice' THEN IF NEW."razorpayPaymentId" IS DISTINCT FROM TG_ARGV[2] THEN RETURN NEW; END IF; END IF;
          IF TG_TABLE_NAME = 'BillingAutoCharge' THEN
            IF NEW.status <> 'applied' OR NEW."invoiceId" IS DISTINCT FROM TG_ARGV[3] OR NEW."appliedAt" IS NULL THEN RETURN NEW; END IF;
          END IF;
          IF TG_TABLE_NAME = 'BillingPayment' THEN
            IF NEW.status <> 'applied' OR NEW."invoiceId" IS DISTINCT FROM TG_ARGV[3] OR NEW."razorpaySubscriptionId" IS DISTINCT FROM TG_ARGV[4] OR NEW."paymentLinkId" IS NOT NULL THEN RETURN NEW; END IF;
          END IF;
          PERFORM pg_advisory_xact_lock(hashtext(TG_ARGV[1]));
        END IF;
        RETURN NEW;
      END $$`);
    try {
      for (const [index, table] of ["BillingInvoice", "BillingAutoCharge", "BillingPayment"].entries()) {
        await db.$executeRawUnsafe(`CREATE TRIGGER "${observer}" AFTER INSERT OR UPDATE ON "${table}"
          FOR EACH ROW EXECUTE FUNCTION "${observer}"('${f.org.id}', '${keys[index]}', '${paymentId}', '${id}', '${rzpSub(1)}')`);
      }
      outside.use(http.post("https://meteroid-grpc.test/:service/MarkInvoiceAsPaid", async ({ request }) => {
        const fields = grpcFields(Buffer.from(await request.arrayBuffer()));
        for (const key of keys) {
          const result = await db.$queryRaw<{ available: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${key})) AS available`;
          expect(result[0].available).toBe(false);
        }
        observedBeforeMark = true; marks.push(fields); markPaid(id, paymentId);
        return new HttpResponse(null, { headers: { "grpc-status": "0" } });
      }));
      await applyCharge(paymentId);
    } finally {
      for (const table of ["BillingInvoice", "BillingAutoCharge", "BillingPayment"]) await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${observer}" ON "${table}"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "${observer}"()`);
    }
    expect(observedBeforeMark).toBe(true); expect(marks).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "paid", razorpayPaymentId: paymentId });
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status: "applied", invoiceId: id, appliedAt: expect.any(Date) });
    expect(await db.billingPayment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ invoiceId: id, status: "applied", razorpaySubscriptionId: rzpSub(1), paymentLinkId: null });
  });

  test.each(["plan", "subscription", "checkout-url"])("rule 39: provider failure making %s leaves no local auto-renew", async (failure) => {
    await paidOrg();
    if (failure === "plan") outside.use(http.post("https://api.razorpay.com/v1/plans", () => HttpResponse.json({ error: { description: "offline" } }, { status: 503 })));
    else outside.use(http.post("https://api.razorpay.com/v1/subscriptions", () => failure === "subscription" ? HttpResponse.json({ error: { description: "offline" } }, { status: 503 }) : HttpResponse.json({ id: rzpSub(1), short_url: null, status: "created" })));
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 502 });
    expect(await db.billingAutoRenew.count({ where: { orgId: f.org.id } })).toBe(0);
  });

  test("rule 37: returned Razorpay plan currency mismatch is refused before subscribing", async () => {
    await paidOrg();
    outside.use(http.post("https://api.razorpay.com/v1/plans", async ({ request }) => {
      const body = await request.json() as Raw; return HttpResponse.json({ ...body, id: "wrong-currency-plan", item: { ...body.item, currency: "INR" } });
    }));
    await expect(turnOnAutoRenew(f.org.id, f.trainer.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("currency") });
    expect(subs.size).toBe(0); expect(await db.billingAutoRenew.count({ where: { orgId: f.org.id } })).toBe(0);
  });

  test("rules 39, 52: daily recovery from created directly to active still sends the on email once", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id);
    subs.get(rzpSub(1))!.status = "active";
    await syncAutoRenew(f.org.id); await syncAutoRenew(f.org.id);
    expect((await live()).status).toBe("active"); expect(emails("billing-autorenew-on-")).toHaveLength(1);
  });

  test("rules 49, 52: plan-ended cancellation failure is retried until Razorpay stops charging", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    outside.use(http.post("https://api.razorpay.com/v1/subscriptions/:id/cancel", () => HttpResponse.json({ error: { description: "temporarily offline" } }, { status: 503 })));
    await paidSubscriptionEnded(sub());
    outside.use(http.post("https://api.razorpay.com/v1/subscriptions/:id/cancel", ({ params }) => {
      const id = String(params.id); cancels.push(id); subs.get(id)!.status = "cancelled"; return HttpResponse.json(subs.get(id));
    }));
    await syncAutoRenew(f.org.id);
    expect(subs.get(rzpSub(1))!.status).toBe("cancelled"); expect(await live()).toMatchObject({ status: "ended", endReason: "plan_ended" });
  });

  test("rule 46: resuming after halted leaves the failed renewal payable with Pay now", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    const id = `renew-${f.org.id}`; invoice(id); await syncInvoice(id, f.org.id);
    const state = subs.get(rzpSub(1))!; state.status = "halted";
    await razorpayWebhook("subscription.halted", { subscription: { entity: state } });
    const payUrl = (await row(id)).paymentLinkUrl; expect(payUrl).not.toBeNull();
    state.status = "active"; state.charge_at = Date.parse("2100-01-11T00:00:00Z") / 1000;
    await razorpayWebhook("subscription.resumed", { subscription: { entity: state } });
    expect((await billingOverview(f.org.id) as Raw).dueInvoice).toMatchObject({ autoPay: false, payUrl });
  });

});

