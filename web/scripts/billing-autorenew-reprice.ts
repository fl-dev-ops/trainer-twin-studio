/**
 * Rule 50: after staff change an org's plan price in Meteroid, moves its auto-renew to the new price from its next
 * charge (Razorpay plans can't be edited, and Indian cards allow no change before the cycle ends). The new price is
 * the plan's latest invoice total unless --amount (smallest unit, tax included) is given. Report only without --apply.
 *   bun scripts/billing-autorenew-reprice.ts --org olga [--amount 35000] [--apply] [--production]
 * Until the change takes effect, a charge at the old price matches no invoice (a mismatch to refund, rule 43) and that
 * renewal is paid with Pay now. Before auto-renew's first charge Razorpay allows no change: the customer turns it off and
 * on again instead.
 */
import { db } from "@/lib/db";
import { getSubscription } from "@/lib/billing/meteroid";
import { changeSubscriptionPlan, createPlan } from "@/lib/razorpay";
import { checkScriptKeys } from "./razorpay-script-guard";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const slug = flag("--org");
if (!slug) throw new Error("usage: --org <slug> [--amount <smallest unit>] [--apply] [--production]");
const apply = args.includes("--apply");
if (apply) checkScriptKeys(args);

const org = await db.organization.findUniqueOrThrow({ where: { slug }, select: { id: true } });
const live = await db.billingAutoRenew.findFirst({ where: { orgId: org.id, status: { not: "ended" } } });
if (!live) throw new Error(`${slug} has no auto-renew`);
const latest = await db.billingInvoice.findFirst({
  where: { orgId: org.id, subscriptionId: live.meteroidSubscriptionId, kind: { in: ["upgrade", "renewal"] }, status: { not: "void" } },
  orderBy: { issuedAt: "desc" },
});
const amount = flag("--amount") ? Number(flag("--amount")) : latest?.totalCents;
if (!amount || !Number.isInteger(amount) || amount <= 0) throw new Error("no new amount: pass --amount");
console.log(`${slug}: auto-renew charges ${live.amount} ${live.currency}; new price ${amount} ${live.currency}`);
if (amount === live.amount) {
  console.log("nothing to change");
} else if (!apply) {
  console.log("report only: add --apply to move the Razorpay subscription to the new price from its next charge");
} else {
  const sub = await getSubscription(live.meteroidSubscriptionId);
  const cycle = { MONTHLY: ["monthly", 1], QUARTERLY: ["monthly", 3], SEMIANNUAL: ["monthly", 6], ANNUAL: ["yearly", 1] }[sub.period ?? ""] as ["monthly" | "yearly", number] | undefined;
  if (!cycle) throw new Error(`unsupported period ${sub.period}`);
  // Razorpay refuses a plan change before the first charge ("cycle start is in future", seen 7 Dec 2026).
  if (live.status === "created" || live.status === "authenticated") {
    console.log(`refusing: ${slug}'s auto-renew hasn't made its first charge yet, and Razorpay can't change its price until then.`);
    console.log("Ask the customer to turn auto-renew off and on again on the Billing page (it then uses the new price).");
    await db.$disconnect();
    process.exit(1);
  }
  const plan = await createPlan({ period: cycle[0], interval: cycle[1], amount, currency: live.currency, name: `TrainerTwin ${sub.planName}`.slice(0, 100), notes: { orgId: org.id, meteroidSubscriptionId: live.meteroidSubscriptionId } });
  try {
    await changeSubscriptionPlan(live.razorpaySubscriptionId, plan.id);
  } catch (error) {
    if (!(error instanceof Error && /cycle start is in future/i.test(error.message))) throw error;
    console.log(`refusing: Razorpay can't change ${slug}'s price before its first billing cycle starts.`);
    console.log("Ask the customer to turn auto-renew off and on again on the Billing page (it then uses the new price).");
    await db.$disconnect();
    process.exit(1);
  }
  await db.billingAutoRenew.update({ where: { id: live.id }, data: { razorpayPlanId: plan.id, amount } });
  console.log(`moved ${live.razorpaySubscriptionId} to ${plan.id} from its next charge`);
}
await db.$disconnect();
