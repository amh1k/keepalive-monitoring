import { expect, test, type Page } from "@playwright/test";
import { BASE_URL, CLEANUP, LOCAL, TARGET } from "./env.ts";

/** The landing page's "Try it" button; the hero and the closing call to action both have one. */
const TRY = "Check from 3 cities";
/** Starts a guest without an address: the check button asks for one. */
const DEMO = /^Or try the demo/;

/** No horizontal scrolling on the page currently shown. */
async function expectNoHorizontalScroll(page: Page) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth, `horizontal scroll on ${page.url()}`).toBeLessThanOrEqual(innerWidth);
}

test("landing works without the API", async ({ page }) => {
  await page.route("**/api/v2/regions", (r) => r.abort());
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText("The live demo is temporarily unavailable.")).toBeVisible();
  for (const b of await page.getByRole("button", { name: TRY }).all()) await expect(b).toBeDisabled();
  await expectNoHorizontalScroll(page);
});

test("try it: results from 3 regions in under 10 s", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole("button", { name: DEMO }).first().click();

  // The demo opens on the guest dashboard (D66); add a monitor from there.
  await page.waitForURL(/\/app$/);
  await expectNoHorizontalScroll(page);
  await page.getByRole("link", { name: "Add monitor" }).click();
  await page.waitForURL("**/app/monitors/new");
  await expectNoHorizontalScroll(page);
  await page.getByLabel("URL").fill(TARGET);
  const submit = page.locator('form button[type="submit"]');
  const t0 = Date.now();
  await submit.click();

  for (const code of ["fra", "iad", "sin"]) {
    const left = Math.max(1, t0 + 10_000 - Date.now());
    await expect(page.getByTestId(`region-chip-${code}`)).toHaveAttribute("data-state", /up|down/, { timeout: left });
  }
  await expect(page.locator('[data-testid^="waterfall-"]')).toHaveCount(3);
  await expectNoHorizontalScroll(page);

  await cleanUp(page);
});

test("the marker follows the click", async ({ page }, info) => {
  // One address may start 3 demos a day, and "try it" uses one in each project.
  test.skip(!LOCAL || info.project.name !== "phone", "runs once, on the narrow screen");
  test.setTimeout(270_000);
  await page.goto("/");
  await page.getByRole("button", { name: DEMO }).first().click();
  await page.waitForURL(/\/app$/);
  const demo = page.getByRole("region", { name: "Break the demo site" });
  await expect(demo).toBeVisible();
  const button = demo.getByRole("button", { name: "Deploy a slow version" });
  try {
    test.skip((await button.count()) === 0, "this build has no deploys");
    const t0 = Date.now();
    const left = () => Math.max(1, t0 + 15_000 - Date.now());
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expectNoHorizontalScroll(page);

    await demo.getByRole("link", { name: "Open the charts" }).click();
    await page.waitForURL("**/app/monitors/*");
    const marker = page.getByTestId("deploy-marker");
    await expect(marker).toHaveText("1.1.0", { timeout: left() });
    await expect(page.getByRole("list", { name: "Deploy in this view" })).toContainText("demo-shop 1.1.0");
    await expectNoHorizontalScroll(page);

    // Up to 190 s: the first check's minute ends (60), it is a minute old (60), the job that runs once a minute
    // sums it up (60), and the page asks again (10).
    await page.getByRole("button", { name: "24 h latency" }).click();
    await expect(page.getByTestId("latency-chart").getByTestId("deploy-marker")).toHaveText("1.1.0", { timeout: 210_000 });
    await expectNoHorizontalScroll(page);
  } finally {
    await cleanUp(page);
  }
});

/** Deletes the test's guest: only against the local stack. */
async function cleanUp(page: Page) {
  if (!CLEANUP) return;
  const { API_URL, deleteUser } = await import("../e2e/stack.ts");
  const res = await page.request.get(`${API_URL}/api/v2/auth/me`, { headers: { Origin: BASE_URL } });
  expect(res.ok()).toBe(true);
  const { user } = (await res.json()) as { user: { id: string } };
  await deleteUser(user.id);
}

// Once per worker: the tests share its database connections.
test.afterAll(async () => {
  if (CLEANUP) await (await import("../e2e/stack.ts")).closeDb();
});
