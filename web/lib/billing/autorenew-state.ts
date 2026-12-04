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
 * The org's auto-renew that will charge this renewal, or null: it follows the invoice's subscription, can still
 * charge, and the invoice's period starts on or after its first charge (Razorpay charges at 00:00 India time, the UTC
 * day before; a renewal from before auto-renew was turned on is paid as before).
 */
export async function payingAutoRenew(invoice: Pick<BillingInvoice, "orgId" | "kind" | "subscriptionId" | "periodStart" | "issuedAt">) {
  if (invoice.kind !== "renewal" || !invoice.subscriptionId) return null;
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
