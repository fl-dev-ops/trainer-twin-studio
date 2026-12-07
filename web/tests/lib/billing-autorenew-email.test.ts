import { expect, test } from "bun:test";
import { autoRenewEmail, type AutoRenewEmailArgs } from "../../emails/auto-renew";
import { invoiceIssuedEmail } from "../../emails/invoice-issued";
import { invoicePaidEmail } from "../../emails/invoice-paid";
import { renderBillingEmail, type BillingEmailArgs } from "../../emails/billing-shared";

const args: AutoRenewEmailArgs = {
  event: "on", orgName: 'Acme <script>alert("org")</script> & Co', card: "Visa card ending 4242",
  amount: "₹25,000.00", nextCharge: "11 Jan 2027", billingUrl: "https://dash.test/billing?org=a&view=renew",
};

test.each([
  ["on", "Auto-renew is on for your TrainerTwin plan", "View billing", "We'll charge your Visa card ending 4242 ₹25,000.00 on each renewal day", "Next charge: 11 Jan 2027"],
  ["off", "Auto-renew is off for your TrainerTwin plan", "View billing", "Your card won't be charged any more. Your plan continues", null],
  ["failed", "We couldn't charge your card for your TrainerTwin plan", "Update card", "We'll try again over the next 3 days. Update your card to pay it now.", "Renewal: 11 Jan 2027"],
  ["stopped", "Auto-renew stopped for your TrainerTwin plan", "Set up auto-renew", "it was cancelled, expired or declined too often", null],
] as const)("rules 39/40/45/48: %s email has its subject, card, amount, action and charge day", (event, subject, button, message, next) => {
  const email = autoRenewEmail({ ...args, event });
  expect(email.subject).toBe(subject);
  expect(email.text).toContain(message);
  expect(email.text).toContain(`Organization: ${args.orgName}`);
  expect(email.text).toContain("Each renewal (tax included): ₹25,000.00");
  expect(email.text).toContain("Card: Visa card ending 4242");
  expect(email.text).toContain(`${button}: ${args.billingUrl}`);
  expect(email.html).toContain(button);
  expect(email.html).toContain('href="https://dash.test/billing?org=a&amp;view=renew"');
  expect(email.html).not.toContain('<script>alert("org")</script>');
  expect(email.html).toContain("&lt;script&gt;");
  if (next) expect(email.text).toContain(next);
  else expect(email.text).not.toContain(args.nextCharge!);
  if (event === "failed") expect(email.text).toContain("Your plan keeps working while we retry.");
  expect(email.text).not.toMatch(/Pay online|bank details|SWIFT|IFSC/);
});

test.each(["on", "off", "failed", "stopped"] as const)("%s email works before a card or next charge is known", (event) => {
  const email = autoRenewEmail({ ...args, event, card: null, nextCharge: null });
  expect(email.text).not.toContain("Card:");
  expect(email.text).not.toContain("Next charge:");
  expect(email.text).not.toContain("Renewal:");
  expect(email.text).not.toMatch(/null|undefined/);
  if (event !== "off") expect(email.text).toContain("saved card");
});

test("auto-renew email escapes every supplied HTML field and preserves literal plain text", () => {
  const email = autoRenewEmail({ ...args, card: '<img src=x onerror="card">', amount: "<amount>&", nextCharge: "<date>&", billingUrl: 'https://dash.test/billing?x=" onmouseover="bad' });
  for (const unsafe of ["<img src=x", "<amount>", "<date>", 'href="https://dash.test/billing?x=" onmouseover="bad']) expect(email.html).not.toContain(unsafe);
  expect(email.html).toContain("&lt;img");
  expect(email.html).toContain("&lt;amount&gt;&amp;");
  expect(email.html).toContain("&lt;date&gt;&amp;");
  expect(email.text).toContain('<img src=x onerror="card">');
});

const invoice: BillingEmailArgs = {
  event: "issued", orgName: "Acme", invoiceNumber: "INV-4242", amount: "₹25,000.00", dueDate: "13 Jan 2027",
  description: "TrainerTwin Paid plan", billingUrl: "https://dash.test/billing", payUrl: "https://rzp.io/should-not-appear",
  autoCharge: { card: "Visa card ending 4242" },
};

test("rule 44: issued auto-renew email explains the saved-card charge and suppresses every way to pay again", () => {
  const email = invoiceIssuedEmail(invoice);
  expect(email.subject).toBe("Your TrainerTwin invoice INV-4242: ₹25,000.00 due 13 Jan 2027");
  expect(email.text).toContain("Your plan renews today. Your invoice is attached.");
  expect(email.text).toContain("Auto-renew is on: we'll charge your Visa card ending 4242. There's nothing you need to do.");
  for (const body of [email.html, email.text]) {
    expect(body).not.toContain(invoice.payUrl!);
    expect(body).not.toMatch(/Pay online|Pay ₹25,000.00 now|reply to this email and we'll send/);
    expect(body).toContain("View billing");
  }
});

test.each(["issued", "reminder", "paused"] as const)("rule 44: shared %s rendering cannot expose a link alongside autoCharge", (event) => {
  const email = renderBillingEmail({ ...invoice, event }, { subject: "subject", title: "title", message: "message" });
  for (const body of [email.html, email.text]) expect(body).not.toContain(invoice.payUrl!);
  expect(email.text).not.toContain("Pay online:");
});

test("rule 44: a paid email preserves the card outcome, attaches no payment guidance and hides due date", () => {
  const outcome = "Your plan renewed: we charged your Visa card ending 4242.";
  const email = invoicePaidEmail({ ...invoice, event: "paid", outcome });
  expect(email.subject).toBe("Payment received for invoice INV-4242: thank you");
  expect(email.text).toContain("Amount paid (tax included): ₹25,000.00");
  expect(email.text).toContain(outcome);
  expect(email.text).toContain("Your receipt and invoice are attached.");
  for (const body of [email.html, email.text]) {
    expect(body).not.toContain(invoice.payUrl!);
    expect(body).not.toContain("Due date");
    expect(body).not.toContain("we'll charge your");
  }
});

test("rule 40: without auto-renew the issued email restores Pay now or the request-a-link fallback", () => {
  const payable = invoiceIssuedEmail({ ...invoice, autoCharge: null });
  expect(payable.text).toContain(`Pay online: ${invoice.payUrl}`);
  expect(payable.html).toContain("Pay ₹25,000.00 now");
  const fallback = invoiceIssuedEmail({ ...invoice, autoCharge: null, payUrl: null });
  expect(fallback.text).toContain("reply to this email and we'll send you a payment link.");
  expect(fallback.text).not.toContain("Auto-renew is on");
});
