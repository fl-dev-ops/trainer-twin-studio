/** Staff only (specs/billing.md rule 43): an auto-renew charge paid no invoice and must be refunded by hand. */
import { renderEmailLayout } from "./layout";
import { detailsText, emailButton, emailDetails, emailNote, emailParagraph, type EmailDetail } from "./components";

export type RefundNeededEmailArgs = { orgId: string; orgName: string; paymentId: string; amount: string; chargedAt: Date };

export function refundNeededEmail(args: RefundNeededEmailArgs) {
  const subject = `Refund needed: ${args.amount} auto-renew charge for ${args.orgName}`;
  const title = "An auto-renew charge needs a refund";
  const message = "Razorpay charged this customer's card for auto-renew, but the payment didn't match any unpaid renewal invoice, so it paid nothing. Please refund it in Razorpay. The customer hasn't been emailed about it.";
  const rows: EmailDetail[] = [
    ["Organization", `${args.orgName} (${args.orgId})`],
    ["Amount", args.amount],
    ["Razorpay payment", args.paymentId],
    ["Charged", args.chargedAt.toISOString().replace("T", " ").slice(0, 16) + " UTC"],
  ];
  const note = "Common causes: the plan's price changed in Meteroid, or the renewal was already paid another way.";
  const url = `https://dashboard.razorpay.com/app/payments/${args.paymentId}`;
  const html = renderEmailLayout({ title, previewText: subject, contentHtml: emailParagraph(message) + emailDetails(rows) + emailNote(note) + emailButton("Open in Razorpay", url) });
  return { subject, html, text: [title, message, detailsText(rows), note, `Open in Razorpay: ${url}`].join("\n\n") };
}
