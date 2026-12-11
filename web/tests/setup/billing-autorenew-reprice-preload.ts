import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

type Fixture = { period?: string; planStatus?: number; changeStatus?: number; changeError?: string };
const fixture: Fixture = JSON.parse(process.env.BILLING_REPRICE_FIXTURE ?? "{}");
const server = setupServer(
  http.get("https://meteroid.test/api/v1/subscriptions/:id", ({ params }) => {
    console.error(JSON.stringify({ service: "meteroid", method: "GET", id: params.id }));
    return HttpResponse.json({ id: params.id, status: "ACTIVE", plan_name: "Repriced org", currency: "INR", period: fixture.period ?? "MONTHLY", current_period_end: "2099-12-11" });
  }),
  http.post("https://api.razorpay.com/v1/plans", async ({ request }) => {
    const body = await request.json();
    console.error(JSON.stringify({ service: "razorpay", method: "POST", path: "/plans", body }));
    if (fixture.planStatus) return HttpResponse.json({ error: { description: "plan refused" } }, { status: fixture.planStatus });
    return HttpResponse.json({ id: "plan_repriced", ...body as object });
  }),
  http.patch("https://api.razorpay.com/v1/subscriptions/:id", async ({ params, request }) => {
    console.error(JSON.stringify({ service: "razorpay", method: "PATCH", path: `/subscriptions/${params.id}`, body: await request.json() }));
    if (fixture.changeStatus) return HttpResponse.json({ error: { description: fixture.changeError ?? "change refused" } }, { status: fixture.changeStatus });
    return HttpResponse.json({ id: params.id, status: "active", plan_id: "plan_repriced" });
  }),
);
server.listen({ onUnhandledRequest: "error" });
