// The pages for connected apps, with the API's answers made up: a member's session and an app's request need no stack here.
import { expect, test, type Page } from "@playwright/test";
import { LOCAL } from "./env.ts";

test.skip(!LOCAL, "production may have these switches off");

const SHOP = "11111111-1111-4111-8111-111111111111";
const at = (min: number) => new Date(Date.UTC(2026, 11, 26, 9, min)).toISOString();
const sites = ["Shop", "Orders db", "Blog", "Docs", "Status of the payment provider in Frankfurt, second address"].map((name, i) => ({
  id: SHOP.slice(0, -1) + i, name, type: i === 1 ? "TCP" : "HTTP",
  target: i === 1 ? "db.example.com:5432" : `https://site-${i}.example.com/health/of/a/long/path/${"x".repeat(i * 12)}`,
}));
const change = (id: string, over: object) => ({
  id, at: at(Number(id)), kind: "UPDATED", monitor: { id: SHOP, name: "Shop", deleted: false }, app: { name: "Claude Code", host: "claude.ai" },
  incidentId: null, changes: {}, risky: false, undoneAt: null, undo: "possible", ...over,
});
const answers: Record<string, object> = {
  "/auth/me": { user: { id: "u1", email: "ada@example.com", isGuest: false, guestExpiresAt: null, emailConfirmed: true } },
  "/auth/identities": { hasPassword: true, identities: [] },
  "/auth/providers": { providers: [] },
  "/incidents": { incidents: [] },
  "/tokens": { tokens: [] },
  "/regions": { regions: [] },
  "/monitors": { monitors: sites.map((m) => ({ ...m, pausedAt: null, state: null })) },
  "/monitors/history": { history: {} },
  "/connections": {
    connections: [
      { id: "c1", name: "Claude Code", host: "claude.ai", returnHost: "localhost", access: "write", monitors: sites, createdAt: at(0), lastUsedAt: at(5) },
      { id: "c2", name: "Gemini CLI", host: null, returnHost: "localhost", access: "read", monitors: null, createdAt: at(0), lastUsedAt: null },
    ],
  },
  "/app-changes/seen": { unseenRisky: 0 },
  "/app-changes": {
    more: true, unseenRisky: 2,
    changes: [
      change("40", { risky: true, changes: { intervalS: { from: 60, to: 300 }, regions: { from: ["fra", "iad", "sin"], to: ["fra"] }, target: { from: sites[3]!.target, to: sites[4]!.target } } }),
      change("30", { risky: true, kind: "PAUSED", undo: "done", undoneAt: at(31) }),
      change("20", { kind: "CREATED", changes: { target: { from: null, to: "https://a.example/" }, intervalS: { from: null, to: 60 } } }),
      change("10", { risky: true, undo: "changed", changes: { name: { from: "Shop", to: "Shop-".repeat(12) } }, app: { name: "Gemini CLI", host: null } }),
    ],
  },
};
const question = (host: string | null) => ({
  question: {
    id: "r1", app: { name: "Claude Code", host }, returnTo: { host: "localhost:41233", thisComputer: true }, scopes: ["read"],
    choice: { asksToWrite: true, emailConfirmed: true, monitors: sites },
  },
});

/** Answers every call, and collects what was sent and what the page's policy refused. */
async function open(page: Page, host: string | null = "claude.ai") {
  const sent: unknown[] = [];
  const refused: string[] = [];
  page.on("console", (m) => {
    if (/content security policy/i.test(m.text())) refused.push(m.text());
  });
  await page.route("**/api/v2/**", async (route) => {
    const req = route.request();
    const headers = {
      "Access-Control-Allow-Origin": new URL(page.url()).origin, "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "content-type,accept", "Access-Control-Allow-Methods": "GET,POST",
    };
    const path = new URL(req.url()).pathname.replace("/api/v2", "");
    const json =
      path === "/connect" ? question(host) : path === "/connect/r1" ? { url: "about:blank" } : answers[path];
    if (req.method() === "POST" && path !== "/connect" && path !== "/auth/refresh") sent.push([path, req.postDataJSON()]);
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    return json ? route.fulfill({ json, headers }) : route.fulfill({ status: 404, headers, json: { error: { code: "NOT_FOUND", message: "Not found" } } });
  });
  return { sent, refused };
}

const fits = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

/** With KA_SHOTS set to a folder, the pages are also saved there to look at. */
const shot = async (page: Page, name: string) => {
  const dir = process.env.KA_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}-${test.info().project.name}.png`, fullPage: true });
};

test("the Allow page: reading first, writing and monitors by choice", async ({ page }) => {
  const { sent, refused } = await open(page);
  await page.goto("/app/connect?client_id=x");
  await expect(page.getByRole("radio", { name: "Read only" })).toBeChecked();
  await fits(page);
  await shot(page, "allow");
  // The row can be pressed anywhere, also on its text. The label lies over it, so without force Playwright waits.
  await page.getByText("It can also create monitors").click({ force: true });
  await page.getByText("Only the ones I choose").click();
  await page.getByRole("checkbox", { name: /Orders db/ }).check({ force: true });
  await fits(page);
  await shot(page, "allow-write");
  await page.getByRole("button", { name: "Allow reading and changes" }).click();
  await expect(page.getByRole("heading", { name: "Allowed", exact: true })).toBeVisible();
  expect(sent).toEqual([["/connect/r1", { allow: true, access: "write", monitors: [sites[1]!.id] }]]);
  expect(refused).toEqual([]);
});

test("the Allow page for an app that didn't prove who it is", async ({ page }) => {
  await open(page, null);
  await page.goto("/app/connect?client_id=x");
  await expect(page.getByText("The app didn't prove who it is.")).toBeVisible();
  await fits(page);
  await shot(page, "allow-unproven");
});

test("the dashboard's notice leads to the changes, which then count as seen", async ({ page }) => {
  const { sent, refused } = await open(page);
  await page.goto("/app");
  await expect(page.getByText("Apps changed 2 settings that can hide an outage.")).toBeVisible();
  await fits(page);
  await shot(page, "dashboard");
  await page.getByRole("link", { name: "See the changes" }).click();
  await expect(page.getByRole("heading", { name: "Changes by apps" })).toBeInViewport();
  await expect.poll(() => sent).toEqual([["/app-changes/seen", { newest: "40" }]]);
  await fits(page);
  await page.getByRole("button", { name: "VS Code" }).click();
  await expect(page.getByRole("list", { name: "Steps for VS Code" })).toBeVisible();
  await fits(page);
  await shot(page, "settings");
  expect(refused).toEqual([]);
});
