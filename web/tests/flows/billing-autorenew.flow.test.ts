import "./flow-env";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { http, HttpResponse } from "msw";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "../lib/minutes-test-db";
import { fundOrg } from "../setup/meteroid";
import { outsideServices, razorpayWebhook } from "./harness";
import { sellerReply } from "../setup/billing-meteroid-fixture";
import { billingOverview, invoiceIssuedEmail, invoiceOverdue, invoicePaid, invoiceReminder, paidSubscriptionEnded, syncInvoice, syncOrgInvoices } from "@/lib/billing/billing";
import { ensurePaymentLink } from "@/lib/billing/razorpay";
import { applyCharge, applyCharges, cardChanged, syncAutoRenew, turnOffAutoRenew, turnOnAutoRenew } from "@/lib/billing/autorenew";
import { checkBilling } from "../../scripts/check-billing";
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
    payments.set("pay_check", { id: "pay_check", amount: 50, currency: "USD", status: "refunded", card: { network: "Visa", last4: "4242" }, created_at: 4_000_000_000 });
    return razorpayWebhook("subscription.authenticated", { subscription: { entity: subs.get(razorpaySubscriptionId) }, payment: { entity: payments.get("pay_check") } });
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
        const body = await request.json() as Raw; const id = `sub_rzp_${subs.size + 1}`;
        const value = { ...body, id, status: "created", short_url: `https://rzp.io/${id}`, charge_at: body.start_at, paid_count: 0, customer_id: null };
        subs.set(id, value); return HttpResponse.json(value);
      }),
      http.get("https://api.razorpay.com/v1/subscriptions/:id", ({ params }) => HttpResponse.json(subs.get(String(params.id)) ?? {})),
      http.post("https://api.razorpay.com/v1/subscriptions/:id/cancel", ({ params }) => { cancels.push(String(params.id)); subs.get(String(params.id))!.status = "cancelled"; return HttpResponse.json(subs.get(String(params.id))); }),
      http.get("https://api.razorpay.com/v1/invoices", ({ request }) => HttpResponse.json({ items: rzpInvoices.get(new URL(request.url).searchParams.get("subscription_id")!) ?? [] })),
      http.get("https://api.razorpay.com/v1/invoices/:id", ({ params }) => HttpResponse.json([...rzpInvoices.values()].flat().find((i) => i.id === params.id) ?? { id: params.id, subscription_id: null })),
      http.get("https://api.razorpay.com/v1/payments/:id", ({ params }) => HttpResponse.json(payments.get(String(params.id)) ?? {})),
      http.post("https://api.razorpay.com/v1/payment_links", async ({ request }) => { const body = await request.json() as Raw; const link = { ...body, id: `plink_${links.length + 1}`, short_url: `https://rzp.io/l${links.length + 1}` }; links.push(link); return HttpResponse.json(link); }),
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
    expect(checkoutUrl).toBe("https://rzp.io/sub_rzp_1");
    // Checkout on the Billing page: the card-check payment carries this auto-renew's id (Razorpay links it to nothing else).
    expect({ subscriptionId, keyId, notes }).toEqual({ subscriptionId: "sub_rzp_1", keyId: "rzp_test_autorenew", notes: { autoRenewId: (await live()).id } });
    expect(plans).toEqual([expect.objectContaining({ period: "monthly", interval: 1, item: expect.objectContaining({ amount: 30000, currency: "USD" }) })]);
    expect(subs.get("sub_rzp_1")).toMatchObject({ plan_id: "plan_1", total_count: 1200, customer_notify: 0, start_at: Date.parse(`${RENEWS_ON}T06:00:00Z`) / 1000 });
    expect(await live()).toMatchObject({ status: "created", amount: 30000, currency: "USD", meteroidSubscriptionId: sub(), startedByUserId: f.trainer.id });
    expect((await billingOverview(f.org.id) as Raw).autoRenew).toMatchObject({ status: "created", checkoutUrl });
    expect((await turnOnAutoRenew(f.org.id, f.trainer.id)).checkoutUrl).toBe(checkoutUrl);
    expect(subs.size).toBe(1);
    // Razorpay's page expired before the card was saved: a new one.
    subs.get("sub_rzp_1")!.status = "expired";
    expect((await turnOnAutoRenew(f.org.id, f.trainer.id)).checkoutUrl).toBe("https://rzp.io/sub_rzp_2");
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
    expect(emails("billing-autorenew-on-")[0].text).toContain("Visa card ending 4242");

    // The renewal arrives first; auto-renew will pay it: no payment link, no Pay now, no reminder.
    invoice(`renew-${f.org.id}`);
    await syncInvoice(`renew-${f.org.id}`, f.org.id);
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ kind: "renewal", status: "unpaid", paymentLinkId: null });
    const renewalLinks = () => links.filter((link) => link.reference_id === `renew-${f.org.id}`);
    expect(renewalLinks()).toEqual([]);
    const issued = outside.emails.find((email) => email.idempotencyKey === `billing-issued-renew-${f.org.id}`)!;
    expect(issued.text).toContain("Auto-renew is on: we'll charge your Visa card ending 4242");
    expect(issued.text).not.toMatch(/Pay online|reply to this email and we'll send you a payment link/);
    expect(await invoiceReminder(`renew-${f.org.id}`, new Date("2099-12-12T09:00:00Z"))).toBe(false);
    expect((await billingOverview(f.org.id) as Raw).dueInvoice).toMatchObject({ autoPay: true, payUrl: null });

    // Razorpay charges the card (webhook twice): Meteroid is marked once; receipt says which card.
    await charged("pay_renew"); await charged("pay_renew");
    expect(marks).toEqual([expect.objectContaining({ 1: `renew-${f.org.id}`, 2: "300.00", 4: "pay_renew" })]);
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ status: "paid", razorpayPaymentId: "pay_renew" });
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: "pay_renew" } })).toMatchObject({ status: "applied", invoiceId: `renew-${f.org.id}` });
    expect(await db.billingPayment.findUniqueOrThrow({ where: { id: "pay_renew" } })).toMatchObject({ status: "applied", razorpaySubscriptionId: "sub_rzp_1", paymentLinkId: null, feeInr: 50000 });
    const paid = outside.emails.filter((email) => email.idempotencyKey === `billing-paid-renew-${f.org.id}`);
    expect(paid).toHaveLength(1);
    expect(paid[0].text).toContain("Your plan renewed: we charged your Visa card ending 4242.");
    for (const check of await checkBilling()) if (/auto-renew|Razorpay payment settled/.test(check.rule)) expect(check).toMatchObject({ broken: 0 });
  });

  test("rule 42: a charge before its invoice waits, and settles the invoice as it arrives (one email, the paid one)", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    await charged("pay_early");
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: "pay_early" } })).toMatchObject({ status: "unapplied", invoiceId: null });
    expect(marks).toEqual([]);
    invoice(`renew-${f.org.id}`);
    await syncInvoice(`renew-${f.org.id}`, f.org.id);
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ status: "paid", razorpayPaymentId: "pay_early", issuedEmailAt: expect.any(Date) });
    expect(marks).toHaveLength(1);
    expect(outside.emails.filter((email) => email.idempotencyKey === `billing-issued-renew-${f.org.id}`)).toEqual([]);
    expect(outside.emails.filter((email) => email.idempotencyKey === `billing-paid-renew-${f.org.id}`)).toHaveLength(1);
  });

  test("rule 41: three settlements of one charge at once, while Meteroid still reads unpaid, mark Meteroid once", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    await charged("pay_race"); // before its invoice: waits
    invoice(`renew-${f.org.id}`);
    lag = true;
    await Promise.all([applyCharges(f.org.id), applyCharges(f.org.id), applyCharge("pay_race"), syncInvoice(`renew-${f.org.id}`, f.org.id)]);
    expect(marks).toHaveLength(1);
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: "pay_race" } })).toMatchObject({ status: "applied", invoiceId: `renew-${f.org.id}` });
  });

  test("rule 43: a charge that matches no invoice for a day becomes a mismatch to refund", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    await charged("pay_wrong", 35000);
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: "pay_wrong" } })).toMatchObject({ status: "unapplied" });
    const log = console.error; console.error = () => {};
    try { await syncAutoRenew(f.org.id, new Date(Date.parse(`${RENEWS_ON}T00:00:00Z`) + 2 * 86_400_000)); } finally { console.error = log; }
    expect(await db.billingAutoCharge.findUniqueOrThrow({ where: { id: "pay_wrong" } })).toMatchObject({ status: "mismatch", invoiceId: null });
    expect(marks).toEqual([]);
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
    expect(outside.emails.find((email) => email.idempotencyKey === `billing-paused-renew-${f.org.id}`)?.text).toContain(`Pay online: ${link.short_url}`);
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
    expect(cancels).toEqual(["sub_rzp_1"]);
    expect(await live()).toMatchObject({ status: "ended", endReason: "turned_off" });
    expect(emails("billing-autorenew-off-")).toHaveLength(1);
    expect((await row(`renew-${f.org.id}`)).paymentLinkId).toBe(links.find((link) => link.reference_id === `renew-${f.org.id}`)?.id);
    await expect(turnOffAutoRenew(f.org.id)).rejects.toMatchObject({ status: 409 });
    // Razorpay's late cancelled event changes nothing more (no "stopped" email).
    await razorpayWebhook("subscription.cancelled", { subscription: { entity: subs.get("sub_rzp_1") } });
    expect(emails("billing-autorenew-stopped-")).toEqual([]);
  });

  test("rule 48: the bank or cardholder cancelling stops auto-renew with one email", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    subs.get("sub_rzp_1")!.status = "cancelled";
    await razorpayWebhook("subscription.cancelled", { subscription: { entity: subs.get("sub_rzp_1") } });
    await razorpayWebhook("subscription.cancelled", { subscription: { entity: subs.get("sub_rzp_1") } });
    expect(await live()).toMatchObject({ status: "ended", endReason: "stopped" });
    expect(emails("billing-autorenew-stopped-")).toHaveLength(1);
  });

  test("rule 49: the Paid plan ending cancels auto-renew", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    expect(await paidSubscriptionEnded(sub())).toBe(true);
    expect(cancels).toEqual(["sub_rzp_1"]);
    expect(await live()).toMatchObject({ status: "ended", endReason: "plan_ended" });
  });

  test("rule 31: a Pay now payment on an invoice auto-renew already settled is a duplicate", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    await db.billingInvoice.update({ where: { id: `renew-${f.org.id}` }, data: { paymentLinkId: "plink_old", paymentLinkUrl: "https://rzp.io/old" } });
    await charged("pay_card");
    payments.set("pay_link", { id: "pay_link", amount: 30000, currency: "USD", status: "captured", method: "card", created_at: Date.parse(`${RENEWS_ON}T02:00:00Z`) / 1000 });
    const log = console.error; console.error = () => {};
    try {
      const result = await razorpayWebhook("payment_link.paid", { payment_link: { entity: { id: "plink_old", notes: { invoiceId: `renew-${f.org.id}` } } }, payment: { entity: { id: "pay_link", amount: 30000, currency: "USD" } } });
      expect(result.body).toMatchObject({ result: { status: "duplicate" } });
    } finally { console.error = log; }
    expect(marks).toHaveLength(1);
  });

  test("rule 52: the daily check records a charge whose webhook was lost, and settles it", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    invoice(`renew-${f.org.id}`); await syncInvoice(`renew-${f.org.id}`, f.org.id);
    await charged("pay_lost", 30000, "USD", false);
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(0);
    await syncOrgInvoices(f.org.id);
    expect(await row(`renew-${f.org.id}`)).toMatchObject({ status: "paid", razorpayPaymentId: "pay_lost" });
    expect(await live()).toMatchObject({ status: "active" });
    expect(marks).toHaveLength(1);
  });

  test("rule 47: a changed card is shown only when the payment is this subscription's", async () => {
    await paidOrg(); await turnOnAutoRenew(f.org.id, f.trainer.id); await cardSaved();
    payments.set("pay_other", { id: "pay_other", amount: 50, currency: "USD", status: "refunded", invoice_id: "inv_other", card: { network: "Mastercard", last4: "5558" } });
    await expect(cardChanged(f.org.id, "pay_other")).rejects.toMatchObject({ status: 404 });
    payments.set("pay_change", { id: "pay_change", amount: 50, currency: "USD", status: "refunded", invoice_id: "inv_change", card: { network: "Mastercard", last4: "0008" } });
    rzpInvoices.set("sub_rzp_1", [{ id: "inv_change", status: "paid", amount: 50, currency: "USD", payment_id: "pay_change", subscription_id: "sub_rzp_1" }]);
    await cardChanged(f.org.id, "pay_change");
    expect(await live()).toMatchObject({ cardNetwork: "Mastercard", cardLast4: "0008" });
    // A real card-change payment is linked to nothing on Razorpay's side: the checkout's notes name the auto-renew.
    payments.set("pay_notes", { id: "pay_notes", amount: 50, currency: "USD", status: "refunded", invoice_id: null, notes: { autoRenewId: (await live()).id }, card: { network: "Visa", last4: "1111" } });
    await cardChanged(f.org.id, "pay_notes");
    expect(await live()).toMatchObject({ cardNetwork: "Visa", cardLast4: "1111" });
    payments.set("pay_forged", { id: "pay_forged", amount: 50, currency: "USD", status: "refunded", invoice_id: null, notes: { autoRenewId: "someone-elses" }, card: { network: "Visa", last4: "9999" } });
    await expect(cardChanged(f.org.id, "pay_forged")).rejects.toMatchObject({ status: 404 });
    // The refunded card check is not a renewal charge: the daily check doesn't record it.
    await applyCharges(f.org.id); await syncAutoRenew(f.org.id);
    expect(await db.billingAutoCharge.count({ where: { orgId: f.org.id } })).toBe(0);
  });
});

