import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, expect as browserExpect, type Page, type Route } from "@playwright/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PathParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import superjson from "superjson";
import TwinCalibrateRoute from "@/app/dash/twin/[id]/calibrate/page";
import { CardsReview } from "@/components/calibration/cards-review";
import { dashRoute } from "@/lib/routes";
import type { TwinOutputs } from "@/lib/twin/trpc";

const slug = "follow-up-coach";
const backHref = dashRoute(`/twin/${slug}/calibration`);
const startButton = /<button\b[^>]*>Start<\/button>/;
type Review = TwinOutputs["calibrations"]["cards"]["get"];
const review: Review = {
  slug, twinName: "Follow-up Coach", photoUrl: null,
  startedAt: "2026-12-02T09:00:00.000Z", complete: true, test: true,
  answers: [{
    id: "off", skill: "Follow-up", rating: "off", reasons: ["advice", "style"],
    question: "When should I follow up?",
    reply: "Call them every morning.",
    correction: "Ask which day works for them.",
  }, {
    id: "like", skill: "Scheduling", rating: "like", reasons: [],
    question: "How do I confirm a meeting?",
    reply: "Send a short note with the agreed time.",
    correction: null,
  }],
};

type Score = TwinOutputs["calibrations"]["list"]["score"];
const noScore: Score = { runsDone: 0, target: 6, reliable: false, answers: 0, liked: 0, accuracy: null };

function renderIntro({ paused = null, blocked = null, resume = null, score = noScore }: {
  paused?: string | null; blocked?: string | null; resume?: { marked: number; total: number } | null; score?: Score;
} = {}) {
  const client = new QueryClient();
  const list: TwinOutputs["calibrations"]["list"] = {
    name: review.twinName, face: { avatarUrl: null, person: null },
    cards: [], calibrations: [], paused, blocked, resume,
    score,
  };
  client.setQueryData(["twin.calibrations.list", slug], { value: list });
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request in cards intro"));
  try {
    const html = renderToStaticMarkup(
      <PathParamsContext.Provider value={{ id: slug }}>
        <QueryClientProvider client={client}>
          <TwinCalibrateRoute />
        </QueryClientProvider>
      </PathParamsContext.Provider>,
    );
    expect(fetch).not.toHaveBeenCalled();
    return html;
  } finally {
    fetch.mockRestore();
    client.clear();
  }
}

test("the cards intro offers Start for ten questions without starting a visit on render", () => {
  const html = renderIntro();
  expect(html).toContain("10 questions");
  expect(html).toContain("stop and come back");
  expect(html).toContain("Starting ends any call you have open.");
  expect(html).toMatch(startButton);
  expect(html).toContain(`href="${backHref}"`);
  expect(html).not.toContain('aria-label="Answers marked"');
});

test("the cards intro shows packs toward six, then the score once six are done", () => {
  const early = renderIntro({ score: { ...noScore, runsDone: 2, answers: 20, liked: 15 } });
  expect(early).toContain("2 of 6 packs done · your score shows after 6");
  expect(early).toContain('aria-valuenow="2"');
  const reliable = renderIntro({ score: { runsDone: 7, target: 6, reliable: true, answers: 70, liked: 57, accuracy: 81 } });
  expect(reliable).toContain("81%");
  expect(reliable).toContain("of answers felt like you · 7 packs");
  expect(reliable).not.toContain("packs done");
});

test("the cards intro offers Continue with how far they got when a pack is unfinished", () => {
  const html = renderIntro({ resume: { marked: 4, total: 10 } });
  expect(html).toContain("Pick up where you left off");
  expect(html).toContain("You marked 4 of 10 answers in this pack.");
  expect(html).toMatch(/<button\b[^>]*>Continue<\/button>/);
  expect(html).not.toMatch(startButton);
});

test("the cards intro shows the pause refusal instead of Start for a paused org", () => {
  const paused = "Your organization's plan is paused because an invoice is overdue. Pay it on the Billing page to continue.";
  const html = renderIntro({ paused, blocked: paused });
  expect({
    offersStart: startButton.test(html),
    showsRefusal: html.includes(paused.replace("'", "&#x27;")),
  }).toEqual({ offersStart: false, showsRefusal: true });
});

test("the cards intro still offers Start when the org has no voice credits", () => {
  const html = renderIntro({ blocked: "Your organization has no credits left. Contact TrainerTwin to add more." });
  expect(html).toMatch(startButton);
});

test("CardsReview shows the team test, marked questions, readable reasons and the better answer", () => {
  const html = renderToStaticMarkup(<CardsReview backHref={backHref} run={review} />);
  expect(html).toContain("1 of 2 answers sounded like you");
  expect(html).toContain("team test");
  expect(html).toContain("When should I follow up?");
  expect(html).toContain("Call them every morning.");
  expect(html).toContain("Feels off");
  expect(html).toContain("What was off: The advice, How it&#x27;s said");
  expect(html).toContain("The better answer");
  expect(html).toContain("Ask which day works for them.");
  expect(html).toContain("How do I confirm a meeting?");
  expect(html).toContain("Send a short note with the agreed time.");
  expect(html.match(/What was off:/g)).toHaveLength(1);
  expect(html.match(/The better answer/g)).toHaveLength(1);
});

test("CardsReview shows an empty in-progress coach run without marks or a team label", () => {
  const html = renderToStaticMarkup(<CardsReview backHref={backHref} run={{ ...review, complete: false, test: false, answers: [] }} />);
  expect(html).toContain("No answers marked yet");
  expect(html).toContain("in progress");
  expect(html).not.toContain("team test");
  expect(html).not.toContain("What was off");
  expect(html).not.toContain("The better answer");
  expect(html).not.toContain("<li");
});

const started: TwinOutputs["calibrations"]["cards"]["start"] = {
  sessionId: "cards-visit",
  run: {
    id: "cards-run", complete: false, test: false,
    cards: Array.from({ length: 10 }, (_, index) => ({
      id: `card-${index + 1}`, question: `How should I follow up with buyer ${index + 1}?`,
      skill: "Follow-up", reply: null, verdict: null,
    })),
  },
};
const browserEntry = `
  import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
  import { CalibrationCards } from "@/components/calibration/calibration-cards";
  import { useState } from "react";
  import { createRoot } from "react-dom/client";

  function Harness() {
    const [left, setLeft] = useState(false);
    return left ? <p>Left cards</p> : <>
      <button onClick={() => setLeft(true)}>Leave cards</button>
      <CalibrationCards slug=${JSON.stringify(slug)} twinName="Follow-up Coach" photoUrl={null} blocked={null} />
    </>;
  }

  const root = createRoot(document.getElementById("root"));
  root.render(<QueryClientProvider client={new QueryClient()}><Harness /></QueryClientProvider>);
`;
const origin = "http://cards.test";
const mutationPath = (name: "start" | "mark") => `/api/twin/calibrations.cards.${name}`;
const mutation = (name: "start" | "mark") => (url: URL) => url.pathname === mutationPath(name);
const askPath = (url: URL) => url.pathname === "/api/calibration/cards/ask";
const fulfillAsk = (route: Route, events: unknown[]) => route.fulfill({
  contentType: "application/x-ndjson", body: events.map((event) => `${JSON.stringify(event)}\n`).join(""),
});
const fulfillMutation = (route: Route, value: unknown) => route.fulfill({
  json: [{ result: { data: superjson.serialize(value) } }],
});
let browserBundle: Promise<string> | undefined;

async function withCardsBrowser(run: (page: Page) => Promise<void>) {
  const content = await (browserBundle ??= Bun.build({
    entrypoints: ["calibration-browser.tsx"],
    files: { "calibration-browser.tsx": browserEntry },
    target: "browser",
    format: "iife",
    define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
  }).then(({ outputs }) => outputs[0].text()));
  const browser = await chromium.launch({ args: ["--single-process"], timeout: 5000 });
  try {
    const page = await browser.newPage({ offline: true, serviceWorkers: "block" });
    page.setDefaultTimeout(3000);
    await page.route("**/*", (route) => route.request().url() === `${origin}/`
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
      : route.abort());
    await page.goto(origin);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.addScriptTag({ content });
    expect(pageErrors).toEqual([]);
    await run(page);
    expect(pageErrors).toEqual([]);
  } finally {
    await browser.close();
  }
}

const browserTest = test.skipIf(!existsSync(chromium.executablePath()));

browserTest("leaving while Start is pending finalizes the visit when it arrives", async () => {
  await withCardsBrowser(async (page) => {
    const release = Promise.withResolvers<void>();
    await page.route(mutation("start"), async (route) => {
      await release.promise;
      await fulfillMutation(route, started);
    });
    const finalizePath = "**/api/sessions/finalize";
    await page.route(finalizePath, (route) => route.fulfill({ json: { ok: true } }));
    try {
      await Promise.all([
        page.waitForRequest((request) => mutation("start")(new URL(request.url()))),
        page.getByRole("button", { name: "Start" }).click(),
      ]);
      await page.getByRole("button", { name: "Leave cards" }).click();
      await page.getByText("Left cards", { exact: true }).waitFor();
      const finalized = page.waitForRequest(finalizePath);
      release.resolve();
      const request = await finalized;
      expect(request.method()).toBe("POST");
      expect(request.postDataJSON()).toEqual({ sessionId: started.sessionId, status: "completed" });
    } finally {
      release.resolve();
    }
  });
}, 10_000);

browserTest("moves focus to the question, the first off reason, and the next question", async () => {
  await withCardsBrowser(async (page) => {
    await page.route(mutation("start"), (route) => fulfillMutation(route, started));
    await page.route(askPath, (route) => fulfillAsk(route, [{ text: "Ask when " }, { text: "they have time." }, { reply: "Ask when they have time." }]));
    await page.route(mutation("mark"), (route) => fulfillMutation(route, { complete: false }));

    await page.getByRole("button", { name: "Start" }).click();
    await browserExpect(page.getByRole("region", { name: "Question 1 of 10" })).toBeFocused({ timeout: 3000 });
    await page.getByRole("button", { name: "Feels off" }).click();
    const firstReason = page.getByRole("group", { name: "What was off?" }).getByRole("button").first();
    await browserExpect(firstReason).toBeFocused({ timeout: 3000 });
    await firstReason.click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await browserExpect(page.getByRole("region", { name: "Question 2 of 10" })).toBeFocused({ timeout: 3000 });
  });
}, 10_000);

browserTest("shows the twin's reply while it is written, then the saved reply and the marks", async () => {
  await withCardsBrowser(async (page) => {
    await page.route(mutation("start"), (route) => fulfillMutation(route, started));
    // A fulfilled route arrives all at once, so the ask is answered in the page from a stream the test writes to.
    await page.evaluate(() => {
      const send = window.fetch.bind(window);
      const encoder = new TextEncoder();
      const state = window as unknown as { askStream?: ReadableStreamDefaultController<Uint8Array>; write: (event: unknown, end?: boolean) => void };
      state.write = (event, end) => {
        state.askStream?.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        if (end) state.askStream?.close();
      };
      window.fetch = (input, init) => String(input).endsWith("/api/calibration/cards/ask")
        ? Promise.resolve(new Response(new ReadableStream<Uint8Array>({ start: (controller) => void (state.askStream = controller) })))
        : send(input, init);
    });
    const write = (event: unknown, end = false) => page.evaluate(([event, end]) => (window as unknown as { write: (event: unknown, end: boolean) => void }).write(event, end), [event, end] as const);

    await page.getByRole("button", { name: "Start" }).click();
    await page.waitForFunction(() => Boolean((window as unknown as { askStream?: unknown }).askStream));
    await write({ text: " Ask when " });
    await page.getByText("Ask when", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "Feels like me" }).count()).toBe(0);
    await write({ text: "they have time." });
    await page.getByText("Ask when they have time.", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "Feels like me" }).count()).toBe(0);
    await write({ reply: "Ask when they have time." }, true);
    await browserExpect(page.getByRole("button", { name: "Feels like me" })).toBeVisible();
  });
}, 10_000);
