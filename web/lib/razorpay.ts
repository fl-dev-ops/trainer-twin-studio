import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The Razorpay calls the app needs, over its REST API with the key pair: payment links for invoices (billing phase 3,
 * lib/billing/razorpay.ts) and for phase 1 credit purchases (lib/credit-purchases.ts), plans and subscriptions for
 * auto-renew (lib/billing/autorenew.ts), payments and their fees, settlements, and the webhook signature. Test keys
 * (rzp_test_…) locally, live keys in production.
 */

const API = "https://api.razorpay.com/v1";

function env(name: "RAZORPAY_KEY_ID" | "RAZORPAY_KEY_SECRET" | "RAZORPAY_WEBHOOK_SECRET") {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export class RazorpayError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "RazorpayError";
  }
}

async function call<T>(path: string, init?: { method: "POST" | "PATCH"; body?: unknown }): Promise<T> {
  const auth = Buffer.from(`${env("RAZORPAY_KEY_ID")}:${env("RAZORPAY_KEY_SECRET")}`).toString("base64");
  const response = await fetch(`${API}${path}`, {
    method: init?.method ?? "GET",
    headers: { authorization: `Basic ${auth}`, ...(init?.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json().catch(() => null) as { error?: { description?: string } } | null;
  if (!response.ok) throw new RazorpayError(`Razorpay ${path}: ${body?.error?.description ?? response.statusText}`, response.status);
  return body as T;
}

export type RazorpayPaymentLink = { id: string; short_url: string; amount: number; currency: string; status: string };

/** A payment link for one amount (no partial payments), notes carried back on its webhook. */
export function createPaymentLink(input: {
  amount: number;
  currency: string;
  description: string;
  referenceId: string;
  notes: Record<string, string>;
  customer?: { email?: string; contact?: string; name?: string };
}) {
  return call<RazorpayPaymentLink>("/payment_links", {
    method: "POST",
    body: {
      amount: input.amount,
      currency: input.currency,
      accept_partial: false,
      description: input.description,
      reference_id: input.referenceId,
      notes: input.notes,
      ...(input.customer ? { customer: input.customer, notify: { email: Boolean(input.customer.email), sms: Boolean(input.customer.contact) } } : {}),
    },
  });
}

/**
 * A payment link for an invoice (billing phase 3): no partial payments, no expiry, Razorpay sends nothing (our emails
 * do), and after paying the payer comes back to `callbackUrl`. `referenceId` is unique in the account: a second
 * create with it fails, so a retry looks the first one up (`paymentLinkByReference`).
 */
export function createInvoicePaymentLink(input: {
  amount: number;
  currency: string;
  description: string;
  referenceId: string;
  notes: Record<string, string>;
  customer: { name: string; email: string; contact: string };
  callbackUrl: string;
}) {
  return call<RazorpayPaymentLink>("/payment_links", {
    method: "POST",
    body: {
      amount: input.amount,
      currency: input.currency,
      accept_partial: false,
      description: input.description,
      reference_id: input.referenceId,
      notes: input.notes,
      customer: input.customer,
      notify: { email: false, sms: false },
      reminder_enable: false,
      callback_url: input.callbackUrl,
      callback_method: "get",
    },
  });
}

/** The account's payment link with this reference id, if any. */
export async function paymentLinkByReference(referenceId: string) {
  const page = await call<{ payment_links?: RazorpayPaymentLink[] }>(`/payment_links?reference_id=${encodeURIComponent(referenceId)}`);
  return page.payment_links?.find((link) => (link as { reference_id?: string }).reference_id === referenceId) ?? null;
}

/** Cancels an unpaid link (its invoice was voided or paid another way). Razorpay refuses a paid or cancelled one. */
export function cancelPaymentLink(id: string) {
  return call<RazorpayPaymentLink>(`/payment_links/${encodeURIComponent(id)}/cancel`, { method: "POST" });
}

export type RazorpayPayment = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  method: string | null;
  international: boolean;
  invoice_id?: string | null;
  notes?: Record<string, string> | unknown[] | null;
  /** With `expand[]=card`: the card's network and last four digits (never the number). */
  card?: { network?: string | null; last4?: string | null } | null;
  /** In INR paise: what the payment came to, Razorpay's fee and the GST on it (once captured). */
  base_amount?: number | null;
  fee?: number | null;
  tax?: number | null;
  created_at: number;
};

export function fetchPayment(id: string) {
  return call<RazorpayPayment>(`/payments/${encodeURIComponent(id)}`);
}

/** A payment with its card's network and last four digits (auto-renew shows which card it charges). */
export function fetchPaymentWithCard(id: string) {
  return call<RazorpayPayment>(`/payments/${encodeURIComponent(id)}?expand[]=card`);
}

// ---------------------------------------------------------------------------------------------------------------
// Auto-renew (specs/billing.md rules 38–52): a plan (amount, currency, period) and a subscription charging the
// customer's saved card on each renewal day. Plans can't be edited: a new price is a new plan.

export type RazorpayPlan = { id: string; period: string; interval: number; item: { amount: number; currency: string } };

export function createPlan(input: { period: "monthly" | "yearly"; interval: number; amount: number; currency: string; name: string; notes: Record<string, string> }) {
  return call<RazorpayPlan>("/plans", {
    method: "POST",
    body: { period: input.period, interval: input.interval, item: { name: input.name, amount: input.amount, currency: input.currency }, notes: input.notes },
  });
}

/** created → authenticated (card saved) → active → pending (a charge failed, retrying) → halted; paused; cancelled, completed, expired. */
export type RazorpaySubscription = {
  id: string;
  plan_id: string;
  status: string;
  short_url: string | null;
  charge_at: number | null;
  start_at: number | null;
  current_end: number | null;
  paid_count: number;
  customer_id: string | null;
  has_scheduled_changes?: boolean;
  notes?: Record<string, string> | unknown[];
};

/**
 * A subscription for a plan, its first charge at `startAt` (unix seconds; the card check happens now), Razorpay's own
 * customer emails and SMS off, `totalCount` charges at most (the account has no perpetual subscriptions).
 */
export function createSubscription(input: { planId: string; totalCount: number; startAt: number; notes: Record<string, string> }) {
  return call<RazorpaySubscription>("/subscriptions", {
    method: "POST",
    body: { plan_id: input.planId, total_count: input.totalCount, start_at: input.startAt, customer_notify: 0, notes: input.notes },
  });
}

export function fetchSubscription(id: string) {
  return call<RazorpaySubscription>(`/subscriptions/${encodeURIComponent(id)}`);
}

/** Cancels at once (nothing more is charged). Razorpay refuses a subscription already cancelled, completed or expired. */
export function cancelSubscription(id: string) {
  return call<RazorpaySubscription>(`/subscriptions/${encodeURIComponent(id)}/cancel`, { method: "POST", body: { cancel_at_cycle_end: 0 } });
}

/** Moves the subscription to another plan from its next charge (Indian cards allow no other time). */
export function changeSubscriptionPlan(id: string, planId: string) {
  return call<RazorpaySubscription>(`/subscriptions/${encodeURIComponent(id)}`, { method: "PATCH", body: { plan_id: planId, schedule_change_at: "cycle_end", customer_notify: false } });
}

/** One charge of a subscription, as Razorpay bills it (its own invoice entity; not a tax invoice). */
export type RazorpaySubscriptionInvoice = { id: string; status: string; amount: number; currency: string; payment_id: string | null; billing_start: number | null; billing_end: number | null };

/** The subscription's charges, newest first (the daily check's repair). */
export async function subscriptionInvoices(subscriptionId: string) {
  return (await call<{ items?: RazorpaySubscriptionInvoice[] }>(`/invoices?subscription_id=${encodeURIComponent(subscriptionId)}&count=20`)).items ?? [];
}

export type RazorpayReconItem = { entity_id: string; type: string; settlement_id: string | null; settled_at: number | null; settled: boolean };

/** One page of a month's settlement reconciliation: which settlement paid out each payment. */
export async function settlementRecon(year: number, month: number, skip = 0, count = 1000) {
  return (await call<{ items?: RazorpayReconItem[] }>(`/settlements/recon/combined?year=${year}&month=${month}&skip=${skip}&count=${count}`)).items ?? [];
}

export type RazorpayLinkPayment = { payment_id: string; amount: number; status: string };
export type RazorpayPaymentLinkState = RazorpayPaymentLink & { amount_paid: number; payments: RazorpayLinkPayment[] | null };

/** A payment link as it stands now, with the payments made on it (reconciliation). */
export function fetchPaymentLink(id: string) {
  return call<RazorpayPaymentLinkState>(`/payment_links/${encodeURIComponent(id)}`);
}

export type RazorpayRefund = { id: string; payment_id: string; amount: number; currency: string; status: string };

/** A payment's refunds (reconciliation). */
export async function fetchRefunds(paymentId: string) {
  return (await call<{ items: RazorpayRefund[] }>(`/payments/${encodeURIComponent(paymentId)}/refunds`)).items;
}

export type RazorpayInvoice = { id: string; status: string; amount: number; amount_paid: number; currency: string; short_url: string | null; payment_id: string | null; subscription_id?: string | null };

export function fetchInvoice(id: string) {
  return call<RazorpayInvoice>(`/invoices/${encodeURIComponent(id)}`);
}

/** Whether a webhook body came from Razorpay: HMAC-SHA256 of the raw body with the webhook secret, hex. */
export function verifyWebhookSignature(rawBody: string, signature: string | null) {
  if (!signature) return false;
  const expected = createHmac("sha256", env("RAZORPAY_WEBHOOK_SECRET")).update(rawBody).digest("hex");
  const given = Buffer.from(signature, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
