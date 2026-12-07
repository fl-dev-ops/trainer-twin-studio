import { expect, test } from "bun:test";
import { autoRenewEmail, type AutoRenewEmailArgs } from "../../emails/auto-renew";
import { invoiceIssuedEmail } from "../../emails/invoice-issued";
import { invoicePaidEmail } from "../../emails/invoice-paid";
import { planPausedEmail } from "../../emails/plan-paused";
import { refundNeededEmail } from "../../emails/refund-needed";
import { renderBillingEmail, type BillingEmailArgs } from "../../emails/billing-shared";

/** No email ever names the card: no network, no digits. */
const CARD = /ending \d{4}|\b(Visa|Mastercard|RuPay|Amex)\b/i;

const args: AutoRenewEmailArgs = {
  event: "on", orgName: 'Acme <script>alert("org")</script> & Co',
  amount: "₹25,000.00", nextCharge: "11 Jan 2027", payBy: "15 Jan 2027", billingUrl: "https://dash.test/billing?org=a&view=renew",
};

test.each([
  ["on", "Auto-renew is on for your TrainerTwin plan", "Auto-renew is on", "View billing", "we'll charge ₹25,000.00 to your saved card and email you the receipt and invoice", "Next renewal: 11 Jan 2027"],
  ["off", "Auto-renew is off for your TrainerTwin plan", "Auto-renew is off", "View billing", "We won't charge your card again.", null],
  ["failed", "Action needed: your TrainerTwin renewal payment didn't go through", "Your renewal payment didn't go through", "Update card", "please update your card or check with your bank before 15 Jan 2027", "Pay by: 15 Jan 2027"],
  ["stopped", "Auto-renew has stopped for your TrainerTwin plan", "Auto-renew has stopped", "Set up auto-renew", "We can no longer charge your saved card.", null],
] as const)("rules 39/40/45/48: %s email has its subject, heading, amount, action and date, and never names the card", (event, subject, title, button, message, detail) => {
  const email = autoRenewEmail({ ...args, event });
  expect(email.subject).toBe(subject);
  expect(email.text.startsWith(title)).toBe(true);
  expect(email.text).toContain(message);
  expect(email.text).toContain(`Organization: ${args.orgName}`);
  expect(email.text).toContain(event === "failed" ? "Amount (tax included): ₹25,000.00" : "Each renewal (tax included): ₹25,000.00");
  expect(email.text).toContain(`${button}: ${args.billingUrl}`);
  expect(email.html).toContain(button);
  expect(email.html).toContain('href="https://dash.test/billing?org=a&amp;view=renew"');
  expect(email.html).not.toContain('<script>alert("org")</script>');
  expect(email.html).toContain("&lt;script&gt;");
  if (detail) expect(email.text).toContain(detail);
  if (event !== "on") expect(email.text).not.toContain("Next renewal");
  if (event !== "failed") expect(email.text).not.toContain("Pay by");
  if (event === "failed") expect(email.text).toContain("Your plan keeps working in the meantime, and your credits and history are safe.");
  for (const body of [email.subject, email.html, email.text]) expect(body).not.toMatch(CARD);
  expect(email.text).not.toMatch(/Pay online|bank details|SWIFT|IFSC|null|undefined/);
});

test("rule 45: failed email without a known pay-by day still says what happens, with no date", () => {
  const email = autoRenewEmail({ ...args, event: "failed", payBy: null, nextCharge: null });
  expect(email.text).toContain("please update your card or check with your bank. If the payment doesn't go through, new calls and learner credit assignments will pause");
  expect(email.text).not.toContain("Pay by");
  expect(email.text).not.toMatch(/null|undefined/);
});

test("auto-renew email escapes every supplied HTML field and preserves literal plain text", () => {
  const email = autoRenewEmail({ ...args, event: "failed", amount: "<amount>&", payBy: "<date>&", billingUrl: 'https://dash.test/billing?x=" onmouseover="bad' });
  for (const unsafe of ["<amount>", "<date>", 'href="https://dash.test/billing?x=" onmouseover="bad']) expect(email.html).not.toContain(unsafe);
  expect(email.html).toContain("&lt;amount&gt;&amp;");
  expect(email.html).toContain("&lt;date&gt;&amp;");
  expect(email.text).toContain("<amount>&");
});

const invoice: BillingEmailArgs = {
  event: "issued", orgName: "Acme", invoiceNumber: "INV-4242", amount: "₹25,000.00", dueDate: "13 Jan 2027",
  description: "TrainerTwin Paid plan", billingUrl: "https://dash.test/billing", payUrl: "https://rzp.io/should-not-appear",
  autoRenew: "paying",
};

test("rule 44: an invoice auto-renew pays never shows a way to pay again, nor the card", () => {
  const email = invoiceIssuedEmail(invoice);
  expect(email.text).toContain("Auto-renew is on, so we'll charge your saved card. There's nothing you need to do.");
  for (const body of [email.html, email.text]) {
    expect(body).not.toContain(invoice.payUrl!);
    expect(body).not.toMatch(/Pay online|Pay ₹25,000.00 now|reply to this email and we'll send/);
    expect(body).not.toMatch(/ending \d{4}|Visa/);
  }
});

test.each(["issued", "reminder", "paused"] as const)("rule 44: shared %s rendering cannot expose a link while auto-renew pays", (event) => {
  const email = renderBillingEmail({ ...invoice, event }, { subject: "subject", title: "title", message: "message" });
  for (const body of [email.html, email.text]) expect(body).not.toContain(invoice.payUrl!);
  expect(email.text).not.toContain("Pay online:");
});

test("rule 44: auto-renew's paid email says the plan renewed and the card was charged, without naming it", () => {
  const email = invoicePaidEmail({ ...invoice, event: "paid", autoRenew: "charged", outcome: "Your plan is active: calls and credits work as normal." });
  expect(email.subject).toBe("Your TrainerTwin plan has renewed: payment of ₹25,000.00 received");
  expect(email.text.startsWith("Your plan has renewed")).toBe(true);
  expect(email.text).toContain("We've charged ₹25,000.00 to your saved card for your TrainerTwin plan renewal. Thank you.");
  expect(email.text).toContain("Amount paid (tax included): ₹25,000.00");
  expect(email.text).toContain("Your receipt and invoice are attached.");
  for (const body of [email.html, email.text]) {
    expect(body).not.toContain(invoice.payUrl!);
    expect(body).not.toContain("Due date");
    expect(body).not.toMatch(CARD);
  }
});

test("a by-hand payment keeps the plain 'Payment received' email", () => {
  const email = invoicePaidEmail({ ...invoice, event: "paid", autoRenew: null, outcome: null });
  expect(email.subject).toBe("Payment received for invoice INV-4242: thank you");
  expect(email.text).not.toContain("saved card");
});

test("rules 45–46: the paused email after auto-renew failed says the payment couldn't be collected, with Pay now", () => {
  const email = planPausedEmail({ ...invoice, event: "paused", autoRenew: "failed", payUrl: "https://rzp.io/pay" });
  expect(email.text).toContain("We couldn't collect the payment for your plan renewal, so new calls and learner credit assignments are paused.");
  expect(email.text).toContain("Pay online: https://rzp.io/pay");
  expect(email.html).toContain("Pay ₹25,000.00 now");
  expect(email.text).not.toMatch(CARD);
  const plain = planPausedEmail({ ...invoice, event: "paused", autoRenew: null, payUrl: "https://rzp.io/pay" });
  expect(plain.text).toContain("Pay your overdue invoices to resume.");
});

test("rule 40: without auto-renew the issued email restores Pay now or the request-a-link fallback", () => {
  const payable = invoiceIssuedEmail({ ...invoice, autoRenew: null });
  expect(payable.text).toContain(`Pay online: ${invoice.payUrl}`);
  expect(payable.html).toContain("Pay ₹25,000.00 now");
  const fallback = invoiceIssuedEmail({ ...invoice, autoRenew: null, payUrl: null });
  expect(fallback.text).toContain("reply to this email and we'll send you a payment link.");
  expect(fallback.text).not.toContain("Auto-renew is on");
});

test("rule 43: the staff refund email names the org, amount and Razorpay payment, and links to it", () => {
  const email = refundNeededEmail({ orgId: "org_1", orgName: "Acme <b>", paymentId: "pay_ABC", amount: "$300.00", chargedAt: new Date("2027-01-11T06:02:00Z") });
  expect(email.subject).toBe("Refund needed: $300.00 auto-renew charge for Acme <b>");
  expect(email.text).toContain("Organization: Acme <b> (org_1)");
  expect(email.text).toContain("Razorpay payment: pay_ABC");
  expect(email.text).toContain("Charged: 2027-01-11 06:02 UTC");
  expect(email.text).toContain("Open in Razorpay: https://dashboard.razorpay.com/app/payments/pay_ABC");
  expect(email.html).not.toContain("Acme <b>");
});
