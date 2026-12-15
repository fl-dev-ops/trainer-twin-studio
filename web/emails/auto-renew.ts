/**
 * Auto-renew emails (specs/billing.md rules 39, 40, 45, 48): about auto-renew itself, not one invoice. They never name
 * the card (no network, no digits): the Billing page shows which card is saved.
 */
import { renderEmailLayout } from "./layout";
import { detailsText, emailButton, emailDetails, emailNote, emailParagraph, type EmailDetail } from "./components";

export type AutoRenewEmailArgs = {
  event: "on" | "off" | "failed" | "stopped";
  orgName: string;
  /** Each renewal, tax included: "$300.00". */
  amount: string;
  /** "on": the next renewal day ("11 Jan 2027"), when known. */
  nextCharge: string | null;
  /** "failed": the last day to pay before the plan pauses ("15 Jan 2027"), when known. */
  payBy?: string | null;
  billingUrl: string;
};

type Content = { subject: string; title: string; paragraphs: string[]; note?: string; button: string };

const CONTENT: Record<AutoRenewEmailArgs["event"], (args: AutoRenewEmailArgs) => Content> = {
  on: (a) => ({
    subject: "Auto-renew is on for your TrainerTwin plan",
    title: "Auto-renew is on",
    paragraphs: [
      "Your TrainerTwin plan will now renew automatically.",
      `On each renewal day we'll charge ${a.amount} to your saved card and email you the receipt and invoice. There's nothing else you need to do.`,
    ],
    note: "You can change your card or turn off auto-renew at any time on the Billing page.",
    button: "View billing",
  }),
  off: (a) => ({
    subject: "Auto-renew is off for your TrainerTwin plan",
    title: "Auto-renew is off",
    paragraphs: [
      "We won't charge your card again.",
      `Your plan stays active. From now on, we'll email you each invoice (${a.amount}) to pay online.`,
    ],
    note: "You can turn auto-renew back on at any time on the Billing page.",
    button: "View billing",
  }),
  failed: (a) => ({
    subject: "Action needed: your TrainerTwin renewal payment didn't go through",
    title: "Your renewal payment didn't go through",
    paragraphs: [
      `We tried to charge ${a.amount} for your TrainerTwin plan renewal, but the payment was declined. We'll try again automatically over the next few days.`,
      a.payBy
        ? `To avoid any interruption, please update your card or check with your bank before ${a.payBy}. If the payment still hasn't gone through by then, new calls and learner credit assignments will pause until the invoice is paid.`
        : "To avoid any interruption, please update your card or check with your bank. If the payment doesn't go through, new calls and learner credit assignments will pause until the invoice is paid.",
    ],
    note: "Your plan keeps working in the meantime, and your credits and history are safe.",
    button: "Update card",
  }),
  stopped: () => ({
    subject: "Auto-renew has stopped for your TrainerTwin plan",
    title: "Auto-renew has stopped",
    paragraphs: [
      "We can no longer charge your saved card. This usually happens when a card expires or is cancelled, or when your bank stops the automatic payment.",
      "Your plan stays active. From now on, we'll email you each invoice to pay online.",
    ],
    note: "To have your plan renew automatically again, set up auto-renew on the Billing page.",
    button: "Set up auto-renew",
  }),
};

export function autoRenewEmail(args: AutoRenewEmailArgs) {
  const content = CONTENT[args.event](args);
  const rows: EmailDetail[] = [["Organization", args.orgName], [args.event === "failed" ? "Amount (tax included)" : "Each renewal (tax included)", args.amount]];
  if (args.event === "on" && args.nextCharge) rows.push(["Next renewal", args.nextCharge]);
  if (args.event === "failed" && args.payBy) rows.push(["Pay by", args.payBy]);
  const html = renderEmailLayout({
    title: content.title, previewText: content.subject,
    contentHtml: content.paragraphs.map(emailParagraph).join("") + emailDetails(rows) + (content.note ? emailNote(content.note) : "") + emailButton(content.button, args.billingUrl),
  });
  return {
    subject: content.subject,
    html,
    text: [content.title, ...content.paragraphs, detailsText(rows), content.note, `${content.button}: ${args.billingUrl}`].filter(Boolean).join("\n\n"),
  };
}
