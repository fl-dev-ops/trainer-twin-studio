/**
 * The billing rules that must always hold (specs/billing.md, "Checks"). Read-only. Prints each check and exits 1 when
 * any fails. Run in rehearsals and after every release:
 *   bun scripts/check-billing.ts              (DATABASE_URL from web/.env)
 *   DATABASE_URL=<prod> bun scripts/check-billing.ts
 * "Overdue" = unpaid past its due date (overdue from 00:00 UTC the day after). The emails check allows an hour for
 * a workflow that is still running.
 */
import { db } from "@/lib/db";

const OVERDUE = `i.status = 'unpaid' and i."dueDate" < (now() at time zone 'utc')::date`;
/** The renewal `i` is one auto-renew will charge (lib/billing/autorenew-state.ts payingAutoRenew; rules 44–45). */
const AUTO_PAYS = `exists (select 1 from "BillingAutoRenew" r where r."orgId" = i."orgId" and r."meteroidSubscriptionId" = i."subscriptionId"
                    and r.status in ('authenticated', 'active', 'pending') and i.kind = 'renewal'
                    and coalesce(i."periodStart", i."issuedAt") >= r."firstChargeAt" - interval '2 days'
                    and i."dueDate" + 5 > (now() at time zone 'utc')::date)`;

export const BILLING_CHECKS = [
  {
    rule: "every paid org has a Paid subscription",
    sql: `select count(*)::int as n from "OrgBilling" where plan = 'paid' and "paidSubscriptionId" is null`,
  },
  {
    rule: "every trial org with a Paid subscription has an unpaid upgrade invoice",
    sql: `select count(*)::int as n from "OrgBilling" b where b.plan = 'trial' and b."paidSubscriptionId" is not null
            and not exists (select 1 from "BillingInvoice" i where i."orgId" = b."orgId" and i.kind = 'upgrade' and i.status = 'unpaid'
                            and i."subscriptionId" = b."paidSubscriptionId")
            and b."orgId" not in (select "orgId" from "BillingInvoice" where "createdAt" > (now() at time zone 'utc') - interval '1 hour')`,
  },
  {
    rule: "every paused org is paid and has an overdue unpaid renewal",
    sql: `select count(*)::int as n from "OrgBilling" b where b."pausedAt" is not null
            and (b.plan <> 'paid' or not exists (select 1 from "BillingInvoice" i where i."orgId" = b."orgId" and i.kind = 'renewal' and ${OVERDUE}))`,
  },
  {
    rule: "no unpaused paid org has an overdue renewal of its current subscription (allowing the 00:15 UTC check; auto-renew retrying: 4 days more)",
    sql: `select count(*)::int as n from "OrgBilling" b where b.plan = 'paid' and b."pausedAt" is null
            and exists (select 1 from "BillingInvoice" i where i."orgId" = b."orgId" and i.kind = 'renewal' and i."subscriptionId" = b."paidSubscriptionId"
                        and i.status = 'unpaid' and i."dueDate" < (now() at time zone 'utc')::date - 1
                        and not (${AUTO_PAYS} and i."dueDate" >= (now() at time zone 'utc')::date - 5))`,
  },
  {
    rule: "every invoice copy belongs to a billed org and is above $0",
    sql: `select count(*)::int as n from "BillingInvoice" i where i."totalCents" <= 0 or not exists (select 1 from "OrgBilling" b where b."orgId" = i."orgId")`,
  },
  {
    rule: "every invoice a Razorpay payment settled is paid and has that payment recorded as applied",
    sql: `select count(*)::int as n from "BillingInvoice" i where i."razorpayPaymentId" is not null
            and (i.status <> 'paid' and i."updatedAt" < (now() at time zone 'utc') - interval '1 hour'
                 or not exists (select 1 from "BillingPayment" p where p.id = i."razorpayPaymentId" and p.status = 'applied'))`,
  },
  {
    rule: "every unpaid invoice older than an hour whose org has a phone has a payment link (unless auto-renew pays it)",
    sql: `select count(*)::int as n from "BillingInvoice" i join "OrgBilling" b on b."orgId" = i."orgId"
            where i.status = 'unpaid' and i."paymentLinkId" is null and not ${AUTO_PAYS}
              and i."createdAt" < (now() at time zone 'utc') - interval '1 hour' and coalesce(b."billingDetails"->>'phone', '') <> ''`,
  },
  {
    rule: "no unpaid renewal auto-renew pays has a payment link made after auto-renew was turned on (rule 44)",
    sql: `select count(*)::int as n from "BillingInvoice" i where i.status = 'unpaid' and i."paymentLinkId" is not null and ${AUTO_PAYS}
            and i."updatedAt" > (select max(r."createdAt") from "BillingAutoRenew" r where r."orgId" = i."orgId")`,
  },
  {
    rule: "every paid org's latest plan invoice, and its live auto-renew, are in its billing currency (rules 36–37)",
    sql: `select count(*)::int as n from "OrgBilling" b where b.plan = 'paid' and (
            exists (select 1 from "BillingAutoRenew" r where r."orgId" = b."orgId" and r.status <> 'ended' and r.currency <> b.currency)
            or b.currency <> coalesce((select i.currency from "BillingInvoice" i where i."orgId" = b."orgId" and i."subscriptionId" = b."paidSubscriptionId"
                                       and i.kind in ('upgrade', 'renewal') and i.status <> 'void' order by i."issuedAt" desc limit 1), b.currency))`,
  },
  {
    rule: "every applied auto-renew charge settled one paid invoice, as its Razorpay payment (rule 41)",
    sql: `select count(*)::int as n from "BillingAutoCharge" c left join "BillingInvoice" i on i.id = c."invoiceId"
            where c.status = 'applied' and (i.id is null or i."razorpayPaymentId" is distinct from c.id
              or (i.status <> 'paid' and c."appliedAt" < (now() at time zone 'utc') - interval '1 hour'))`,
  },
  {
    rule: "no live auto-renew follows a subscription that isn't its org's Paid subscription (rule 49)",
    sql: `select count(*)::int as n from "BillingAutoRenew" r join "OrgBilling" b on b."orgId" = r."orgId"
            where r.status <> 'ended' and r."meteroidSubscriptionId" is distinct from b."paidSubscriptionId"
              and r."updatedAt" < (now() at time zone 'utc') - interval '1 day'`,
  },
  {
    rule: "no auto-renew charge is left unsettled for more than a day (then it's a mismatch to refund; rule 43)",
    sql: `select count(*)::int as n from "BillingAutoCharge" c where c.status = 'unapplied' and c."chargedAt" < (now() at time zone 'utc') - interval '25 hours'`,
  },
  {
    rule: "every invoice older than an hour had its issued email, and every paid one its paid email",
    sql: `select count(*)::int as n from "BillingInvoice" i where i."createdAt" < (now() at time zone 'utc') - interval '1 hour'
            and ((i.status <> 'void' and i."issuedEmailAt" is null) or (i.status = 'paid' and i."paidEmailAt" is null and i."paidAt" < (now() at time zone 'utc') - interval '1 hour'))`,
  },
] as const;

/** Each check with how many rows break it (0 = holds). */
export async function checkBilling() {
  const results = [];
  for (const check of BILLING_CHECKS) {
    const [row] = await db.$queryRawUnsafe<{ n: number }[]>(check.sql);
    results.push({ rule: check.rule, broken: row.n });
  }
  return results;
}

if (import.meta.main) {
  const results = await checkBilling();
  for (const result of results) console.log(`${result.broken ? "FAIL" : "ok  "} ${result.rule}${result.broken ? ` (${result.broken})` : ""}`);
  await db.$disconnect();
  if (results.some((result) => result.broken)) process.exit(1);
}
