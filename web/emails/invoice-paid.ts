/** Payment received. Sent once for a paid invoice; preserves its plan/credit outcome and attaches receipt + invoice. */
import { renderBillingEmail, type BillingEmailArgs } from "./billing-shared";

export function invoicePaidEmail(args: BillingEmailArgs) {
  // Rule 44: a renewal auto-renew charged (the card is never named).
  if (args.autoRenew === "charged") {
    return renderBillingEmail(args, {
      subject: `Your TrainerTwin plan has renewed: payment of ${args.amount} received`,
      title: "Your plan has renewed",
      message: `We've charged ${args.amount} to your saved card for your TrainerTwin plan renewal. Thank you.`,
      note: "Your receipt and invoice are attached.",
    });
  }
  return renderBillingEmail(args, {
    subject: `Payment received for invoice ${args.invoiceNumber}: thank you`,
    title: "Payment received",
    message: "Thank you. Your payment is confirmed.",
    note: "Your receipt and invoice are attached.",
  });
}
