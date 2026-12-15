import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { cancelSubscription, changeSubscriptionPlan, createPlan, createSubscription, fetchPaymentWithCard, fetchSubscription, RazorpayError, subscriptionInvoices } from "@/lib/razorpay";
import { getSubscription } from "@/lib/billing/meteroid";

const server = setupServer();
const keys = ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "METEROID_API_KEY", "METEROID_API_URL"] as const;
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => { process.env.RAZORPAY_KEY_ID = "rzp_test_contract"; process.env.RAZORPAY_KEY_SECRET = "contract-secret"; process.env.METEROID_API_KEY = "test-meteroid-key"; process.env.METEROID_API_URL = "https://meteroid.test/api/v1"; });
afterEach(() => { server.resetHandlers(); for (const [key, value] of Object.entries(original)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
afterAll(() => server.close());

test.each(["INR", "USD"])("rule 39: Razorpay plan preserves %s amount, cycle, name and notes", async (currency) => {
  const input = { period: "monthly" as const, interval: 3, amount: 2500000, currency, name: "TrainerTwin – ₹ plan", notes: { orgId: "org-contract", meteroidSubscriptionId: "paid-contract" } };
  let calls = 0;
  server.use(http.post("https://api.razorpay.com/v1/plans", async ({ request }) => {
    calls++; expect(request.headers.get("authorization")).toBe(`Basic ${Buffer.from("rzp_test_contract:contract-secret").toString("base64")}`);
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(await request.json()).toEqual({ period: "monthly", interval: 3, item: { name: input.name, amount: input.amount, currency }, notes: input.notes });
    return HttpResponse.json({ id: "plan-contract", period: "monthly", interval: 3, item: { amount: input.amount, currency } });
  }));
  expect(await createPlan(input)).toMatchObject({ id: "plan-contract", item: { amount: input.amount, currency } }); expect(calls).toBe(1);
});
test("rule 39: subscription sends exact first charge, charge count and silent notifications", async () => {
  const notes = { orgId: "org-contract", meteroidSubscriptionId: "paid-contract" };
  server.use(http.post("https://api.razorpay.com/v1/subscriptions", async ({ request }) => {
    expect(await request.json()).toEqual({ plan_id: "plan-contract", total_count: 1200, start_at: 4100719200, customer_notify: 0, notes });
    return HttpResponse.json({ id: "sub-contract", status: "created", short_url: "https://rzp.io/contract" });
  }));
  expect(await createSubscription({ planId: "plan-contract", totalCount: 1200, startAt: 4100719200, notes })).toMatchObject({ id: "sub-contract", status: "created" });
});
test("rules 40, 47, 50, 52: provider paths encode IDs; cancel now, reprice at cycle end, expanded card and recent invoices", async () => {
  const requests: { path: string; method: string; body: unknown }[] = [];
  server.use(http.all("https://api.razorpay.com/v1/*", async ({ request }) => {
    const url = new URL(request.url); requests.push({ path: `${url.pathname}${url.search}`, method: request.method, body: request.method === "GET" ? null : await request.json() });
    return HttpResponse.json({ id: "reply", items: [{ id: "recent", payment_id: "pay_contract" }] });
  }));
  const id = "id /?&";
  expect((await fetchSubscription(id)).id).toBe("reply");
  await cancelSubscription(id); await changeSubscriptionPlan(id, "plan-next"); await fetchPaymentWithCard(id);
  expect(await subscriptionInvoices(id)).toEqual([{ id: "recent", payment_id: "pay_contract" }]);
  const encoded = encodeURIComponent(id);
  expect(requests).toEqual([
    { method: "GET", path: `/v1/subscriptions/${encoded}`, body: null },
    { method: "POST", path: `/v1/subscriptions/${encoded}/cancel`, body: { cancel_at_cycle_end: 0 } },
    { method: "PATCH", path: `/v1/subscriptions/${encoded}`, body: { plan_id: "plan-next", schedule_change_at: "cycle_end", customer_notify: false } },
    { method: "GET", path: `/v1/payments/${encoded}?expand[]=card`, body: null },
    { method: "GET", path: `/v1/invoices?subscription_id=${encoded}&count=20`, body: null },
  ]);
});
test.each([{}, { items: [] }])("rule 52: empty subscription invoices %j becomes an empty list", async (body) => {
  server.use(http.get("https://api.razorpay.com/v1/invoices", () => HttpResponse.json(body)));
  expect(await subscriptionInvoices("sub-empty")).toEqual([]);
});
test.each([400, 401, 404, 429, 500, 503])("Razorpay HTTP %s stays an actionable provider error", async (status) => {
  server.use(http.get("https://api.razorpay.com/v1/subscriptions/:id", () => HttpResponse.json({ error: { description: "provider refused" } }, { status })));
  await expect(fetchSubscription("sub-bad")).rejects.toBeInstanceOf(RazorpayError);
  await expect(fetchSubscription("sub-bad")).rejects.toMatchObject({ status, message: "Razorpay /subscriptions/sub-bad: provider refused" });
});
test("Razorpay non-JSON failure retains its HTTP status", async () => {
  server.use(http.get("https://api.razorpay.com/v1/subscriptions/:id", () => new HttpResponse("unavailable", { status: 503, statusText: "Service Unavailable" })));
  await expect(fetchSubscription("sub-bad")).rejects.toMatchObject({ status: 503, message: expect.stringContaining("Service Unavailable") });
});
test.each(["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"])("missing %s refuses every auto-renew provider operation before network", async (key) => {
  delete process.env[key]; let calls = 0;
  server.use(http.all("https://api.razorpay.com/v1/*", () => { calls++; return HttpResponse.json({}); }));
  for (const call of [
    () => createPlan({ period: "monthly", interval: 1, amount: 100, currency: "INR", name: "Test", notes: {} }),
    () => createSubscription({ planId: "plan", totalCount: 1200, startAt: 4100719200, notes: {} }),
    () => fetchSubscription("sub"), () => cancelSubscription("sub"), () => changeSubscriptionPlan("sub", "plan"), () => fetchPaymentWithCard("pay"), () => subscriptionInvoices("sub"),
  ]) await expect(call()).rejects.toThrow(`${key} is not set`);
  expect(calls).toBe(0);
});
test.each(["MONTHLY", "QUARTERLY", "SEMIANNUAL", "ANNUAL"])("rules 37/39: Meteroid %s mapping includes currency and next renewal day", async (period) => {
  server.use(http.get("https://meteroid.test/api/v1/subscriptions/:id", ({ request }) => {
    expect(request.headers.get("authorization")).toBe("Bearer test-meteroid-key");
    return HttpResponse.json({ id: "sub-contract", status: "ACTIVE", plan_name: "₹ plan", customer_id: "customer-contract", currency: "INR", period, current_period_end: "2099-12-11" });
  }));
  expect(await getSubscription("sub-contract")).toEqual({ id: "sub-contract", status: "ACTIVE", planName: "₹ plan", customerId: "customer-contract", currency: "INR", period, renewsOn: "2099-12-11" });
});
test("rule 39: missing Meteroid currency, period and renewal date stay null", async () => {
  server.use(http.get("https://meteroid.test/api/v1/subscriptions/:id", () => HttpResponse.json({ id: "sub-contract", status: "ENDED", plan_name: "Old", customer_id: "customer-contract" })));
  expect(await getSubscription("sub-contract")).toMatchObject({ currency: null, period: null, renewsOn: null });
});
test.each([404, 429, 503])("rule 39: Meteroid HTTP %s preserves status for the turn-on refusal", async (status) => {
  server.use(http.get("https://meteroid.test/api/v1/subscriptions/:id", () => HttpResponse.json({ message: "unavailable" }, { status })));
  await expect(getSubscription("sub-contract")).rejects.toMatchObject({ name: "MeteroidError", status });
});
