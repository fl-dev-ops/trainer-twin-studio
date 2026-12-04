/** Auto-renew emails (specs/billing.md rules 39, 40, 45, 48): about the saved card, not one invoice. */
import { renderEmailLayout } from "./layout";
import { detailsText, emailButton, emailDetails, emailNote, emailParagraph, type EmailDetail } from "./components";

export type AutoRenewEmailArgs = {
  event: "on" | "off" | "failed" | "stopped";
  orgName: string;
  /** "card ending 4242" (network and last four digits only). */
  card: string | null;
  /** Each renewal, tax included: "$300.00". */
  amount: string;
  /** The next charge day ("11 Jan 2027"), when there is one. */
  nextCharge: string | null;
  billingUrl: string;
};

const CONTENT: Record<AutoRenewEmailArgs["event"], (args: AutoRenewEmailArgs) => { subject: string; title: string; message: string; note?: string; button: string }> = {
  on: (a) => ({
    subject: "Auto-renew is on for your TrainerTwin plan",
    title: "Auto-renew is on",
    message: `We'll charge your ${a.card ?? "saved card"} ${a.amount} on each renewal day, and email you the invoice and receipt.`,
    note: "You can change the card or turn auto-renew off on the Billing page at any time.",
    button: "View billing",
  }),
  off: (a) => ({
    subject: "Auto-renew is off for your TrainerTwin plan",
    title: "Auto-renew is off",
    message: `Your card won't be charged any more. Your plan continues: we'll email each invoice (${a.amount}) for you to pay.`,
    button: "View billing",
  }),
  failed: (a) => ({
    subject: "We couldn't charge your card for your TrainerTwin plan",
    title: "We couldn't charge your card",
    message: `Your ${a.card ?? "saved card"} was declined for ${a.amount}. We'll try again over the next 3 days. Update your card to pay it now.`,
    note: "Your plan keeps working while we retry.",
    button: "Update card",
  }),
  stopped: (a) => ({
    subject: "Auto-renew stopped for your TrainerTwin plan",
    title: "Auto-renew stopped",
    message: `We can't charge your ${a.card ?? "saved card"} any more (it was cancelled, expired or declined too often). Your plan continues: we'll email each invoice for you to pay, or you can set up auto-renew again.`,
    button: "Set up auto-renew",
  }),
};

export function autoRenewEmail(args: AutoRenewEmailArgs) {
  const content = CONTENT[args.event](args);
  const rows: EmailDetail[] = [["Organization", args.orgName], ["Each renewal (tax included)", args.amount]];
  if (args.card) rows.push(["Card", args.card]);
  if (args.nextCharge && (args.event === "on" || args.event === "failed")) rows.push([args.event === "on" ? "Next charge" : "Renewal", args.nextCharge]);
  const html = renderEmailLayout({
    title: content.title, previewText: content.subject,
    contentHtml: emailParagraph(content.message) + emailDetails(rows) + (content.note ? emailNote(content.note) : "") + emailButton(content.button, args.billingUrl),
  });
  return { subject: content.subject, html, text: [content.title, content.message, detailsText(rows), content.note, `${content.button}: ${args.billingUrl}`].filter(Boolean).join("\n\n") };
}
