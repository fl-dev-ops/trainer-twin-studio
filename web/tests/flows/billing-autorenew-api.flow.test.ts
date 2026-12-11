import "./flow-env";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { http, HttpResponse } from "msw";
import { decodePDFRawStream, PDFArray, PDFDocument, PDFRawStream } from "pdf-lib";
import { billingRouter } from "@/lib/billing/trpc";
import { invoicePdfFor } from "@/lib/billing/billing";
import { db, localMinutesDb, minutesFixture, type MinutesFixture } from "../lib/minutes-test-db";
import { fundOrg } from "../setup/meteroid";
import { outsideServices } from "./harness";
import { sellerReply } from "../setup/billing-meteroid-fixture";

describe.skipIf(!localMinutesDb)("auto-renew studio API and invoice PDF (rules 5, 38–40, 44, 47, 52)", () => {
  let f: MinutesFixture;
  const outside = outsideServices();
  const original = { RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET, METEROID_GRPC_URL: process.env.METEROID_GRPC_URL };
  const providerCalls: string[] = [];
  const caller = (role = "admin", orgId = f.org.id) => billingRouter.createCaller({ user: { ...f.trainer, orgId, orgSlug: f.org.slug, role } });
  const sub = () => `paid-${f.org.id}`;
  const autoId = () => `auto-${f.org.id}`;
  const invoiceId = () => `invoice-${f.org.id}`;
  const auto = (status = "created") => db.billingAutoRenew.create({ data: {
    id: autoId(), orgId: f.org.id, meteroidSubscriptionId: sub(), razorpaySubscriptionId: `sub-${f.org.id}`, razorpayPlanId: `plan-${f.org.id}`,
    amount: 30000, currency: "USD", status, firstChargeAt: new Date("2099-12-11T06:00:00Z"), nextChargeAt: new Date("2099-12-11T06:00:00Z"),
    cardNetwork: "Visa", cardLast4: "4242", ...(status === "ended" ? { endedAt: new Date(), endReason: "turned_off" } : {}),
  } });
  const details = { legalName: "API Ltd", country: "AE", line1: "1 Marina", city: "Dubai", emails: ["billing@example.com"], phone: "+971501234567" };
  beforeEach(async () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_api"; process.env.RAZORPAY_KEY_SECRET = "api-secret"; process.env.METEROID_GRPC_URL = "https://meteroid-grpc.test";
    f = minutesFixture(); await f.create(); await fundOrg({ orgId: f.org.id, minutes: 0 }); outside.start(); providerCalls.length = 0;
    outside.use(
      http.get("https://api.razorpay.com/v1/subscriptions/:id", ({ params }) => { providerCalls.push(`GET ${params.id}`); return HttpResponse.json({ id: params.id, status: "created" }); }),
      http.get("https://api.razorpay.com/v1/invoices", () => HttpResponse.json({ items: [] })),
      http.get("https://api.razorpay.com/v1/payments/:id", () => HttpResponse.json({ id: "pay_other", notes: {}, invoice_id: null })),
      http.post("https://meteroid-grpc.test/meteroid.api.invoicingentities.v1.InvoicingEntitiesService/GetInvoicingEntity", () => new HttpResponse(sellerReply())),
      http.get("https://meteroid.test/api/v1/invoices/:id", ({ params }) => HttpResponse.json({
        id: params.id, invoice_number: "INV-API", status: "FINALIZED", payment_status: "UNPAID", invoice_type: "RECURRING", customer_id: `customer_${f.org.id}`, subscription_id: sub(),
        currency: "USD", total: 30000, subtotal: 30000, tax_amount: 0, invoice_date: "2099-12-11", due_date: "2099-12-13", transactions: [],
        customer_details: { name: details.legalName, email: details.emails[0], billing_address: { line1: details.line1, city: details.city, country: "AE" } },
        line_items: [{ name: "Paid plan", quantity: "1", unit_price: "300", start_date: "2099-12-11", end_date: "2100-01-11" }],
      })),
    );
  });
  afterEach(async () => {
    await db.billingAutoCharge.deleteMany({ where: { orgId: f.org.id } }); await db.billingAutoRenew.deleteMany({ where: { orgId: f.org.id } }); await f.clean();
    outside.stop(); expect(outside.unexpected).toEqual([]); outside.reset();
    for (const [key, value] of Object.entries(original)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });

  const procedures = ["autoRenewOn", "autoRenewOff", "autoRenewRefresh", "autoRenewCardChange", "autoRenewCardChanged"] as const;
  type Api = ReturnType<typeof caller>;
  const invoke = (api: Api, procedure: typeof procedures[number]) => procedure === "autoRenewCardChanged" ? api[procedure]({ paymentId: "pay_valid" }) : api[procedure]();
  test.each(procedures)("rules 5/38: billing.%s refuses learners before provider work", async (procedure) => {
    await expect(invoke(caller("user"), procedure)).rejects.toMatchObject({ code: "FORBIDDEN" }); expect(providerCalls).toEqual([]);
    expect(await db.billingAutoRenew.count({ where: { orgId: f.org.id } })).toBe(0);
  });
  test.each(procedures)("rules 5/38: billing.%s requires a signed-in org", async (procedure) => {
    await expect(invoke(billingRouter.createCaller({ user: null }), procedure)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(invoke(billingRouter.createCaller({ user: null, signedIn: true }), procedure)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(providerCalls).toEqual([]);
  });
  test.each(["admin", "team"])("rules 38/47/52: %s can use card checkout and refresh the org's row", async (role) => {
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { plan: "paid", paidSubscriptionId: sub() } });
    await auto("authenticated");
    expect(await caller(role).autoRenewCardChange()).toEqual({ keyId: "rzp_test_api", subscriptionId: `sub-${f.org.id}`, notes: { autoRenewId: autoId() } });
    expect(await caller(role).autoRenewRefresh()).toEqual({ ok: true }); expect(providerCalls).toEqual([`GET sub-${f.org.id}`]);
  });
  test("rule 38: BillingError 400, 404 and 409 retain their API meaning", async () => {
    await expect(caller().autoRenewOn()).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Add your billing details first." });
    await expect(caller("admin", `missing-${f.org.id}`).autoRenewOn()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { billingDetails: details } });
    await expect(caller().autoRenewOn()).rejects.toMatchObject({ code: "CONFLICT", message: "Auto-renew is available on the Paid plan." });
    await expect(caller().autoRenewOff()).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(caller().autoRenewCardChange()).rejects.toMatchObject({ code: "CONFLICT" });
  });
  test("rule 40: provider failure becomes BAD_GATEWAY and leaves the row live", async () => {
    await auto("active");
    outside.use(http.post("https://api.razorpay.com/v1/subscriptions/:id/cancel", () => HttpResponse.json({ error: { description: "down" } }, { status: 503 })), http.get("https://api.razorpay.com/v1/subscriptions/:id", () => HttpResponse.json({ status: "active" })));
    await expect(caller().autoRenewOff()).rejects.toMatchObject({ code: "BAD_GATEWAY" });
    expect(await db.billingAutoRenew.findUniqueOrThrow({ where: { id: autoId() } })).toMatchObject({ status: "active", endedAt: null });
  });
  test("rule 52: refresh tolerates provider outage, returns ok and leaves state for daily repair", async () => {
    await db.orgBilling.update({ where: { orgId: f.org.id }, data: { plan: "paid", paidSubscriptionId: sub() } }); await auto();
    const before = await db.billingAutoRenew.findUniqueOrThrow({ where: { id: autoId() } });
    outside.use(http.get("https://api.razorpay.com/v1/subscriptions/:id", () => HttpResponse.json({ error: { description: "down" } }, { status: 503 })));
    expect(await caller().autoRenewRefresh()).toEqual({ ok: true }); expect(await db.billingAutoRenew.findUniqueOrThrow({ where: { id: autoId() } })).toEqual(before);
  });
  test("rule 47: another org's auto-renew is inaccessible", async () => {
    await auto("active"); await expect(caller("admin", `missing-${f.org.id}`).autoRenewCardChange()).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(caller().autoRenewCardChanged({ paymentId: "pay_other" })).rejects.toMatchObject({ code: "NOT_FOUND", message: "That payment isn't for your auto-renew." });
    expect(await db.billingAutoRenew.findUniqueOrThrow({ where: { id: autoId() } })).toMatchObject({ cardLast4: "4242" });
  });
  test.each(["", "pay_", "pay_bad-id", "pay_bad/id", "payment_123", "pay_abc?secret=1"])("rule 47: invalid payment ID %j is rejected before provider work", async (paymentId) => {
    await expect(caller().autoRenewCardChanged({ paymentId })).rejects.toMatchObject({ code: "BAD_REQUEST" }); expect(providerCalls).toEqual([]);
  });

  async function pdfText() {
    const pdf = await PDFDocument.load(await invoicePdfFor(f.org.id, invoiceId()));
    const contents = pdf.getPage(0).node.Contents() as PDFArray;
    const decoded = Array.from({ length: contents.size() }, (_, i) => Buffer.from(decodePDFRawStream(contents.lookup(i, PDFRawStream)).decode()).toString()).join("\n");
    const text = [...decoded.matchAll(/<([0-9A-F]+)> Tj/g)].map((match) => Buffer.from(match[1], "hex").toString("latin1")).join("\n");
    return { text, annotations: pdf.getPage(0).node.Annots()?.size() ?? 0 };
  }
  async function renewal(paymentLinkUrl: string | null = "https://rzp.io/stale") {
    await db.billingInvoice.create({ data: { id: invoiceId(), orgId: f.org.id, number: "INV-API", kind: "renewal", status: "unpaid", totalCents: 30000, currency: "USD", subscriptionId: sub(), issuedAt: new Date("2099-12-11"), dueDate: new Date("2099-12-13"), periodStart: new Date("2099-12-11"), paymentLinkUrl } });
  }
  test.each(["authenticated", "active", "pending"])("rule 44: %s renewal PDF suppresses even a stale stored payment link", async (status) => {
    await auto(status); await renewal(); const pdf = await pdfText();
    expect(pdf.text).toContain("INV-API"); expect(pdf.text).toContain("$300.00"); expect(pdf.text).not.toMatch(/Pay online|rzp.io|To pay, write|payment link/); expect(pdf.annotations).toBe(0);
  });
  test.each(["created", "halted", "paused", "ended"])("rules 40/44/46: %s renewal PDF offers its payment link", async (status) => {
    await auto(status); await renewal(); const pdf = await pdfText(); expect(pdf.text).toContain("Pay online"); expect(pdf.text).toContain("https://rzp.io/stale"); expect(pdf.annotations).toBe(1);
  });
  test("rule 44: a renewal before the first auto-renew period remains payable in its PDF", async () => {
    await auto("active"); await renewal();
    await db.billingInvoice.update({ where: { id: invoiceId() }, data: { periodStart: new Date("2099-12-09T05:59:59.999Z") } });
    expect((await pdfText()).text).toContain("Pay online");
  });
  test("rule 45: after grace the renewal PDF is payable despite auto-renew retrying", async () => {
    await auto("pending"); await renewal(); await db.billingInvoice.update({ where: { id: invoiceId() }, data: { dueDate: new Date("2000-01-01") } });
    expect((await pdfText()).text).toContain("Pay online");
  });
  test("rule 44: an auto-renew invoice without any stored link also omits reply-for-link guidance", async () => {
    await auto("active"); await renewal(null); const pdf = await pdfText(); expect(pdf.text).not.toMatch(/Pay online|To pay, write|payment link/); expect(pdf.annotations).toBe(0);
  });
});
