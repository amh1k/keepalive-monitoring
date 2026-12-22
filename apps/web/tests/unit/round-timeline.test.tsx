import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckPoint, MonitorDetail, RoundRow } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { detail, isoAt, latest, liveJson, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

const CITIES = ["fra", "iad", "sin"];
const MIN = 60_000;
/** Ten rounds, a minute apart, the newest at T. Round 4 is down, round 7 has no answer from Singapore. */
const at = (i: number) => T - (9 - i) * MIN;

let monitor: MonitorDetail;
let checks: CheckPoint[];
let rows: RoundRow[];
let asked: string[];

const row = (i: number, over: Partial<RoundRow> = {}): RoundRow => ({
  scheduledAt: isoAt(at(i)), expectedRegions: CITIES, quorum: 2, verdict: "UP", reporting: 3, failures: 0,
  closedAt: isoAt(at(i) + 2000), closeReason: "ALL_REPORTED", ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T + 5000);
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  monitor = detail();
  asked = [];
  checks = Array.from({ length: 10 }, (_, i) =>
    CITIES.filter((c) => !(i === 7 && c === "sin")).map((region) => ({
      scheduledAt: isoAt(at(i)), region, ok: i !== 4, errorClass: i === 4 ? "HTTP_5XX" : null, dnsMs: 1, connectMs: 2, tlsMs: 3, ttfbMs: 4,
      totalMs: 100 + i, isAnomaly: false, isColdStart: false,
    })),
  ).flat();
  rows = Array.from({ length: 10 }, (_, i) =>
    row(i, i === 4 ? { verdict: "DOWN", failures: 3 } : i === 7 ? { reporting: 2, closeReason: "DEADLINE" } : {}),
  ).reverse();
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: { ...member, isGuest: true } })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
    http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor })),
    http.get(url(`/api/v2/monitors/${MID}/checks`), ({ request }) => {
      asked.push(new URL(request.url).search);
      return HttpResponse.json({ checks });
    }),
    http.get(url(`/api/v2/monitors/${MID}/rounds`), ({ request }) => {
      asked.push(new URL(request.url).search);
      return HttpResponse.json({ rounds: rows });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function openPage() {
  renderApp(`/app/monitors/${MID}`);
  await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
}
const line = () => screen.findByRole("slider", { name: "Round to look at" }) as Promise<HTMLInputElement>;
const answer = () => screen.getByTestId("round-answer");
const states = (code: string) =>
  [...screen.getByTestId(`track-${code}`).querySelectorAll("[data-state],[data-verdict]")].map((b) => b.getAttribute("data-state") ?? b.getAttribute("data-verdict"));
const live = (region: string, i: number, ok = true) =>
  act(() => FakeEventSource.last.emit("live", liveJson(MID, region, at(i), ok ? "VERDICT_UP" : "VERDICT_DOWN", 222, ok)));
/** Moves the marker to round i, as the keyboard or a screen reader does: 60 places, filled from the right. */
const goTo = async (i: number) => fireEvent.change(await line(), { target: { value: String(50 + i) } });

describe("round timeline", () => {
  it("starts on the newest round, with its value in words", async () => {
    await openPage();
    const slider = await line();
    expect(slider).toHaveAttribute("aria-valuetext", "12:00:00 UTC, Up, 0 of 3 failed");
    expect(slider.value).toBe("59");
    expect(screen.getByRole("heading", { name: "This round, live" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back to live" })).toBeNull();
    expect(asked).toContain("?minutes=60");
    expect(asked).toContain("?limit=120");
  });

  it("draws a failure, a missing answer and the verdicts as different things", async () => {
    await openPage();
    await line();
    expect(states("fra")).toEqual(["pass", "pass", "pass", "pass", "fail", "pass", "pass", "pass", "pass", "pass"]);
    expect(states("sin")[7]).toBe("none");
    expect(states("verdict")).toEqual(["UP", "UP", "UP", "UP", "DOWN", "UP", "UP", "UP", "UP", "UP"]);
  });

  it("going back shows that round in full, and one press returns to live", async () => {
    await openPage();
    await goTo(4);
    expect(await line()).toHaveAttribute("aria-valuetext", "11:55:00 UTC, Down, 3 of 3 failed");
    expect(screen.getByRole("heading", { name: "The round at 11:55:00 UTC" })).toBeInTheDocument();
    expect(screen.getByTestId("round-word")).toHaveTextContent("Down");
    expect(screen.getByTestId("round-means")).toHaveTextContent("All three cities failed. The server answers, but with 5xx errors");
    const fra = screen.getByTestId("waterfall-fra");
    expect(fra).toHaveTextContent("HTTP 5xx");
    expect(fra).toHaveTextContent("HTTP_5XX");
    expect(fra).toHaveTextContent("DNS 1 ms, Connect 2 ms, TLS 3 ms, First byte 4 ms");

    await userEvent.click(screen.getByRole("button", { name: "Back to live" }));
    expect(await line()).toHaveAttribute("aria-valuetext", "12:00:00 UTC, Up, 0 of 3 failed");
    expect(await line()).toHaveFocus();
  });

  it("the start of the line is its oldest round, and the end is live", async () => {
    await openPage();
    fireEvent.change(await line(), { target: { value: "0" } });
    expect((await line()).value).toBe("50");
    expect(await line()).toHaveAttribute("aria-valuetext", expect.stringContaining("11:51:00 UTC"));
    fireEvent.change(await line(), { target: { value: "59" } });
    expect(screen.queryByRole("button", { name: "Back to live" })).toBeNull();
  });

  it("follows a new round while live: unfinished until every city answered and the verdict is read", async () => {
    await openPage();
    await line();
    live("fra", 10);
    await waitFor(async () => expect(await line()).toHaveAttribute("aria-valuetext", "12:01:00 UTC, not finished, 1 of 3 answered"));
    expect([states("fra").at(-1), states("iad").at(-1), states("verdict").at(-1)]).toEqual(["pass", "wait", "OPEN"]);
    expect(screen.getByTestId("region-chip-iad")).toHaveTextContent("asking");
    expect(screen.getByTestId("round-means")).toHaveTextContent("Waiting for Virginia and Singapore.");

    rows = [row(10), ...rows];
    live("iad", 10);
    live("sin", 10);
    await waitFor(async () => expect(await line()).toHaveAttribute("aria-valuetext", "12:01:00 UTC, Up, 0 of 3 failed"));
    expect(screen.getByTestId("round-means")).toHaveTextContent("All three cities reached it.");
  });

  it("new rounds do not move anything while the user is reading an older one", async () => {
    await openPage();
    await goTo(4);
    const before = { text: answer().textContent, value: (await line()).value, bars: states("fra") };
    live("fra", 10, false);
    live("fra", 11, false);
    expect(await screen.findByText("2 new rounds since")).toBeInTheDocument();
    expect({ text: answer().textContent, value: (await line()).value, bars: states("fra") }).toEqual(before);
    expect(document.querySelector("[data-landed]")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Back to live" }));
    expect(await line()).toHaveAttribute("aria-valuetext", expect.stringContaining("12:02:00 UTC"));
    expect(states("fra").slice(-2)).toEqual(["fail", "fail"]);
  });

  it("a pinned round that was still open gets its verdict", async () => {
    await openPage();
    await line();
    live("fra", 10);
    live("fra", 11);
    await waitFor(() => expect(states("fra")).toHaveLength(12));
    fireEvent.change(await line(), { target: { value: "58" } });
    expect(screen.getByTestId("round-word")).toHaveTextContent("No verdict yet");
    rows = [row(10), ...rows];
    live("iad", 10);
    live("sin", 10);
    await waitFor(() => expect(screen.getByTestId("round-word")).toHaveTextContent("Up"));
    expect(screen.getByRole("heading", { name: "The round at 12:01:00 UTC" })).toBeInTheDocument();
  });

  it("pressing and dragging picks the bar under the pointer; a finger that only scrolls picks nothing", async () => {
    await openPage();
    await line();
    const track = screen.getByTestId("round-track");
    track.setPointerCapture = () => {};
    track.getBoundingClientRect = () => ({ left: 100, width: 600, top: 0, right: 700, bottom: 200, height: 200, x: 100, y: 0, toJSON: () => ({}) });
    const text = async () => (await line()).getAttribute("aria-valuetext");
    // 60 places of 10 px: round 4 is place 54, from 640 to 650 px.
    fireEvent.pointerDown(track, { clientX: 649, button: 0, pointerId: 1, pointerType: "mouse" });
    expect(await text()).toContain("11:55:00");
    fireEvent.pointerMove(track, { clientX: 662, pointerId: 1 });
    expect(await text()).toContain("11:57:00");
    fireEvent.pointerUp(track, { clientX: 662, pointerId: 1 });
    fireEvent.pointerMove(track, { clientX: 640, pointerId: 1 });
    expect(await text()).toContain("11:57:00");

    fireEvent.pointerDown(track, { clientX: 611, button: 0, pointerId: 2, pointerType: "touch" });
    fireEvent.pointerCancel(track, { pointerId: 2 });
    expect(await text()).toContain("11:57:00");
    fireEvent.pointerDown(track, { clientX: 611, button: 0, pointerId: 3, pointerType: "touch" });
    fireEvent.pointerUp(track, { clientX: 611, pointerId: 3 });
    expect(await text()).toContain("11:52:00");
  });

  it("a row of the table moves the marker, unless its round is not on the line", async () => {
    const old = { ...row(0), scheduledAt: isoAt(T - 90 * MIN) };
    rows = [...rows, old];
    await openPage();
    await line();
    const table = within(screen.getByRole("region", { name: "Recent rounds" }));
    const pick = await table.findByRole("button", { name: "Look at the round of 11:55:00" });
    await userEvent.click(pick);
    expect(await line()).toHaveAttribute("aria-valuetext", expect.stringContaining("11:55:00 UTC, Down"));
    expect(pick).toHaveAttribute("aria-pressed", "true");
    expect(table.queryByRole("button", { name: /10:30:00/ })).toBeNull();
    expect(table.getByText("10:30:00")).toBeInTheDocument();
  });

  it("the 24 h latency view is one press away, and a row of the table leads back", async () => {
    server.use(
      http.get(url(`/api/v2/monitors/${MID}/latency`), () => HttpResponse.json({ latency: [{ bucket: isoAt(T), region: "fra", p50: 100, p95: 180 }] })),
    );
    await openPage();
    await userEvent.click(await screen.findByRole("button", { name: "24 h latency" }));
    expect(await screen.findByTestId("latency-chart")).toHaveAttribute("data-points", "1");
    await userEvent.click(await screen.findByRole("button", { name: "Look at the round of 11:55:00" }));
    expect(await line()).toHaveAttribute("aria-valuetext", expect.stringContaining("11:55:00"));
  });

  it("a paused monitor without recent rounds shows its last results and says that nothing runs", async () => {
    monitor = detail({
      pausedAt: isoAt(T - 5 * 3600_000),
      latest: CITIES.map((c) => latest(c, T - 6 * 3600_000)),
    });
    checks = [];
    rows = [{ ...row(0), scheduledAt: isoAt(T - 6 * 3600_000) }];
    await openPage();
    expect(await screen.findByText("Checks are paused, and none ran in the last hour.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "The last round" })).toBeInTheDocument();
    expect(screen.getByTestId("region-chip-fra")).toHaveTextContent("120 ms");
    expect(screen.getByTestId("round-means")).toHaveTextContent("All three cities reached it.");
    expect(answer()).not.toHaveTextContent(/asking|No newer/);
  });

  it("a new monitor waits for its first round", async () => {
    monitor = detail({ state: null, latest: [] });
    checks = [];
    rows = [];
    await openPage();
    expect(await screen.findByText(/Each round will add a bar per city here/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "The first round" })).toBeInTheDocument();
    expect(screen.getByTestId("round-means")).toHaveTextContent("The first round is on its way.");
    live("fra", 10);
    await waitFor(async () => expect(await line()).toHaveAttribute("aria-valuetext", "12:01:00 UTC, not finished, 1 of 3 answered"));
  });

  it("a paused monitor that was never checked does not claim to be asking", async () => {
    monitor = detail({ pausedAt: isoAt(T), state: null, latest: [] });
    checks = [];
    rows = [];
    await openPage();
    expect(await screen.findByText("Nothing has been checked yet. Resume the monitor to start.")).toBeInTheDocument();
    expect(screen.getByTestId("region-chip-fra")).toHaveTextContent("not checked");
  });

  it("without the closed rounds the answers are still there, and no verdict is made up", async () => {
    server.use(http.get(url(`/api/v2/monitors/${MID}/rounds`), () => apiError(500, "INTERNAL")));
    await openPage();
    await goTo(4);
    expect(await line()).toHaveAttribute("aria-valuetext", "11:55:00 UTC, No verdict, 3 of 3 failed");
    expect(screen.getByTestId("round-means")).toHaveTextContent("This page has no verdict for this round.");
    expect(states("verdict").slice(0, 9)).toEqual(Array(9).fill("NONE"));
  });

  it("a slow schedule reaches back three hours", async () => {
    monitor = detail({ intervalS: 300 });
    await openPage();
    await waitFor(() => expect(asked).toContain("?minutes=180"));
    // 36 places for three hours.
    expect((await line()).max).toBe("35");
  });
});
