import { beforeEach, expect, mock, test } from "bun:test";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BillingInvoiceView, billingOverview } from "@/lib/billing/billing";

type Overview = Extract<Awaited<ReturnType<typeof billingOverview>>, { billed: true }>;
let overview: Overview;
mock.module("@/lib/api", () => ({ api: {}, useApi: () => overview }));
mock.module("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
const { AutoRenewSection } = await import("@/components/billing/auto-renew-section");
const { BillingPage } = await import("@/components/billing/billing-page");
type Auto = NonNullable<ComponentProps<typeof AutoRenewSection>["autoRenew"]>;

function renderSection(autoRenew: Auto | null, blocked: string | null = null, available = true) {
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><AutoRenewSection autoRenew={autoRenew} blocked={blocked} available={available} /></QueryClientProvider>);
}
function renderPage() {
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><BillingPage /></QueryClientProvider>);
}
const auto: Auto = { status: "on", card: "Visa card ending 4242", amount: "₹25,000.00", nextChargeAt: "2027-01-11T06:00:00Z", checkoutUrl: null };
const due: BillingInvoiceView = {
  id: "renewal", number: "INV-4242", kind: "renewal", description: "TrainerTwin Paid plan", status: "unpaid", totalCents: 2_500_000,
  currency: "INR", subscriptionId: "paid-sub", payUrl: null, autoPay: true, issuedAt: "2026-12-11T00:00:00Z", dueDate: "2026-12-13", paidAt: null,
};
beforeEach(() => {
  overview = {
    billed: true, plan: "paid", upgradePending: false, upgradeInvoice: null, pausedAt: null, overdueInvoice: null, dueInvoice: null,
    planCents: 2_500_000, planCurrency: "INR", renewsOn: "2027-01-11", details: { legalName: "India Ltd", country: "IN", state: "33", line1: "1 Road", city: "Chennai", postalCode: "600001", emails: ["accounts@example.com"], phone: "+919876543210" },
    tax: "cgst_sgst", currency: "INR", autoRenew: null, pack: { credits: 100, cents: 250_000, currency: "INR", maxPacks: 10 }, invoices: [],
  };
});

test("rules 38/40: Off offers an enabled turn-on action and explains invoice payments", () => {
  const html = renderSection(null);
  expect(html).toContain(">Off</span>");
  expect(html).toContain("Turn on auto-renew");
  expect(html).toContain("Off: we email each invoice for you to pay.");
  expect(html).not.toContain('disabled=""');
});
test.each(["Pay the overdue invoice first.", "Add your billing details first."])("rule 38: blocked turn-on explains %s and disables the action", (reason) => {
  const html = renderSection(null, reason);
  expect(html).toContain(reason);
  expect(html).toContain('disabled=""');
});
test.each([null, auto])("rule 38: Trial hides auto-renew, even if supplied an old saved-card row %j", (row) => {
  expect(renderSection(row, null, false)).toBe("");
});
test("rule 39: created state offers Save card and Cancel, without claiming auto-renew is on", () => {
  const html = renderSection({ ...auto, status: "created", checkoutUrl: "https://rzp.io/sub" });
  expect(html).toContain("Waiting for your card");
  expect(html).toContain("Finish saving your card with Razorpay to turn it on.");
  expect(html).toContain("Save card");
  expect(html).toContain(">Cancel</button>");
  expect(html).not.toContain("Change card");
  expect(html).not.toContain(">Turn off</button>");
});
test("rules 39/47: on state shows card, INR amount, next charge day and both management actions", () => {
  const html = renderSection(auto);
  expect(html).toContain(">On</span>");
  expect(html).toContain("Charges your Visa card ending 4242 ₹25,000.00 on each renewal · next 11 Jan 2027.");
  expect(html).toContain("Change card");
  expect(html).toContain("Turn off");
});
test("rule 39: a saved card and next charge not yet known have readable fallbacks", () => {
  const html = renderSection({ ...auto, card: null, nextChargeAt: null });
  expect(html).toContain("Charges your saved card ₹25,000.00 on each renewal.");
  expect(html).not.toMatch(/next null|undefined/);
});
test("rule 45: retrying shows declined-card guidance and says the plan keeps working", () => {
  const html = renderSection({ ...auto, status: "retrying" });
  expect(html).toContain("Card declined");
  expect(html).toContain("We couldn&#x27;t charge your card");
  expect(html).toContain("Your plan keeps working meanwhile.");
  expect(html).toContain("Update card");
});
test("rule 46: stopped shows the fallback invoice guidance and hides the next charge date", () => {
  const html = renderSection({ ...auto, status: "stopped" });
  expect(html).toContain("Stopped");
  expect(html).toContain("Auto-renew stopped");
  expect(html).toContain("Pay this renewal&#x27;s invoice below");
  expect(html).toContain("Update card");
  expect(html).not.toContain("next 11 Jan 2027");
});
test("rule 51: paused state renders Paused and card-management actions", () => {
  const html = renderSection({ ...auto, status: "paused" });
  expect(html).toContain(">Paused</span>");
  expect(html).toContain("Change card");
  expect(html).toContain("Turn off");
});
test.each([["INR", 2_500_000, 250_000, "₹25,000.00", "₹2,500.00"], ["USD", 30_000, 2_500, "$300.00", "$25.00"]] as const)("rules 4/36/37: Billing page renders the plan and pack in %s", (currency, plan, pack, planText, packText) => {
  overview.currency = overview.planCurrency = currency;
  overview.planCents = plan;
  overview.pack = { ...overview.pack, cents: pack, currency };
  const html = renderPage();
  expect(html).toContain(`${planText} / month, tax included`);
  expect(html).toContain(`100 credits for ${packText}, tax included`);
});
test("rule 37: Billing page uses planCurrency and invoice currency independently of pack currency", () => {
  overview.planCurrency = "USD"; overview.planCents = 30_000;
  overview.invoices = [{ ...due, currency: "USD", totalCents: 30_000 }];
  const html = renderPage();
  expect(html).toContain("$300.00 / month");
  expect(html).toContain("₹2,500.00");
  expect(html).not.toContain("₹300.00");
});
test("rule 44: dueInvoice autoPay row shows the automatic charge, INR total and no Pay now", () => {
  overview.dueInvoice = due; overview.invoices = [due]; overview.autoRenew = auto;
  const html = renderPage();
  expect(html).toContain("Invoice INV-4242: auto-renew charges your card");
  expect(html).toContain("Nothing to do: you&#x27;ll get the receipt by email.");
  expect(html).toContain("₹25,000.00");
  expect(html).not.toContain(">Pay now</button>");
});
test("rule 40: a due invoice without auto-renew restores Pay now", () => {
  overview.dueInvoice = { ...due, autoPay: false, payUrl: "https://rzp.io/pay" };
  overview.invoices = [overview.dueInvoice];
  const html = renderPage();
  expect(html).toContain("Invoice INV-4242 is due 13 Dec 2026");
  expect(html).toContain("Pay now");
});
test("rule 38: the full Billing page hides auto-renew for Trial", () => {
  overview.plan = "trial";
  const html = renderPage();
  expect(html).toContain("Trial plan");
  expect(html).not.toContain("Auto-renew");
  expect(html).not.toContain("Turn on auto-renew");
});
