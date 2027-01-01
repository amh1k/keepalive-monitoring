import { expect, test } from "@playwright/test";
import { LOCAL } from "./env.ts";

test.skip(!LOCAL, "the page is off in production until VITE_FOLLOW_ROUND is set there");

const TAKES: [string, string][] = [
  ["dns", "wrong-name"], ["tcp", "closed-port"], ["tcp", "silent-port"], ["tls", "expired-cert"],
  ["request", "slow-answer"], ["request", "status-500"], ["body", "cut-body"], ["body", "closed-body"],
];

test("How a check works: every step and every tab within the policy, without sideways scroll or errors", async ({ page }) => {
  test.setTimeout(180_000);
  const wrong: string[] = [];
  page.on("pageerror", (e) => void wrong.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource|ERR_|CORS/.test(m.text())) wrong.push(m.text());
  });
  await page.exposeFunction("cspRefused", (what: string) => void wrong.push(what));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { cspRefused(what: string): void }).cspRefused(`${e.effectiveDirective} ${e.sourceFile}:${e.lineNumber}`);
    });
  });
  const fits = async (what: string) =>
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), what).toBe(0);

  const current = page.getByRole("group", { name: "Steps" }).locator("[aria-current=step]");
  await page.goto("/how-a-check-works");
  await expect(page.getByRole("heading", { level: 1, name: "How a check works" })).toBeVisible();
  for (let i = 1; i <= 12; i++) {
    await expect(current).toHaveText(new RegExp(`^${i}\\D`));
    await fits(`step ${i}`);
    const tabs = page.getByRole("group", { name: "What to look at" }).getByRole("button");
    for (let k = 1; k < (await tabs.count()); k++) {
      await tabs.nth(k).click();
      await fits(`step ${i}, tab ${k + 1}`);
    }
    if (i < 12) await page.getByRole("button", { name: "Next step" }).click();
  }
  for (const [step, id] of TAKES) {
    await page.goto(`/how-a-check-works?step=${step}&break=${id}`);
    await expect(page.getByRole("group", { name: "Worked example" })).toBeVisible();
    await fits(id);
  }
  await page.goto("/how-a-check-works?step=dns");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(current).toHaveText(/^5\D/, { timeout: 40_000 });
  expect(wrong).toEqual([]);
});
