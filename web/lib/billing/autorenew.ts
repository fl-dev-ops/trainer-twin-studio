import { db } from "@/lib/db";
import { Prisma, type BillingAutoRenew } from "@/lib/generated/prisma/client";
import { sendAutoRenewEmail, sendRefundNeededEmail, type AutoRenewEmailArgs } from "@/lib/email";
import { isBillingCurrency } from "@/lib/billing/currency";
import { getInvoiceRaw, getSubscription, markInvoicePaid } from "@/lib/billing/meteroid";
import { MeteroidError } from "@/lib/meteroid";
import { formatMoney } from "@/lib/billing/pricing";
import { autoRenewWaitsUntil, cardLabel, PAYING_STATUSES } from "@/lib/billing/autorenew-state";
import { BillingError, billingOf, detailsOf, invoiceOverdue, invoicePayNowEmail, LIVE_SUBSCRIPTION, locked, recipients, shortDay, syncInvoice, viaMeteroid } from "@/lib/billing/billing";
import { ensurePaymentLink, recordFees } from "@/lib/billing/razorpay";
import { orgName } from "@/lib/invite/person-email";
import { studioUrl } from "@/lib/invite/links";
import {
  cancelSubscription,
  createPlan,
  createSubscription,
  fetchInvoice,
  fetchPaymentWithCard,
  fetchSubscription,
  subscriptionInvoices,
  type RazorpayPayment,
  type RazorpaySubscription,
} from "@/lib/razorpay";

/**
 * Auto-renew (specs/billing.md rules 38–52). A Razorpay subscription, for the same amount, currency and period as the
 * org's Meteroid plan, charges the saved card on each renewal day. Meteroid still issues the renewal invoice; each
 * charge settles the matching one here, once (our record first, then Meteroid is told: Meteroid accepts the same
 * payment twice). Razorpay retries a failed charge for 3 days; after that the invoice is paid as before (Pay now).
 * Razorpay's own customer emails are off: the app sends the four auto-renew emails.
 */

const DAY_MS = 86_400_000;
/** Each Meteroid plan period as a Razorpay plan, and the most charges one subscription takes (about 100 years). */
const CYCLES: Record<string, { period: "monthly" | "yearly"; interval: number; count: number }> = {
  MONTHLY: { period: "monthly", interval: 1, count: 1_200 },
  QUARTERLY: { period: "monthly", interval: 3, count: 400 },
  SEMIANNUAL: { period: "monthly", interval: 6, count: 200 },
  ANNUAL: { period: "yearly", interval: 1, count: 100 },
};
/** Razorpay statuses after which a subscription never charges again. */
const RAZORPAY_ENDED = ["cancelled", "completed", "expired"];
/** A charge that settles no invoice for this long is a mismatch (rule 43): staff refund it. */
const UNAPPLIED_GRACE_MS = DAY_MS;

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
const fromSeconds = (value: number | null | undefined) => (value ? new Date(value * 1000) : null);

/** Razorpay refused or couldn't be reached: nothing changed. */
async function viaRazorpay<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    console.error(`[autorenew] ${what}:`, error instanceof Error ? error.message : error);
    throw new BillingError(`Our payment provider couldn't do this (${what}). Nothing was changed; please try again in a minute.`, 502);
  }
}

const liveOf = (orgId: string, tx: Prisma.TransactionClient | typeof db = db) =>
  tx.billingAutoRenew.findFirst({ where: { orgId, status: { not: "ended" } } });

// ---------------------------------------------------------------------------------------------------------------
// Turning it on and off, changing the card (rules 38–40, 47)

/**
 * Turns auto-renew on (rule 39): a Razorpay plan and subscription following the org's Meteroid plan, first charge on
 * its next renewal day. Returns what Razorpay's checkout needs to save the card on the Billing page (its key id, the
 * subscription and notes naming this auto-renew, so the card-check payment can be recognised: Razorpay links it to
 * nothing else), and Razorpay's own page as a fallback. Asked again before the card is saved, it returns the same
 * subscription (or a new one when that one expired).
 */
export async function turnOnAutoRenew(orgId: string, userId: string) {
  return locked(orgId, async (tx) => {
    const billing = await billingOf(orgId, tx);
    if (!detailsOf(billing)) throw new BillingError("Add your billing details first.", 400);
    if (billing.plan !== "paid" || !billing.paidSubscriptionId) throw new BillingError("Auto-renew is available on the Paid plan.", 409);
    if (billing.pausedAt) throw new BillingError("Your plan is paused: pay the overdue invoice first.", 409);
    if (!isBillingCurrency(billing.currency)) throw new BillingError(`Auto-renew isn't available in ${billing.currency} yet. Contact TrainerTwin.`, 409);

    const live = await liveOf(orgId, tx);
    if (live?.status === "created") {
      const state = await viaRazorpay("reading auto-renew", () => fetchSubscription(live.razorpaySubscriptionId));
      if (state.status === "created" && live.checkoutUrl) return checkoutFor(live);
      await tx.billingAutoRenew.update({ where: { id: live.id }, data: { status: "ended", endedAt: new Date(), endReason: "not_started", checkoutUrl: null } });
    } else if (live) {
      throw new BillingError("Auto-renew is already on.", 409);
    }

    const sub = await getSubscription(billing.paidSubscriptionId).catch((error: unknown) => {
      // Not there at all: no retry helps (staff to check the org's subscription in Meteroid). Anything else: try again.
      if (error instanceof MeteroidError && error.status === 404) {
        console.error(`[autorenew] ${orgId}: paid subscription ${billing.paidSubscriptionId} not found in Meteroid`);
        throw new BillingError("We couldn't find your plan in our billing system. Contact TrainerTwin.", 409);
      }
      return viaMeteroid("reading your plan", () => Promise.reject(error));
    });
    if (!LIVE_SUBSCRIPTION.includes(sub.status) || !sub.renewsOn) throw new BillingError("Your plan has no next renewal to charge. Contact TrainerTwin.", 409);
    const cycle = sub.period ? CYCLES[sub.period] : undefined;
    if (!cycle) throw new BillingError("Auto-renew isn't available for your plan's billing period. Contact TrainerTwin.", 409);
    // What each renewal costs: the plan's latest invoice (Meteroid prices are tax included, so it doesn't change).
    const last = await tx.billingInvoice.findFirst({
      where: { orgId, subscriptionId: sub.id, kind: { in: ["upgrade", "renewal"] }, status: { not: "void" } },
      orderBy: { issuedAt: "desc" },
    });
    if (!last) throw new BillingError("Your plan has no invoice yet. Try again after your first invoice.", 409);
    if (last.currency !== billing.currency || (sub.currency && sub.currency !== billing.currency)) {
      console.error(`[autorenew] ${orgId}: plan bills in ${last.currency}/${sub.currency}, the org in ${billing.currency}`);
      throw new BillingError("Your plan's currency doesn't match your billing currency. Contact TrainerTwin.", 409);
    }
    // After Meteroid has issued that day's invoice (it does so at the start of the UTC day).
    const firstChargeAt = new Date(`${sub.renewsOn.slice(0, 10)}T06:00:00.000Z`);
    if (firstChargeAt.getTime() < Date.now() + 60 * 60_000) throw new BillingError("Your plan renews within the hour. Turn on auto-renew after today's renewal.", 409);

    const notes = { orgId, meteroidSubscriptionId: sub.id };
    // One Razorpay plan per org and price (rule 39): turning on again reuses the last one for the same plan and price.
    const earlier = await tx.billingAutoRenew.findFirst({
      where: { orgId, meteroidSubscriptionId: sub.id, amount: last.totalCents, currency: last.currency },
      orderBy: { createdAt: "desc" }, select: { razorpayPlanId: true },
    });
    const plan = earlier ? { id: earlier.razorpayPlanId, item: { currency: last.currency } } : await viaRazorpay("making the plan", () => createPlan({
      ...cycle, amount: last.totalCents, currency: last.currency, name: `TrainerTwin ${sub.planName}`.slice(0, 100), notes,
    }));
    // 9: Razorpay bills in what it says, not what we asked.
    if (plan.item?.currency && plan.item.currency !== last.currency) {
      console.error(`[autorenew] ${orgId}: Razorpay plan ${plan.id} bills in ${plan.item.currency}, not ${last.currency}`);
      throw new BillingError("Our payment provider set up auto-renew in the wrong currency. Nothing was charged; contact TrainerTwin.", 409);
    }
    const subscription = await viaRazorpay("starting auto-renew", () => createSubscription({ planId: plan.id, totalCount: cycle.count, startAt: seconds(firstChargeAt), notes }));
    if (!subscription.short_url) throw new BillingError("Our payment provider gave no page to save the card. Please try again.", 502);
    const row = await tx.billingAutoRenew.create({
      data: {
        orgId, razorpaySubscriptionId: subscription.id, razorpayPlanId: plan.id, meteroidSubscriptionId: sub.id,
        amount: last.totalCents, currency: last.currency, status: "created", checkoutUrl: subscription.short_url,
        firstChargeAt, nextChargeAt: firstChargeAt, startedByUserId: userId,
      },
    });
    return checkoutFor(row);
  });
}

/** Razorpay's checkout for saving the card (or changing it): public key id, subscription, notes naming this auto-renew. */
function checkoutFor(row: Pick<BillingAutoRenew, "id" | "razorpaySubscriptionId" | "checkoutUrl">) {
  return { keyId: process.env.RAZORPAY_KEY_ID?.trim() ?? null, subscriptionId: row.razorpaySubscriptionId, notes: { autoRenewId: row.id }, checkoutUrl: row.checkoutUrl ?? "" };
}

/**
 * Turns auto-renew off (rule 40): the Razorpay subscription is cancelled at once; the plan continues and its renewals
 * go back to Pay now. Before the card was saved it just ends (no email).
 */
export async function turnOffAutoRenew(orgId: string) {
  const ended = await locked(orgId, async (tx) => {
    const live = await liveOf(orgId, tx);
    if (!live) throw new BillingError("Auto-renew isn't on.", 409);
    await stopInRazorpay(live);
    return tx.billingAutoRenew.update({
      where: { id: live.id },
      data: { status: "ended", endedAt: new Date(), endReason: live.status === "created" ? "not_started" : "turned_off", checkoutUrl: null },
    });
  });
  if (ended.endReason === "turned_off") await autoRenewEmailOnce(ended, "off");
  await renewalsBackToPayNow(ended);
  return { ok: true };
}

/** Cancels the Razorpay subscription; already ended there is fine. Anything else fails the caller (nothing changed). */
async function stopInRazorpay(row: BillingAutoRenew) {
  try {
    await cancelSubscription(row.razorpaySubscriptionId);
  } catch (error) {
    const state = await fetchSubscription(row.razorpaySubscriptionId).catch(() => null);
    if (state && (RAZORPAY_ENDED.includes(state.status) || state.status === "created")) return;
    console.error(`[autorenew] ${row.orgId}: cancelling ${row.razorpaySubscriptionId}:`, error instanceof Error ? error.message : error);
    throw new BillingError("Our payment provider couldn't stop auto-renew. Nothing was changed; please try again in a minute.", 502);
  }
}

/**
 * For Razorpay's checkout card change (rule 47): the subscription, the public key id, and the notes the checkout puts
 * on its payment. Razorpay links a card-change payment to nothing else (no invoice, order or customer), so these
 * notes are how the payment is known to be this auto-renew's.
 */
export async function cardChangeFor(orgId: string) {
  const live = await liveOf(orgId);
  if (!live || live.status === "created") throw new BillingError("Auto-renew isn't on.", 409);
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  if (!keyId) throw new BillingError("Card changes aren't available right now.", 503);
  return { keyId, subscriptionId: live.razorpaySubscriptionId, notes: { autoRenewId: live.id } };
}

/**
 * The card the customer just saved in checkout, when turning auto-renew on or changing the card (its network and last
 * four digits), if the payment is this auto-renew's. Turning on, it also asks Razorpay now (no waiting for the webhook).
 */
export async function cardChanged(orgId: string, paymentId: string) {
  const live = await liveOf(orgId);
  if (!live) throw new BillingError("Auto-renew isn't on.", 409);
  const payment = await viaRazorpay("reading the card", () => fetchPaymentWithCard(paymentId));
  // The card-change checkout's notes (cardChangeFor); or, for a payment billed on the subscription, its invoice.
  const notes = payment.notes && !Array.isArray(payment.notes) ? payment.notes : {};
  const invoice = notes.autoRenewId ? null : payment.invoice_id ? await fetchInvoice(payment.invoice_id).catch(() => null) : null;
  if (notes.autoRenewId !== live.id && invoice?.subscription_id !== live.razorpaySubscriptionId) throw new BillingError("That payment isn't for your auto-renew.", 404);
  await saveCard(live.id, payment);
  if (live.status === "created") {
    const state = await fetchSubscription(live.razorpaySubscriptionId).catch(() => null);
    if (state && state.status !== "created") await autoRenewEvent(EVENT_FOR_STATUS[state.status] ?? "subscription.updated", state, null);
  }
  // A card changed while Razorpay was retrying charges the failed renewal at once: its webhook settles it.
  return { ok: true };
}

async function saveCard(id: string, payment: Pick<RazorpayPayment, "card"> | null) {
  const last4 = payment?.card?.last4;
  if (!last4 || !/^[0-9]{4}$/.test(last4)) return;
  await db.billingAutoRenew.update({ where: { id }, data: { cardLast4: last4, cardNetwork: payment.card?.network ?? null } });
}

// ---------------------------------------------------------------------------------------------------------------
// Razorpay's subscription events (rule 51), also replayed by the daily check from the subscription's state

export type AutoRenewEvent =
  | "subscription.authenticated" | "subscription.activated" | "subscription.charged" | "subscription.pending" | "subscription.halted"
  | "subscription.cancelled" | "subscription.completed" | "subscription.expired" | "subscription.paused" | "subscription.resumed" | "subscription.updated";

/** One Razorpay subscription event: changes the org's auto-renew once; repeats and late events change nothing more. */
export async function autoRenewEvent(event: string, subscription: Pick<RazorpaySubscription, "id" | "status" | "charge_at">, payment?: RazorpayPayment | null) {
  const row = await db.billingAutoRenew.findUnique({ where: { razorpaySubscriptionId: subscription.id } });
  if (!row) return { status: "ignored" as const, reason: "unknown subscription" };
  if (row.status === "ended") return { status: "ignored" as const, reason: "auto-renew already ended" };
  // The card was saved but its "authenticated" event never came (lost webhook, or seen first by the daily check):
  // it's handled first, so the "on" email still goes once (rule 39).
  if (row.status === "created" && event !== "subscription.authenticated" && ["authenticated", "active", "pending", "halted", "paused"].includes(subscription.status)) {
    await autoRenewEvent("subscription.authenticated", subscription, null);
    return autoRenewEvent(event, subscription, payment);
  }
  // Webhooks can arrive out of order (activated and pending in the same second): a status event follows Razorpay's
  // status now, not the order it arrived in. Charges, card saves and endings are handled as they come.
  if (STATUS_EVENTS.has(event)) {
    const now = await fetchSubscription(subscription.id).catch(() => null);
    const current = now ? EVENT_FOR_STATUS[now.status] : undefined;
    if (now && current && current !== event && STATUS_EVENTS.has(current)) return autoRenewEvent(current, now, payment);
    if (now) subscription = now;
  }
  const next = fromSeconds(subscription.charge_at);
  const set = (data: Prisma.BillingAutoRenewUpdateInput) => db.billingAutoRenew.update({ where: { id: row.id }, data });

  switch (event) {
    case "subscription.authenticated": {
      if (row.status !== "created") break;
      const card = payment ? await fetchPaymentWithCard(payment.id).catch(() => null) : null;
      await saveCard(row.id, card);
      const updated = await set({ status: "authenticated", checkoutUrl: null, nextChargeAt: next ?? row.nextChargeAt });
      await autoRenewEmailOnce(updated, "on");
      break;
    }
    case "subscription.activated":
    case "subscription.resumed":
    case "subscription.updated":
      await set({ status: row.status === "created" && event === "subscription.updated" ? row.status : "active", nextChargeAt: next ?? row.nextChargeAt });
      break;
    case "subscription.charged":
      await set({ status: "active", checkoutUrl: null, nextChargeAt: next ?? row.nextChargeAt, failedEmailAt: null });
      if (payment) {
        await recordCharge(row, payment);
        await applyCharges(row.orgId);
      }
      break;
    case "subscription.pending": {
      const updated = await set({ status: "pending", nextChargeAt: next ?? row.nextChargeAt });
      await autoRenewEmailOnce(updated, "failed");
      break;
    }
    case "subscription.halted": {
      const updated = await set({ status: "halted" });
      await renewalsBackToPayNow(updated);
      break;
    }
    case "subscription.paused":
      await set({ status: "paused" });
      break;
    case "subscription.cancelled":
    case "subscription.completed":
    case "subscription.expired": {
      const wasPaying = PAYING_STATUSES.includes(row.status) || row.status === "halted";
      const reason = row.status === "created" ? "not_started" : event === "subscription.completed" ? "completed" : "stopped";
      const ended = await set({ status: "ended", endedAt: new Date(), endReason: reason, checkoutUrl: null });
      if (wasPaying) await autoRenewEmailOnce(ended, "stopped");
      await renewalsBackToPayNow(ended);
      break;
    }
    default:
      return { status: "ignored" as const, reason: `event ${event}` };
  }
  return { status: "handled" as const };
}

/**
 * Rule 46 / 48: auto-renew can no longer pay: its unpaid renewals go back to today's flow, a payment link each, and
 * an overdue one pauses the org (with the "plan paused" email). One that had no link (auto-renew was going to pay it,
 * so its issued email was skipped) and isn't overdue yet gets its invoice email now, with Pay now. Best effort per
 * invoice; the daily check repeats it.
 */
async function renewalsBackToPayNow(row: Pick<BillingAutoRenew, "orgId" | "meteroidSubscriptionId">) {
  const unpaid = await db.billingInvoice.findMany({ where: { orgId: row.orgId, kind: "renewal", status: "unpaid", subscriptionId: row.meteroidSubscriptionId } });
  for (const invoice of unpaid) {
    try {
      await ensurePaymentLink(invoice.id);
      if (!invoice.paymentLinkId) await invoicePayNowEmail(invoice.id);
      await invoiceOverdue(invoice.id);
    } catch (error) {
      console.error(`[autorenew] ${row.orgId}: back to Pay now for ${invoice.number}:`, error instanceof Error ? error.message : error);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Charges (rules 41–43)

/** Keeps the charge (its payment id is the key): a repeat changes nothing. */
async function recordCharge(row: BillingAutoRenew, payment: Pick<RazorpayPayment, "id" | "amount" | "currency" | "status" | "created_at" | "invoice_id">) {
  if (payment.status !== "captured") return;
  await db.billingAutoCharge.upsert({
    where: { id: payment.id },
    create: {
      id: payment.id, autoRenewId: row.id, orgId: row.orgId, amount: payment.amount, currency: payment.currency, status: "unapplied",
      razorpayInvoiceId: payment.invoice_id ?? null, chargedAt: new Date(payment.created_at * 1000),
    },
    update: {},
  });
}

/** Settles every unapplied charge of the org it can (rule 41–42), oldest first. */
export async function applyCharges(orgId: string) {
  const charges = await db.billingAutoCharge.findMany({ where: { orgId, status: "unapplied" }, orderBy: { chargedAt: "asc" }, select: { id: true } });
  const results = [];
  for (const charge of charges) results.push(await applyCharge(charge.id));
  return results;
}

/**
 * One charge settles the org's oldest unpaid renewal of the subscription its auto-renew follows, with the same total
 * and currency (rule 41): our record first (the invoice's Razorpay payment id, unique, and the charge's invoice), then
 * Meteroid is told, last, inside the same transaction. A Pay now payment on the same invoice then finds it taken
 * (rule 31). No matching invoice yet: it waits (rule 42).
 */
export async function applyCharge(chargeId: string) {
  const charge = await db.billingAutoCharge.findUniqueOrThrow({ where: { id: chargeId }, include: { autoRenew: true } });
  const result = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`autocharge:${charge.orgId}`}))`;
    const current = await tx.billingAutoCharge.findUniqueOrThrow({ where: { id: chargeId } });
    if (current.status !== "unapplied") return { status: current.status, invoiceId: current.invoiceId };
    // Rule 41: only renewals of the org's current Paid subscription (a charge from an auto-renew following an old plan
    // pays nothing: it ages into a mismatch to refund).
    const { paidSubscriptionId } = await tx.orgBilling.findUniqueOrThrow({ where: { orgId: charge.orgId }, select: { paidSubscriptionId: true } });
    if (paidSubscriptionId !== charge.autoRenew.meteroidSubscriptionId) return { status: "waiting" as const, invoiceId: null };
    const invoice = await tx.billingInvoice.findFirst({
      where: {
        orgId: charge.orgId, kind: "renewal", status: "unpaid", subscriptionId: charge.autoRenew.meteroidSubscriptionId,
        totalCents: charge.amount, currency: charge.currency, razorpayPaymentId: null, autoCharge: { is: null },
      },
      orderBy: { issuedAt: "asc" },
    });
    if (!invoice) return { status: "waiting" as const, invoiceId: null };
    const raw = await getInvoiceRaw(invoice.id);
    const marked = (raw.transactions ?? []).some((t) => t.provider_transaction_id === chargeId);
    if (!marked && (raw.payment_status === "PAID" || raw.status === "VOID")) {
      // Paid another way (or voided) a moment ago: this charge pays nothing; Meteroid's copy is refreshed below.
      return { status: "refresh" as const, invoiceId: invoice.id };
    }
    await tx.billingInvoice.update({ where: { id: invoice.id }, data: { razorpayPaymentId: chargeId } });
    await tx.billingAutoCharge.update({ where: { id: chargeId }, data: { status: "applied", invoiceId: invoice.id, appliedAt: new Date() } });
    await tx.billingPayment.upsert({
      where: { id: chargeId },
      create: { id: chargeId, invoiceId: invoice.id, orgId: charge.orgId, razorpaySubscriptionId: charge.autoRenew.razorpaySubscriptionId, status: "applied", amount: charge.amount, currency: charge.currency, paidAt: charge.chargedAt },
      update: {},
    });
    if (!marked) await markInvoicePaid(invoice.id, (charge.amount / 100).toFixed(2), chargeId); // last: nothing after it rolls back
    return { status: "applied" as const, invoiceId: invoice.id };
  }, { timeout: 60_000, maxWait: 30_000 });

  if (result.status === "refresh" && result.invoiceId) await syncInvoice(result.invoiceId, charge.orgId).catch(() => null);
  if (result.status === "applied" && result.invoiceId) {
    await recordFees(chargeId);
    // The invoice-paid workflow, as for any paid invoice: receipt, unpause (rule 17).
    await syncInvoice(result.invoiceId, charge.orgId, true);
  }
  return { chargeId, ...result };
}

/** Rule 43: charges that settled nothing for a day are mismatches; staff refund them by hand. */
async function ageUnapplied(orgId: string, now: Date) {
  const stale = await db.billingAutoCharge.findMany({ where: { orgId, status: "unapplied", chargedAt: { lt: new Date(now.getTime() - UNAPPLIED_GRACE_MS) } } });
  for (const charge of stale) {
    await db.billingAutoCharge.update({ where: { id: charge.id }, data: { status: "mismatch" } });
    console.error(`[autorenew] MISMATCH charge ${charge.id} (${charge.amount} ${charge.currency}) for org ${orgId}: no renewal invoice matches. Refund it in Razorpay.`);
    // Staff only (rule 43), once per charge; the customer isn't emailed. A failed send is logged, not retried.
    await sendRefundNeededEmail({ orgId, orgName: await orgName(orgId), paymentId: charge.id, amount: formatMoney(charge.amount, charge.currency), chargedAt: charge.chargedAt })
      .catch((error: unknown) => console.error(`[autorenew] refund-needed email for ${charge.id}:`, error));
  }
  return stale.length;
}

// ---------------------------------------------------------------------------------------------------------------
// Keeping in step (rules 49, 52)

/**
 * Rule 49: the org's Paid subscription ended: its auto-renew ends too, once Razorpay has stopped charging. If Razorpay
 * can't be reached it stays live, and the daily check tries again (it would otherwise keep charging a card no one sees).
 */
export async function endAutoRenewForPlan(orgId: string) {
  const live = await liveOf(orgId);
  if (!live) return false;
  try {
    await stopInRazorpay(live);
  } catch (error) {
    console.error(`[autorenew] ${orgId}: cancelling after the plan ended (retried by the daily check):`, error instanceof Error ? error.message : error);
    return false;
  }
  await db.billingAutoRenew.update({ where: { id: live.id }, data: { status: "ended", endedAt: new Date(), endReason: "plan_ended", checkoutUrl: null } });
  return true;
}

/** Events that only say what state the subscription is in (their order of arrival can't be trusted). */
const STATUS_EVENTS = new Set(["subscription.activated", "subscription.resumed", "subscription.updated", "subscription.pending", "subscription.halted", "subscription.paused"]);

/** Razorpay's subscription status as the event that leads to it (the daily check catches up on lost webhooks). */
const EVENT_FOR_STATUS: Record<string, AutoRenewEvent> = {
  authenticated: "subscription.authenticated", active: "subscription.activated", pending: "subscription.pending", halted: "subscription.halted",
  paused: "subscription.paused", cancelled: "subscription.cancelled", completed: "subscription.completed", expired: "subscription.expired",
};

/**
 * Rule 52, per org: reads the live auto-renew's Razorpay subscription and its charges, records and settles missed
 * charges, repairs the state, ends it if the plan ended, and turns day-old unsettled charges into mismatches.
 */
export async function syncAutoRenew(orgId: string, now = new Date(), options: { light?: boolean } = {}) {
  let repaired = 0;
  const billing = await db.orgBilling.findUnique({ where: { orgId }, select: { paidSubscriptionId: true } });
  const live = await liveOf(orgId);
  if (live && billing?.paidSubscriptionId !== live.meteroidSubscriptionId) {
    if (await endAutoRenewForPlan(orgId)) repaired++;
  } else if (live) {
    const state = await fetchSubscription(live.razorpaySubscriptionId);
    // Light (the Billing page waiting for the card to be saved): Razorpay's state only, one call.
    const charges = options.light && live.status === "created" && state.status === "created" ? [] : await subscriptionInvoices(live.razorpaySubscriptionId);
    let card: RazorpayPayment | null = null;
    for (const charge of charges) {
      if (!charge.payment_id) continue;
      const known = await db.billingAutoCharge.findUnique({ where: { id: charge.payment_id } });
      if (known && live.cardLast4) continue;
      const payment = await fetchPaymentWithCard(charge.payment_id).catch(() => null);
      if (!payment) continue;
      card ??= payment.card?.last4 ? payment : null; // newest first: the card it charges now
      // The card check when the subscription starts later is refunded, so never "captured": not a renewal charge.
      if (known || charge.status !== "paid" || payment.status !== "captured") continue;
      await recordCharge(live, payment);
      repaired++;
    }
    // A card saved while no webhook reached us (or before the first charge): shown from its payment.
    if (!live.cardLast4 && card) await saveCard(live.id, card);
    const event = EVENT_FOR_STATUS[state.status];
    if (event && state.status !== live.status && !(state.status === "active" && live.status === "active")) {
      await autoRenewEvent(event, state, null);
      repaired++;
    }
  }
  const applied = (await applyCharges(orgId)).filter((r) => r.status === "applied").length;
  return { repaired: repaired + applied + (await ageUnapplied(orgId, now)) };
}

// ---------------------------------------------------------------------------------------------------------------
// The Billing page and emails

export type AutoRenewView = {
  status: "created" | "on" | "retrying" | "stopped" | "paused";
  card: string | null;
  amount: string;
  nextChargeAt: string | null;
  checkoutUrl: string | null;
};

/** The org's auto-renew as the Billing page shows it, or null when it's off. */
export async function autoRenewView(orgId: string): Promise<AutoRenewView | null> {
  const live = await liveOf(orgId);
  if (!live) return null;
  const status = live.status === "created" ? "created" : live.status === "pending" ? "retrying" : live.status === "halted" ? "stopped" : live.status === "paused" ? "paused" : "on";
  return {
    status,
    card: live.cardLast4 ? cardLabel(live) : null,
    amount: formatMoney(live.amount, live.currency),
    nextChargeAt: live.nextChargeAt?.toISOString() ?? null,
    checkoutUrl: live.status === "created" ? live.checkoutUrl : null,
  };
}

const EMAIL_FIELD = { on: "onEmailAt", off: "endedEmailAt", failed: "failedEmailAt", stopped: "endedEmailAt" } as const;

/** One auto-renew email, once per row and event (the row's marker, and Resend's key while it's sent). */
async function autoRenewEmailOnce(row: BillingAutoRenew, event: AutoRenewEmailArgs["event"]) {
  const field = EMAIL_FIELD[event];
  const fresh = await db.billingAutoRenew.findUniqueOrThrow({ where: { id: row.id } });
  if (fresh[field]) return false;
  const to = await recipients(row.orgId);
  if (!to.length) return false;
  const failures = event === "failed" ? `-${(fresh.nextChargeAt ?? fresh.updatedAt).toISOString().slice(0, 10)}` : "";
  // Rule 45: the last day before the plan pauses, from the renewal auto-renew is retrying.
  const retrying = event === "failed"
    ? await db.billingInvoice.findFirst({ where: { orgId: row.orgId, kind: "renewal", status: "unpaid", subscriptionId: row.meteroidSubscriptionId, paymentLinkId: null }, orderBy: { dueDate: "desc" } })
    : null;
  const result = await sendAutoRenewEmail({
    to,
    idempotencyKey: `billing-autorenew-${event}-${row.id}${failures}`,
    args: {
      event,
      orgName: await orgName(row.orgId),
      amount: formatMoney(row.amount, row.currency),
      nextCharge: fresh.nextChargeAt ? shortDay(fresh.nextChargeAt) : null,
      payBy: retrying ? shortDay(new Date(autoRenewWaitsUntil(retrying.dueDate).getTime() - 86_400_000)) : null,
      billingUrl: `${studioUrl()}billing`,
    },
  });
  if (!result.success && result.error !== "RESEND_API_KEY is not set") throw new Error(`Auto-renew email ${event} for ${row.orgId}: ${result.error}`);
  await db.billingAutoRenew.update({ where: { id: row.id }, data: { [field]: new Date() } });
  return true;
}

