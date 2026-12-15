-- Auto-renew (specs/billing.md rules 36–52): an org's billing currency, its Razorpay subscription that charges the
-- saved card each renewal, and each payment that subscription took. Additive: existing orgs keep USD (what Meteroid
-- bills them in today) and nothing auto-renews until someone turns it on.

BEGIN;

-- Rule 36–37: the org's billing currency (its plan, invoices, packs and auto-renew all use it).
ALTER TABLE "OrgBilling" ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'USD';
ALTER TABLE "OrgBilling" ADD CONSTRAINT "OrgBilling_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$');

-- Rules 38–40, 45–49: one org's auto-renew, as a Razorpay subscription following its Meteroid Paid subscription.
CREATE TABLE "BillingAutoRenew" (
  "id" TEXT NOT NULL,
  "orgId" TEXT NOT NULL,
  "razorpaySubscriptionId" TEXT NOT NULL,
  "razorpayPlanId" TEXT NOT NULL,
  "meteroidSubscriptionId" TEXT NOT NULL,
  "amount" INTEGER NOT NULL,
  "currency" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'created',
  "checkoutUrl" TEXT,
  "cardNetwork" TEXT,
  "cardLast4" TEXT,
  "firstChargeAt" TIMESTAMP(3) NOT NULL,
  "nextChargeAt" TIMESTAMP(3),
  "startedByUserId" TEXT,
  "endedAt" TIMESTAMP(3),
  "endReason" TEXT,
  "onEmailAt" TIMESTAMP(3),
  "failedEmailAt" TIMESTAMP(3),
  "endedEmailAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BillingAutoRenew_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BillingAutoRenew_status_check" CHECK ("status" IN ('created', 'authenticated', 'active', 'pending', 'halted', 'paused', 'ended')),
  CONSTRAINT "BillingAutoRenew_end_check" CHECK (("status" = 'ended') = ("endedAt" IS NOT NULL) AND ("endedAt" IS NULL) = ("endReason" IS NULL)),
  CONSTRAINT "BillingAutoRenew_endReason_check" CHECK ("endReason" IS NULL OR "endReason" IN ('turned_off', 'not_started', 'plan_ended', 'stopped', 'completed')),
  CONSTRAINT "BillingAutoRenew_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "BillingAutoRenew_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "BillingAutoRenew_card_check" CHECK ("cardLast4" IS NULL OR "cardLast4" ~ '^[0-9]{4}$'),
  CONSTRAINT "BillingAutoRenew_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "OrgBilling"("orgId") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "BillingAutoRenew_startedByUserId_fkey" FOREIGN KEY ("startedByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BillingAutoRenew_razorpaySubscriptionId_key" ON "BillingAutoRenew"("razorpaySubscriptionId");
-- At most one auto-renew an org hasn't ended.
CREATE UNIQUE INDEX "BillingAutoRenew_live_key" ON "BillingAutoRenew"("orgId") WHERE "status" <> 'ended';
CREATE INDEX "BillingAutoRenew_orgId_createdAt_idx" ON "BillingAutoRenew"("orgId", "createdAt");

-- Rules 41–43: each payment an auto-renew subscription took, and the renewal invoice it settled (if any).
CREATE TABLE "BillingAutoCharge" (
  "id" TEXT NOT NULL,
  "autoRenewId" TEXT NOT NULL,
  "orgId" TEXT NOT NULL,
  "amount" INTEGER NOT NULL,
  "currency" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "invoiceId" TEXT,
  "razorpayInvoiceId" TEXT,
  "chargedAt" TIMESTAMP(3) NOT NULL,
  "appliedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BillingAutoCharge_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BillingAutoCharge_status_check" CHECK ("status" IN ('unapplied', 'applied', 'mismatch', 'duplicate')),
  CONSTRAINT "BillingAutoCharge_applied_check" CHECK (("status" = 'applied') = ("invoiceId" IS NOT NULL AND "appliedAt" IS NOT NULL)),
  CONSTRAINT "BillingAutoCharge_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "BillingAutoCharge_autoRenewId_fkey" FOREIGN KEY ("autoRenewId") REFERENCES "BillingAutoRenew"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "BillingAutoCharge_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "BillingInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
-- An invoice is settled by at most one auto charge.
CREATE UNIQUE INDEX "BillingAutoCharge_invoiceId_key" ON "BillingAutoCharge"("invoiceId");
CREATE INDEX "BillingAutoCharge_orgId_status_idx" ON "BillingAutoCharge"("orgId", "status");

-- An applied auto charge is also the invoice's Razorpay payment (receipts, fee report): from a link or a subscription.
ALTER TABLE "BillingPayment" ALTER COLUMN "paymentLinkId" DROP NOT NULL;
ALTER TABLE "BillingPayment" ADD COLUMN "razorpaySubscriptionId" TEXT;
ALTER TABLE "BillingPayment" ADD CONSTRAINT "BillingPayment_source_check" CHECK (num_nonnulls("paymentLinkId", "razorpaySubscriptionId") = 1);

COMMIT;
