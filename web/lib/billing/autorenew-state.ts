import { db } from "@/lib/db";
import type { BillingAutoRenew, BillingInvoice } from "@/lib/generated/prisma/client";

/**
 * Whether auto-renew will pay an invoice (specs/billing.md rule 44), shared by billing (emails, reminders, pausing,
 * the Billing page) and payment links. No Razorpay calls: the app's copy only.
 */

/** Razorpay can still charge the card: the card is saved, charging, or retrying a failed charge. */
export const PAYING_STATUSES = ["authenticated", "active", "pending"];

const DAY_MS = 86_400_000;
/**
 * Rule 45: how long past its due date a renewal waits for auto-renew's retries. After that the org is paused and the
 * invoice is paid as before (Pay now): a customer whose card can't be updated during retries is never left unable to pay.
 */
export const AUTO_RENEW_GRACE_MS = 4 * DAY_MS;

/** When a renewal stops waiting for auto-renew (00:00 UTC after its due date, plus the grace). */
export const autoRenewWaitsUntil = (dueDate: Date) =>
  new Date(Date.UTC(dueDate.getUTCFullYear(), dueDate.getUTCMonth(), dueDate.getUTCDate()) + DAY_MS + AUTO_RENEW_GRACE_MS);

/**
 * The org's auto-renew that will charge this renewal, or null: it follows the invoice's subscription, can still
 * charge, the invoice's period starts on or after its first charge (Razorpay charges at 00:00 India time, the UTC
 * day before; a renewal from before auto-renew was turned on is paid as before), and it isn't past the grace.
 */
export async function payingAutoRenew(invoice: Pick<BillingInvoice, "orgId" | "kind" | "subscriptionId" | "periodStart" | "issuedAt" | "dueDate"> & { paymentLinkId?: string | null }, now = new Date()) {
  if (invoice.kind !== "renewal" || !invoice.subscriptionId) return null;
  // Handed back to Pay now (auto-renew halted, stopped or turned off; rule 46): it stays payable even if auto-renew
  // charges again later (no link is ever made while auto-renew can pay it, rule 44).
  if (invoice.paymentLinkId) return null;
  if (now >= autoRenewWaitsUntil(invoice.dueDate)) return null;
  const row = await db.billingAutoRenew.findFirst({
    where: { orgId: invoice.orgId, meteroidSubscriptionId: invoice.subscriptionId, status: { in: PAYING_STATUSES } },
  });
  if (!row) return null;
  const starts = invoice.periodStart ?? invoice.issuedAt;
  return starts.getTime() >= row.firstChargeAt.getTime() - 2 * DAY_MS ? row : null;
}

/** "Visa card ending 4242", or "saved card" before Razorpay has told us which. */
export const cardLabel = (row: Pick<BillingAutoRenew, "cardNetwork" | "cardLast4"> | null) =>
  row?.cardLast4 ? `${row.cardNetwork ? `${row.cardNetwork} ` : ""}card ending ${row.cardLast4}` : "saved card";
