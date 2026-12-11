/** Plan paused. Sent when an unpaid current-subscription renewal becomes overdue, with its invoice PDF. */
import { renderBillingEmail, type BillingEmailArgs } from "./billing-shared";

export function planPausedEmail(args: BillingEmailArgs) {
  return renderBillingEmail(args, {
    subject: `Your TrainerTwin plan is paused: invoice ${args.invoiceNumber} is overdue`,
    title: "Your plan is paused",
    // Rules 45–46: auto-renew couldn't collect it; the invoice is now paid as before (Pay now).
    message: args.autoRenew === "failed"
      ? "We couldn't collect the payment for your plan renewal, so new calls and learner credit assignments are paused. Pay the invoice below to resume right away. Your credits and history are safe."
      : "New calls and learner credit assignments are paused. Pay your overdue invoices to resume. Your credits and history are kept.",
    note: "Your invoice is attached. Already paid? Reply to this email so we can check.",
  });
}
