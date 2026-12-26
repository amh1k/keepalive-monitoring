import { expect, test, type Page } from "@playwright/test";
import { BASE_URL, CLEANUP, LOCAL } from "./env.ts";

/** Collects what the page's Content-Security-Policy refuses, from the first script on. */
async function watch(page: Page): Promise<string[]> {
  const refused: string[] = [];
  await page.exposeFunction("cspRefused", (what: string) => void refused.push(what));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      const { cspRefused } = window as unknown as { cspRefused(what: string): void };
      cspRefused(`${location.pathname}: ${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber} ${e.sample}`);
    });
  });
  page.on("console", (m) => {
    if (m.type() === "error" && /content security policy/i.test(m.text())) refused.push(m.text());
  });
  return refused;
}

/** Opens a page and waits until it stands, with its fonts. */
async function visit(page: Page, path: string, heading: string | RegExp) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].map((f) => f.status);
  });
  expect(fonts, `fonts on ${path}`).toContain("loaded");
  expect(fonts, `fonts on ${path}`).not.toContain("error");
}

test("the policy is sent, and stops an inline script", async ({ page }) => {
  const refused = await watch(page);
  const res = await page.goto("/");
  const headers = res!.headers();
  expect(headers["content-security-policy"]).toMatch(
    /^default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src https?:\/\/[^\s;]+; form-action 'self'; base-uri 'none'; frame-ancestors 'none'$/,
  );
  expect(headers["strict-transport-security"]).toBe(LOCAL ? undefined : "max-age=2592000");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(refused).toEqual([]);

  await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.inlineRan = true";
    document.body.append(script);
  });
  // Both ways of noticing it work: the event and the console.
  await expect.poll(() => refused.some((r) => r.startsWith("/: script-src-elem inline"))).toBe(true);
  await expect.poll(() => refused.some((r) => /content security policy/i.test(r))).toBe(true);
  expect(await page.evaluate(() => "inlineRan" in window)).toBe(false);
});

test("the public pages stay within the policy", async ({ page }) => {
  const refused = await watch(page);
  await visit(page, "/", "Uptime monitoring from three cities");
  // Down the page, so every exhibit has run.
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  for (let y = 0; y < height; y += 600) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(150);
  }
  const anything = /\S/;
  for (const path of [
    "/bot", "/login", "/register", "/forgot-password", "/reset-password/not-a-token", "/confirm-account/not-a-token",
    "/verify-email/not-a-token", "/ack/not-a-token", "/no/such/page",
  ]) await visit(page, path, anything);
  expect(refused).toEqual([]);
});

test("a guest's pages stay within the policy", async ({ page }) => {
  test.skip(!LOCAL, "one address may start 3 demos a day, and the other tests use them");
  test.setTimeout(420_000);
  const refused = await watch(page);
  await page.goto("/");
  await page.getByRole("button", { name: /^Or try the demo/ }).first().click();
  await page.waitForURL(/\/app$/);
  try {
    const demo = page.getByRole("region", { name: "Break the demo site" });
    await demo.getByRole("button", { name: "Fail everywhere" }).click();
    await expect(demo.getByRole("button", { name: "Fail everywhere" })).toHaveAttribute("aria-pressed", "true");

    const stream = page.waitForResponse((r) => r.url().includes("/api/v2/live?"));
    await visit(page, "/app", /\S/);
    const live = await stream;
    expect([live.status(), live.headers()["content-type"]]).toEqual([200, expect.stringContaining("text/event-stream")]);

    for (const [path, heading] of [
      ["/app/monitors/new", "Add a monitor"], ["/app/channels", "Alert channels"], ["/app/settings", "Settings"],
      ["/app/status-pages", "Status pages"], ["/app/status-pages/00000000-0000-4000-8000-000000000000", "Status pages"],
      ["/app/keep-monitors", /\S/], ["/app/connect?client_id=x", "Create an account first"],
    ] as const) await visit(page, path, heading);

    await visit(page, "/app/incidents", "Incidents");
    const incident = page.locator('[data-testid^="incident-row-"] a').first();
    await expect(incident).toBeVisible({ timeout: 120_000 });
    await visit(page, (await incident.getAttribute("href"))!, /\S/);

    await visit(page, "/app", /\S/);
    const monitor = page.getByRole("region", { name: "Monitors" }).locator('a[href^="/app/monitors/"]').first();
    const path = (await monitor.getAttribute("href"))!;
    await visit(page, path, /\S/);
    await page.getByRole("button", { name: "24 h latency" }).click();
    // The database sums the chart up once a minute.
    const chart = page.getByTestId("latency-chart").locator("svg.recharts-surface").first();
    await expect(chart).toBeVisible({ timeout: 180_000 });
    await chart.hover();
    await visit(page, `${path}/edit`, /\S/);
    expect(refused).toEqual([]);
  } finally {
    await cleanUp(page);
  }
});

/** Deletes the guest and gives its demo back to today's 3, for the tests after this one. */
async function cleanUp(page: Page) {
  if (!CLEANUP) return;
  // Its database connections stay open: the next file in this worker uses the same ones.
  const { API_URL, compose, deleteUser } = await import("../e2e/stack.ts");
  const res = await page.request.get(`${API_URL}/api/v2/auth/me`, { headers: { Origin: BASE_URL } });
  expect(res.ok()).toBe(true);
  const { user } = (await res.json()) as { user: { id: string } };
  await deleteUser(user.id);
  await compose(
    "exec", "-T", "redis", "redis-cli", "EVAL",
    "for _,p in ipairs(ARGV) do for _,k in ipairs(redis.call('KEYS', p)) do redis.call('DEL', k) end end",
    "0", "ka:rl:demo-ip:*", "ka:rl:guest:*",
  );
}
