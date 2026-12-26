// The MCP section of the landing page in a real browser: its layout, its motion, and copying the prompt.
import { expect, test } from "@playwright/test";
import { LOCAL } from "./env.ts";

test.skip(!LOCAL, "the section is behind a build switch");

test("plays once without moving the page, and fits every width", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await page.goto("/");
  const section = page.locator("#mcp");
  const hidden = () => section.evaluate((el) => [...el.querySelectorAll("*")].filter((e) => getComputedStyle(e).opacity !== "1").length);
  await expect.poll(hidden).toBeGreaterThan(0);
  const height = await section.evaluate((el) => el.getBoundingClientRect().height);
  await section.scrollIntoViewIfNeeded();
  // On a phone the section is taller than the screen.
  await section.getByRole("button", { name: "Copy prompt" }).scrollIntoViewIfNeeded();
  await expect.poll(hidden, { timeout: 10_000 }).toBe(0);
  expect(await section.evaluate((el) => el.getBoundingClientRect().height)).toBe(height);
  for (const width of [1440, 1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${width} px`).toBeLessThanOrEqual(0);
  }
  expect(errors).toEqual([]);
});

test("Copy prompt puts the shown prompt on the clipboard", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const section = page.locator("#mcp");
  await section.getByRole("button", { name: "Copy prompt" }).focus();
  await page.keyboard.press("Enter");
  await expect(section.getByText("Copied the setup prompt. Now paste it into your assistant.")).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toMatch(/^Connect yourself to Keepalive, my uptime monitor\./);
  expect(copied).toBe(await page.locator("#mcp-prompt").evaluate((el) => el.textContent));
});

test("without a clipboard the whole prompt is on the screen and selected", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.goto("/");
  const section = page.locator("#mcp");
  await section.getByRole("button", { name: "Copy prompt" }).click();
  // The section's entrance moves parts for half a second: look where they end.
  await expect.poll(() => section.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
  await expect(section.getByText("The whole prompt is selected: copy it by hand.").last()).toBeInViewport();
  const [selected, all] = await page.evaluate(() => [getSelection()!.toString(), document.getElementById("mcp-prompt")!.textContent!]);
  const plain = (s: string) => s.replace(/\s+/g, " ").trim();
  expect(plain(selected)).toBe(plain(all));
});
