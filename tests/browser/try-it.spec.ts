import { expect, test, type Page } from "@playwright/test";
import { BASE_URL, CLEANUP, TARGET } from "./env.ts";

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

  if (CLEANUP) {
    const { API_URL, deleteUser, closeDb } = await import("../e2e/stack.ts");
    const res = await page.request.get(`${API_URL}/api/v2/auth/me`, { headers: { Origin: BASE_URL } });
    expect(res.ok()).toBe(true);
    const { user } = (await res.json()) as { user: { id: string } };
    try {
      await deleteUser(user.id);
    } finally {
      await closeDb();
    }
  }
});
