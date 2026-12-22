import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEventSource } from "../fakeEventSource";
import { isoAt, liveJson, MID, MID2, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";
import { forDuration, situation } from "../../src/pages/Dashboard";
import type { MonitorSummary, VerdictName } from "../../src/api/types";

function stub(user: object, monitors: object[]) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors })),
  );
}

describe("dashboard", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("dashboard shows chips and applies live updates", async () => {
    stub(member, [summary(MID, "Shop"), summary(MID2, "Blog", { pausedAt: "2026-12-15T11:00:00.000Z" })]);
    renderApp("/app");
    const shop = await screen.findByTestId(`monitor-row-${MID}`);
    const blog = screen.getByTestId(`monitor-row-${MID2}`);
    expect(screen.getAllByTestId(/^monitor-row-/)).toHaveLength(2);
    expect(within(shop).getByText("shop.example.com")).toBeInTheDocument();
    expect(within(blog).getByText("Paused")).toBeInTheDocument();
    expect(within(blog).getByText("no checks are sent")).toBeInTheDocument();
    expect(within(blog).queryByText("Up")).toBeNull();
    expect(within(shop).getByTestId("region-chip-iad")).toHaveAttribute("data-state", "up");
    expect(within(shop).getByTestId("region-chip-iad")).toHaveTextContent("Virginia80 ms");

    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    expect(FakeEventSource.last.url).toContain(`monitors=${[MID, MID2].sort().join(",")}`);
    const blogBefore = blog.innerHTML;
    act(() => FakeEventSource.last.emit("live", liveJson(MID, "iad", T, "VERDICT_DEGRADED", 0, false)));
    await waitFor(() => expect(within(shop).getByTestId("verdict-badge")).toHaveTextContent("Degraded"));
    expect(within(shop).getByTestId("region-chip-iad")).toHaveAttribute("data-state", "down");
    expect(within(shop).getByTestId("region-chip-iad")).toHaveTextContent("Virginiafailed");
    expect(blog.innerHTML).toBe(blogBefore);
  });

  it("dashboard reloads the list on every ready", async () => {
    let gets = 0;
    stub(member, []);
    server.use(
      http.get(url("/api/v2/monitors"), () => {
        gets++;
        return HttpResponse.json({ monitors: [summary(MID, "Shop")] });
      }),
    );
    renderApp("/app");
    await screen.findByTestId(`monitor-row-${MID}`);
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    const before = gets;
    act(() => FakeEventSource.last.emit("ready"));
    await waitFor(() => expect(gets).toBe(before + 1));
  });

  it("a monitor without results shows pending chips", async () => {
    stub(member, [summary(MID, "Shop", { state: null })]);
    renderApp("/app");
    await screen.findByTestId(`monitor-row-${MID}`);
    expect(await screen.findByTestId("region-chip-sin")).toHaveAttribute("data-state", "pending");
    expect(screen.getByTestId("verdict-badge")).toHaveTextContent("No data");
  });

  it("add monitor is disabled at the guest limit, with the reason", async () => {
    stub(guest, [summary(MID, "A"), summary(MID2, "B"), summary("33333333-3333-4333-8333-333333333333", "C")]);
    renderApp("/app");
    const add = await screen.findByRole("button", { name: "Add monitor" });
    expect(add).toBeDisabled();
    expect(screen.getByText(/Guest accounts can have 3 monitors/)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Guest account" })).toBeInTheDocument();
  });

  it.each([
    [503, "DEMO_BUSY", "The demo has reached its limit of active guest sessions."],
    [429, "DEMO_DAILY_LIMIT", "This network has started its 3 demos for today."],
    [410, "DEMO_ENDED", "Your 24-hour demo has ended and its demo monitors were removed."],
  ])("a guest without a demo sees why (%s %s)", async (status, code, message) => {
    stub(guest, []);
    server.use(http.get(url("/api/v2/demo"), () => HttpResponse.json({ error: { code, message } }, { status })));
    renderApp("/app");
    const note = await screen.findByRole("status", { name: "Demo" });
    expect(note).toHaveTextContent(message);
  });

  it("add monitor is a link below the limit", async () => {
    stub(member, [summary(MID, "A")]);
    renderApp("/app");
    expect(await screen.findByRole("link", { name: "Add monitor" })).toHaveAttribute("href", "/app/monitors/new");
  });

  it("loading and errors claim nothing about the monitors", async () => {
    let answer: () => Response = () => apiError(500, "INTERNAL");
    stub(member, []);
    server.use(http.get(url("/api/v2/monitors"), () => answer()));
    renderApp("/app");
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent("Your monitors");
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be loaded/);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Your monitors");
    expect(document.title).toBe("Your monitors | Keepalive");
    answer = () => HttpResponse.json({ monitors: [summary(MID, "Shop")] });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Shop is up." })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("without monitors it asks what to watch", async () => {
    stub(member, []);
    renderApp("/app");
    expect(await screen.findByRole("heading", { name: "What should we watch?" })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Add monitor" })).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Add monitor" })).toHaveAttribute("href", "/app/monitors/new");
  });

  describe("a verdict changes live", () => {
    const names = () => screen.getAllByTestId(/^monitor-row-/).map((r) => within(r).getByRole("link").textContent);
    const slides = vi.fn();
    beforeEach(() => {
      slides.mockClear();
      // jsdom has no layout and no animations: a row's place is its position in the list, 70 px each.
      vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
        return [...(this.parentElement?.children ?? [])].indexOf(this) * 70;
      });
      HTMLElement.prototype.animate = function (this: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions) {
        // The rows only: the squares inside them move too (history-weave.test.tsx).
        if (this.dataset.testid) slides(this.dataset.testid, frames[0]!.transform, opts.duration);
        return {} as Animation;
      } as unknown as HTMLElement["animate"];
    });
    afterEach(() => {
      delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
      localStorage.clear();
    });

    async function blogGoesDown() {
      const now = Date.now();
      stub(member, [summary(MID, "Shop"), summary(MID2, "Blog")]);
      renderApp("/app");
      const blog = await screen.findByTestId(`monitor-row-${MID2}`);
      expect(await screen.findByRole("heading", { name: "Both are up." })).toBeInTheDocument();
      expect(names()).toEqual(["Shop", "Blog"]);
      expect(blog.querySelector(".land")).toBeNull();
      await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
      act(() => FakeEventSource.last.emit("live", liveJson(MID2, "iad", now, "VERDICT_DOWN", 0, false)));
      await waitFor(() => expect(names()).toEqual(["Blog", "Shop"]));
      return { blog, now };
    }

    it("the heading, the title, the row and the announcement say so", async () => {
      const { blog, now } = await blogGoesDown();
      expect(screen.getByRole("heading", { name: "Blog is down." })).toBeInTheDocument();
      expect(document.title).toBe("Blog is down | Keepalive");
      expect(within(blog).getByText(`was Up until ${new Date(now).toISOString().slice(11, 19)} UTC`)).toBeInTheDocument();
      expect(within(blog).getByTestId("region-chip-iad").querySelector(".land")).not.toBeNull();
      expect(screen.getByTestId(`monitor-row-${MID}`).querySelector(".land")).toBeNull();
      expect(screen.getByTestId("verdict-news")).toHaveTextContent("Blog is Down. It was Up.");
    });

    it("rows slide to their new place", async () => {
      await blogGoesDown();
      expect(slides.mock.calls).toEqual([
        [`monitor-row-${MID2}`, "translateY(70px)", 500],
        [`monitor-row-${MID}`, "translateY(-70px)", 500],
      ]);
    });

    it("rows are simply in place while motion is paused", async () => {
      localStorage.setItem("ka-paused", "1");
      await blogGoesDown();
      expect(slides).not.toHaveBeenCalled();
    });
  });

  it("the first round's answers land one city at a time", async () => {
    stub(member, [summary(MID, "Shop", { state: null })]);
    renderApp("/app");
    expect(await screen.findByRole("heading", { name: "Shop is waiting for its first answers." })).toBeInTheDocument();
    await screen.findByTestId("region-chip-sin");
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    // Before the round closes the API sends no verdict and no time for it.
    act(() => FakeEventSource.last.emit("live", { ...liveJson(MID, "fra", T, "VERDICT_UNKNOWN", 90), verdictSinceMs: "0" }));
    await waitFor(() => expect(screen.getByTestId("region-chip-fra")).toHaveAttribute("data-state", "up"));
    expect(screen.getByTestId("region-chip-fra").querySelector(".land")).not.toBeNull();
    expect(screen.getByTestId("region-chip-sin")).toHaveAttribute("data-state", "pending");
    expect(screen.getByTestId("verdict-badge")).toHaveTextContent("No data");
    expect(screen.getByText("the first round is on its way")).toBeInTheDocument();
  });
});

describe("situation", () => {
  const ok = { ok: true, ms: 90 };
  const bad = { ok: false };
  const mon = (name: string, verdict: VerdictName | null, fail: string[] = [], pausedAt: string | null = null): MonitorSummary =>
    summary(name, name, {
      pausedAt,
      state: verdict && {
        verdict, verdictSince: isoAt(T),
        regionStatus: Object.fromEntries(["fra", "iad", "sin"].map((r) => [r, fail.includes(r) ? bad : ok])),
      },
    });
  const city = (c: string) => ({ fra: "Frankfurt", iad: "Virginia", sin: "Singapore" })[c] ?? c;
  const all = ["fra", "iad", "sin"];
  const PAUSED = "2026-12-15T11:00:00.000Z";

  it.each<[string, MonitorSummary[], string, string]>([
    ["one up", [mon("Shop", "UP")], "Shop is up.", "The latest answers are all good."],
    ["all up", ["A", "B", "C", "D", "E"].map((n) => mon(n, "UP")), "All 5 are up.", "The latest answers are all good."],
    ["one down", [mon("Blog", "UP"), mon("Shop", "DOWN", all)], "Shop is down.", "Its checks fail from Frankfurt, Virginia and Singapore."],
    ["two of five down", [mon("A", "DOWN", all), mon("B", "UP"), mon("C", "DOWN", all), mon("D", "UP"), mon("E", "UP")], "2 of 5 are down.", "A and C fail their checks."],
    ["down beats degraded", [mon("Docs", "DEGRADED", ["sin"]), mon("Shop", "DOWN", all)], "Shop is down.", "Its checks fail from Frankfurt, Virginia and Singapore. Docs is degraded."],
    ["degraded", [mon("Shop", "UP"), mon("Docs", "DEGRADED", ["sin"])], "Docs is degraded.", "Its checks fail from Singapore. That is too few cities to call it down."],
    ["a city failed, the round is still open", [mon("Shop", "UP", ["sin"])], "Shop is up.", "Shop just failed from Singapore. The verdict follows when the round closes."],
    ["paused is not up", [mon("Shop", "UP"), mon("Docs", "UP"), mon("Blog", "UP", [], PAUSED)], "Both are up.", "The latest answers are all good. Blog is paused."],
    ["paused is not down", [mon("Shop", "UP"), mon("Blog", "DOWN", all, PAUSED)], "Shop is up.", "The latest answers are all good. Blog is paused."],
    ["all paused", [mon("Shop", "UP", [], PAUSED)], "Shop is paused.", "No checks are sent while it is paused."],
    ["no data is not up", [mon("A", "UP"), mon("B", "UP"), mon("New", null)], "2 of 3 are up.", "New is waiting for its first answers."],
    ["no data at all", [mon("A", null), mon("B", null)], "Waiting for the first answers.", "Each city's answer shows here as it lands."],
    ["unknown is not up", [mon("Shop", "UNKNOWN")], "Shop has no verdict.", "Too few cities answered in the last round to decide."],
  ])("%s", (_, monitors, title, line) => {
    expect(situation(monitors, city)).toMatchObject({ title, line });
  });

  it.each([
    [20_000, "for less than a minute"],
    [45 * 60_000 + 20_000, "for 45 min"],
    [3 * 3_600_000 + 5 * 60_000, "for 3 h 5 min"],
    [12 * 86_400_000 + 5000, "for 12 days"],
  ])("%i ms reads %s", (ms, text) => expect(forDuration(ms)).toBe(text));
});
