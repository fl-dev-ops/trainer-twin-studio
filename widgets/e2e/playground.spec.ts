import { expect, test } from "../../web/node_modules/@playwright/test";

const embedFrame = 'iframe[title="Talk to AI twin"]';

test("design preview renders widget states and refreshes the selected state without a live call", async ({ page }) => {
  let revision = "first";
  await page.route("**/preview/version", (route) => route.fulfill({ json: revision }));
  const publicRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/public/")) publicRequests.push(request.url());
  });
  await page.goto("/playground");
  const iframe = page.locator("#state-preview");
  const widget = iframe.contentFrame();
  await expect(page.locator("#state-buttons button")).toHaveCount(5);
  await page.getByRole("button", { name: "Free limit reached" }).click();
  await expect(widget.getByRole("heading", { name: "Free call limit reached" })).toBeVisible();
  await expect(widget.getByText(/enough free call minutes/)).toBeVisible();
  await expect(widget.getByRole("textbox", { name: "Your email" })).toBeVisible();
  await expect(widget.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await page.getByRole("button", { name: "Name", exact: true }).click();
  await expect(widget.getByRole("textbox", { name: "Your name" })).toBeVisible();
  await expect(widget.locator(".tt-portrait-stage")).toBeHidden();
  await page.getByRole("button", { name: "Call", exact: true }).click();
  await expect(widget.locator(".tt-card")).toHaveAttribute("data-agent-state", "speaking");
  await expect(widget.getByText("Powered by TrainerTwin", { exact: true })).toHaveCount(0);
  const mute = widget.getByRole("button", { name: "Mute microphone", exact: true });
  await expect(mute.locator("svg:first-child")).toBeVisible();
  await mute.click();
  const unmute = widget.getByRole("button", { name: "Unmute microphone" });
  await expect(unmute.locator("svg:last-child")).toBeVisible();
  await unmute.hover();
  await expect(unmute).toHaveCSS("background-color", "rgb(228, 228, 231)");
  await page.getByRole("button", { name: "Call", exact: true }).hover();
  await expect(unmute).toHaveCSS("background-color", "rgb(250, 250, 250)");
  const captions = widget.getByRole("log");
  await expect(captions).toHaveCSS("height", "62px");
  await expect(captions).toContainText("giving feedback");
  await expect(captions).toContainText("what made it difficult to say?");
  expect(await captions.locator(".tt-caption").last().evaluate((caption) =>
    caption.clientHeight > 2 * Number.parseFloat(getComputedStyle(caption).lineHeight))).toBe(true);
  await expect(widget.getByRole("button", { name: "Expand captions" })).toHaveCount(0);
  await expect(widget.getByText("What would you like to practice today?")).toHaveCount(0);
  revision = "second";
  await expect(iframe).toHaveAttribute("src", /state=call&revision=second/);
  await expect(widget.getByRole("button", { name: "End call" })).toBeVisible();
  expect(publicRequests).toEqual([]);
});

test("launcher preview runs the real loader and opens a simulated widget", async ({ page }) => {
  await page.goto("/playground");
  await page.getByRole("button", { name: "Button", exact: true }).click();
  await page.locator("#state-preview").scrollIntoViewIfNeeded();
  const preview = page.frameLocator("#state-preview");
  const hosted = preview.frameLocator(embedFrame);
  const launcher = hosted.getByRole("button", { name: "Talk to my AI twin" });
  await expect(hosted.getByRole("heading", { name: /Vasanth’s AI twin/ })).toBeVisible();
  await expect(hosted.locator(".tt-intro-portrait img")).toBeVisible();
  await expect(preview.locator('.floating[data-shown="true"]')).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(preview.locator(".panel")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await launcher.click();
  const name = hosted.getByRole("textbox", { name: "Your name" });
  await expect(name).toBeFocused();
  await expect(hosted.getByRole("button", { name: "Close widget" })).toHaveCount(0);
  await expect(hosted.locator(".tt-portrait-stage")).toBeHidden();
  await expect(hosted.getByRole("heading", { name: "What should I call you?" })).toBeVisible();
  await expect(launcher).toBeHidden();
  await expect(hosted.locator(".tt-intro-portrait img")).toBeVisible();
  await expect(hosted.getByRole("button", { name: "Start call", exact: true })).toBeVisible();
  await name.fill("Jordan");
  await expect(name).toHaveValue("Jordan");
  await name.press("Enter");
  await expect(hosted.locator(".tt-portrait-stage")).toBeVisible();
  await hosted.getByRole("button", { name: "End call" }).click();
  await expect(launcher).toBeFocused();
  await launcher.click();
  await expect(hosted.getByRole("textbox", { name: "Your name" })).toBeHidden();
  await expect(hosted.getByRole("button", { name: "Mute microphone" })).toBeEnabled();
  await hosted.getByRole("button", { name: "End call" }).click();
  const changeName = hosted.getByRole("button", { name: "Change your name" });
  const callBounds = await launcher.boundingBox();
  const changeBounds = await changeName.boundingBox();
  expect(callBounds && changeBounds && changeBounds.x >= callBounds.x + callBounds.width).toBe(true);
  await changeName.click();
  await expect(hosted.getByRole("textbox", { name: "Your name" })).toHaveValue("Jordan");
});

test("focus the widget moves after a click shows no ring; Tab shows it again", async ({ page }) => {
  await page.goto("/playground");
  await page.getByRole("button", { name: "Button", exact: true }).click();
  await page.locator("#state-preview").scrollIntoViewIfNeeded();
  const hosted = page.frameLocator("#state-preview").frameLocator(embedFrame);
  const launcher = hosted.getByRole("button", { name: "Talk to my AI twin" });
  await launcher.click();
  const name = hosted.getByRole("textbox", { name: "Your name" });
  await name.fill("Jordan");
  await hosted.getByRole("button", { name: "Start call", exact: true }).click();
  await hosted.getByRole("button", { name: "End call" }).click();
  await expect(launcher).toBeFocused(); // moved there by the widget, after a click
  await expect(launcher).toHaveCSS("outline-style", "none");
  await launcher.press("Tab"); // the learner moves on with the keyboard: the next button shows its ring
  const changeName = hosted.getByRole("button", { name: "Change your name" });
  await expect(changeName).toBeFocused();
  await expect(changeName).toHaveCSS("outline-style", "solid");
});

test("paste a floating snippet, remove and reload without executing pasted HTML", async ({ page }) => {
  await page.goto("/playground");
  await expect(page.locator("#origin")).toHaveText("http://127.0.0.1:43181");
  await page.getByLabel("Embed snippet or hosted-widget URL").fill(
    '<script src="http://127.0.0.1:43182/widgets/v1.js" data-twin-id="demo" data-mode="floating" onload="window.injected=true"></script><img src=x onerror="window.injected=true">',
  );
  await page.getByRole("button", { name: "Load widget", exact: true }).click();
  const frame = page.frameLocator(embedFrame);
  await expect(frame.locator("#state")).toHaveText("Ready");
  await expect(page.locator(embedFrame)).toBeVisible();
  expect(await page.evaluate(() => "injected" in window)).toBe(false);
  await page.getByRole("button", { name: "Remove widget" }).click();
  await expect(page.locator(embedFrame)).toHaveCount(0);
  await page.getByRole("button", { name: "Load widget", exact: true }).click();
  await expect(page.locator(embedFrame)).toBeVisible();
  await expect(frame.locator("#state")).toHaveText("Ready");
});

test("hosted URL supports an explicit local server override", async ({ page }) => {
  await page.goto("/playground");
  await page.getByLabel("Embed snippet or hosted-widget URL").fill("https://example.com/embed/demo");
  await page.getByLabel("Widget server override (optional)").fill("http://127.0.0.1:43182");
  await page.getByRole("button", { name: "Load widget", exact: true }).click();
  await expect(page.frameLocator(embedFrame).locator("#state")).toHaveText("Ready");
  await expect(page.locator(embedFrame)).toHaveAttribute("src", /127\.0\.0\.1:43182\/embed\/demo/);
});

test("invalid input cannot execute script or replace an existing widget", async ({ page }) => {
  await page.goto("/playground");
  const input = page.getByLabel("Embed snippet or hosted-widget URL");
  await input.fill("http://127.0.0.1:43182/embed/demo");
  await page.getByRole("button", { name: "Load widget", exact: true }).click();
  await expect(page.frameLocator(embedFrame).locator("#state")).toHaveText("Ready");
  for (const value of [
    '<script>window.injected=true</script>',
    "javascript:alert(1)",
    "https://user:password@example.com/embed/demo",
    '<script src="https://example.com/other.js" data-twin-id="demo"></script>',
    "https://example.com/embed/",
    "http://127.0.0.1:43182/embed/demo?mode=inline",
  ]) {
    await input.fill(value);
    await page.getByRole("button", { name: "Load widget", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.frameLocator(embedFrame).locator("#state")).toHaveText("Ready");
  }
  expect(await page.evaluate(() => "injected" in window)).toBe(false);
});

test("a failed loader can be corrected and retried", async ({ page }) => {
  await page.goto("/playground");
  await page.route("http://127.0.0.1:43182/widgets/v1.js", (route) => route.abort());
  await page.getByLabel("Embed snippet or hosted-widget URL").fill("http://127.0.0.1:43182/embed/demo");
  await page.getByRole("button", { name: "Load widget", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Could not load the widget script");
  await expect(page.getByRole("button", { name: "Load widget", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Remove widget" })).toBeDisabled();
  await page.unroute("http://127.0.0.1:43182/widgets/v1.js");
  await page.getByRole("button", { name: "Load widget", exact: true }).click();
  await expect(page.frameLocator(embedFrame).locator("#state")).toHaveText("Ready");
  await expect(page.getByRole("alert")).toBeHidden();
});
