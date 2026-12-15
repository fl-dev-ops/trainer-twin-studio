import "./flow-env";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { http, HttpResponse } from "msw";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "../lib/minutes-test-db";
import { fundOrg } from "../setup/meteroid";
import { outsideServices } from "./harness";
import { billingOverview, buyPacks, recordInvoice, saveBillingDetails } from "@/lib/billing/billing";
import { toInvoice } from "@/lib/billing/meteroid";
import { billingDetailsInput, type BillingDetails, taxFor } from "@/lib/billing/details";
import { packPrice } from "@/lib/billing/pricing";

mock.module("workflow/api", () => ({ start: async () => ({ runId: "currency-flow-run" }) }));
mock.module("@/lib/schedule-org-credits", () => ({ scheduleOrgSync: async () => {}, scheduleOrgUsage: async () => {} }));

type Json = Record<string, unknown>;
const india = billingDetailsInput.parse({ legalName: "India Ltd", country: "IN", line1: "1 Anna Salai", city: "Chennai", state: "33", postalCode: "600002", emails: ["accounts@example.com"], phone: "+919876543210" });
const uae = billingDetailsInput.parse({ legalName: "Export Ltd", country: "AE", line1: "1 Marina", city: "Dubai", emails: ["accounts@example.com"], phone: "+971501234567" });

describe.skipIf(!localMinutesDb)("rules 4, 36–37: billing currency through the real database and fake Meteroid", () => {
  let f: MinutesFixture;
  const outside = outsideServices();
  const patches: Json[] = [], topups: { body: Json; key: string | null }[] = [];
  const invoices = new Map<string, Json>();
  let subscriptionCurrency = "INR", patchStatus = 200;
  const envNames = ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"];
  const previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  const billing = () => db.orgBilling.findUniqueOrThrow({ where: { orgId: f.org.id } });
  const subscriptionId = () => `paid-${f.org.id}`;
  const rawInvoice = (id: string, currency = "INR", total = 25_000_00, extra: Json = {}) => ({
    id, invoice_number: `INV-${id}`, status: "FINALIZED", payment_status: "UNPAID", invoice_type: "RECURRING",
    customer_id: `customer_${f.org.id}`, subscription_id: subscriptionId(), currency, total, subtotal: total, tax_amount: 0,
    invoice_date: "2099-12-11", finalized_at: "2099-12-11T00:00:05Z", due_date: "2099-12-13", transactions: [],
    line_items: [{ name: "Paid plan", quantity: "1", unit_price: String(total / 100), start_date: "2099-12-11", end_date: "2100-01-11" }], ...extra,
  });
  async function configure(plan: "trial" | "paid", currency: string, details: BillingDetails, pending = false) {
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { plan, currency, billingDetails: details, paidSubscriptionId: plan === "paid" || pending ? subscriptionId() : null } });
  }

  beforeEach(async () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_currency";
    process.env.RAZORPAY_KEY_SECRET = "currency-secret";
    patches.length = topups.length = 0; invoices.clear(); patchStatus = 200; subscriptionCurrency = "INR";
    outside.start(); f = minutesFixture(); await f.create(); await fundOrg({ orgId: f.org.id, minutes: 0 });
    outside.use(
      http.patch("https://meteroid.test/api/v1/customers/:id", async ({ request, params }) => {
        expect(params.id).toBe(`customer_${f.org.id}`);
        const body = await request.json() as Json;
        patches.push(body);
        return HttpResponse.json(patchStatus === 200 ? { id: params.id, ...body } : { error: "Meteroid refused or is down" }, { status: patchStatus });
      }),
      http.get("https://meteroid.test/api/v1/subscriptions/:id", ({ params }) => HttpResponse.json({
        id: params.id, status: "ACTIVE", plan_name: "India plan", customer_id: `customer_${f.org.id}`,
        currency: subscriptionCurrency, period: "MONTHLY", current_period_end: "2100-01-11",
      })),
      http.post("https://meteroid.test/api/v1/customers/:id/top-ups", async ({ request }) => {
        const body = await request.json() as Json;
        topups.push({ body, key: request.headers.get("idempotency-key") });
        const price = packPrice(Number(body.amount) / 100, taxFor(india).lines, "INR");
        const id = `pack-${f.org.id}-${topups.length}`;
        invoices.set(id, rawInvoice(id, "INR", price.grossCents, { subscription_id: null, invoice_type: "ONE_OFF", line_items: [{ name: "Purchase credits", quantity: String(body.amount), unit_price: body.unit_price }] }));
        return HttpResponse.json({ invoice_id: id });
      }),
      http.get("https://meteroid.test/api/v1/invoices/:id", ({ params }) => HttpResponse.json(invoices.get(String(params.id)) ?? {})),
    );
  });
  afterEach(async () => {
    await f.clean(); outside.stop(); expect(outside.unexpected).toEqual([]); outside.reset(); outside.resetHandlers();
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });

  test("rule 36: Trial moves USD → INR → USD and each Meteroid PATCH carries the chosen currency", async () => {
    await saveBillingDetails(f.org.id, { ...india, country: " in " });
    expect(await billing()).toMatchObject({ currency: "INR", billingDetails: india });
    expect(patches[0]).toMatchObject({ currency: "INR", custom_taxes: [{ tax_code: "CGST" }, { tax_code: "SGST" }] });
    await saveBillingDetails(f.org.id, uae);
    expect(await billing()).toMatchObject({ currency: "USD", billingDetails: uae });
    expect(patches[1]).toMatchObject({ currency: "USD", is_tax_exempt: true });
  });

  for (const [label, plan, pending] of [["Paid", "paid", false], ["upgrade waiting", "trial", true]] as const) {
    test(`rule 37: ${label} refuses India → export across currencies before calling Meteroid`, async () => {
      await configure(plan, "INR", india, pending);
      await expect(saveBillingDetails(f.org.id, uae)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("contact TrainerTwin") });
      expect(patches).toEqual([]);
      expect(await billing()).toMatchObject({ currency: "INR", billingDetails: india });
    });
    test(`rule 37: ${label} refuses export → India across currencies before calling Meteroid`, async () => {
      await configure(plan, "USD", uae, pending);
      await expect(saveBillingDetails(f.org.id, india)).rejects.toMatchObject({ status: 409 });
      expect(patches).toEqual([]);
      expect(await billing()).toMatchObject({ currency: "USD", billingDetails: uae });
    });
    test(`rule 37: ${label} allows edits and state changes that keep INR`, async () => {
      await configure(plan, "INR", india, pending);
      const edited = { ...india, city: "Bengaluru", state: "29", postalCode: "560001" };
      await saveBillingDetails(f.org.id, edited);
      expect(await billing()).toMatchObject({ currency: "INR", billingDetails: edited });
      expect(patches[0]).toMatchObject({ currency: "INR", custom_taxes: [{ tax_code: "IGST" }] });
    });
    test(`rule 37: ${label} allows changing between two USD countries`, async () => {
      await configure(plan, "USD", uae, pending);
      await saveBillingDetails(f.org.id, { ...uae, country: "US", city: "Boston" });
      expect(await billing()).toMatchObject({ currency: "USD", billingDetails: { country: "US", city: "Boston" } });
      expect(patches[0]).toMatchObject({ currency: "USD" });
    });
  }

  test("rule 37: a legacy USD Indian Paid org can keep editing its unchanged country", async () => {
    await configure("paid", "USD", india);
    await saveBillingDetails(f.org.id, { ...india, legalName: "Renamed India Ltd" });
    expect(await billing()).toMatchObject({ currency: "USD", billingDetails: { legalName: "Renamed India Ltd" } });
    expect(patches[0]).toMatchObject({ currency: "USD" });
  });

  test.each([400, 429, 500, 503])("rules 8/36: failed Meteroid PATCH (%s) saves neither currency nor details", async (status) => {
    await configure("trial", "USD", uae); patchStatus = status;
    const error = console.error; console.error = () => {};
    try { await expect(saveBillingDetails(f.org.id, india)).rejects.toMatchObject({ status: 502 }); }
    finally { console.error = error; }
    expect(patches).toHaveLength(1);
    expect(await billing()).toMatchObject({ currency: "USD", billingDetails: uae });
  });

  test.each([["INR", "USD"], ["USD", "INR"]] as const)("rule 37: %s org refuses to adopt a %s invoice subscription and records it as other", async (currency, invoiceCurrency) => {
    await configure("trial", currency, currency === "INR" ? india : uae); subscriptionCurrency = invoiceCurrency;
    const log = console.error; console.error = () => {};
    try {
      const row = await recordInvoice(toInvoice(rawInvoice(`wrong-${f.org.id}`, invoiceCurrency)), f.org.id);
      expect(row).toMatchObject({ kind: "other", currency: invoiceCurrency });
    } finally { console.error = log; }
    expect(await billing()).toMatchObject({ plan: "trial", paidSubscriptionId: null, currency });
  });

  test("rule 37: matching INR invoice adopts the live plan as upgrade without prematurely leaving Trial", async () => {
    await configure("trial", "INR", india);
    const row = await recordInvoice(toInvoice(rawInvoice(`upgrade-${f.org.id}`)), f.org.id);
    expect(row).toMatchObject({ kind: "upgrade", currency: "INR" });
    expect(await billing()).toMatchObject({ plan: "trial", paidSubscriptionId: subscriptionId() });
  });

  test.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])("rules 4/37: buying %s INR packs uses ₹2,500 per pack and the org currency", async (packs) => {
    await configure("paid", "INR", india);
    const result = await buyPacks(f.org.id, packs, `buy-${packs}`);
    const price = packPrice(packs, taxFor(india).lines, "INR");
    expect(topups).toHaveLength(1);
    expect(topups[0]).toMatchObject({ key: `pack-${f.org.id}-buy-${packs}`, body: { amount: packs * 100, credit_unit: "MINS", collection: "SEND_INVOICE", unit_price: price.unitPrice } });
    expect(result.totalCents).toBe(price.grossCents);
    expect(result.payUrl).toContain("https://rzp.io/");
    expect(outside.paymentLinks[0]).toMatchObject({ currency: "INR", amount: price.grossCents });
    expect(await db.billingInvoice.findUniqueOrThrow({ where: { id: result.invoiceId } })).toMatchObject({ kind: "pack", currency: "INR", credits: packs * 100 });
  });

  test("rule 37: an unsupported org currency refuses a pack before a Meteroid request", async () => {
    await configure("paid", "AED", uae);
    await expect(buyPacks(f.org.id, 1, "unsupported")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("AED") });
    expect(topups).toEqual([]);
  });

  test("rule 37: buyPacks must refuse a Paid plan whose currency differs from the org currency", async () => {
    await configure("paid", "INR", india); subscriptionCurrency = "USD";
    await recordInvoice(toInvoice(rawInvoice(`paid-usd-${f.org.id}`, "USD", 30_000, { payment_status: "PAID" })), f.org.id);
    await expect(buyPacks(f.org.id, 1, "currency-mismatch")).rejects.toMatchObject({ status: 409 });
    expect(topups).toEqual([]);
  });

  test.each(["INR", "USD"] as const)("rules 4/36/37: overview exposes org currency, pack price and latest plan currency for %s", async (currency) => {
    await configure("paid", currency, currency === "INR" ? india : uae);
    await recordInvoice(toInvoice(rawInvoice(`plan-${f.org.id}`, currency, currency === "INR" ? 2_500_000 : 30_000)), f.org.id);
    expect(await billingOverview(f.org.id, new Date("2099-12-11"))).toMatchObject({
      billed: true, currency, planCurrency: currency, planCents: currency === "INR" ? 2_500_000 : 30_000,
      pack: { credits: 100, cents: currency === "INR" ? 250_000 : 2_500, currency, maxPacks: 10 },
    });
  });
});
