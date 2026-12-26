import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DemoState } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { CHAOS, demoRound, demoState, isoAt, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

let demo: DemoState;
let posts: unknown[];

function stub(user: object, chaos: () => Response = () => HttpResponse.json({ demo })) {
  posts = [];
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
    http.get(url("/api/v2/demo"), () => HttpResponse.json({ demo })),
    http.post(url("/api/v2/demo/chaos"), async ({ request }) => {
      posts.push(await request.json());
      return chaos();
    }),
  );
}

async function exhibit() {
  renderApp("/app");
  return screen.findByRole("region", { name: "Break the demo site" });
}

describe("break-it exhibit", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    demo = demoState({ modeSince: isoAt(Date.now() - 200_000) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a click sets the mode and the switchboard waits for the next click", async () => {
    stub(guest, () => {
      demo = { ...demo, mode: "down_all", modeSince: isoAt(Date.now()), limits: { nextClickAt: isoAt(Date.now() + 2000), clicksLeftThisHour: 29 } };
      return HttpResponse.json({ demo });
    });
    const ex = await exhibit();
    const board = within(ex).getByRole("group", { name: "Modes" });
    await userEvent.click(within(board).getByRole("button", { name: /Fail everywhere/ }));
    await waitFor(() => expect(posts).toEqual([{ mode: "down_all" }]));
    await waitFor(() => expect(within(board).getByRole("button", { name: /Fail everywhere/ })).toHaveAttribute("aria-pressed", "true"));
    for (const b of within(board).getAllByRole("button", { name: /Fail|Slow|flaky|certificate|Restore/ })) expect(b).toBeDisabled();
    expect(within(ex).getByText(/Next change in [12] s, 29 left this hour/)).toBeInTheDocument();
    await waitFor(() => expect(within(board).getByRole("button", { name: /Restore/ })).toBeEnabled(), { timeout: 4000 });
  });

  it("the region picker chooses which city fails", async () => {
    stub(guest);
    const ex = await exhibit();
    await userEvent.click(within(ex).getByRole("button", { name: "Virginia" }));
    await userEvent.click(within(ex).getByRole("button", { name: /Fail in one city/ }));
    await waitFor(() => expect(posts).toEqual([{ mode: "down_region:iad" }]));
  });

  it("what to expect is told only for the switch that was chosen", async () => {
    stub(guest, () => {
      demo = { ...demo, mode: "down_all", modeSince: isoAt(Date.now()) };
      return HttpResponse.json({ demo });
    });
    const ex = await exhibit();
    const all = within(ex).getByRole("button", { name: /Fail everywhere/ });
    expect(all).not.toHaveAccessibleDescription();
    expect(within(ex).queryByText(/Expect two failed rounds/)).toBeNull();
    await userEvent.click(all);
    expect(await within(ex).findByText(/Expect two failed rounds/)).toBeInTheDocument();
    expect(all).toHaveAccessibleDescription(/Expect two failed rounds/);
    expect(within(ex).getByRole("button", { name: /Restore/ })).not.toHaveAccessibleDescription();
    expect(within(ex).getAllByText(/^Expect .*\.$/)).toHaveLength(1);
  });

  it("the hourly limit says when to try again", async () => {
    stub(guest, () => apiError(429, "CHAOS_HOURLY_LIMIT", "At most 30 clicks an hour"));
    const ex = await exhibit();
    await userEvent.click(within(ex).getByRole("button", { name: /Slow it down/ }));
    const next = new Date((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000).toISOString().slice(11, 16);
    expect(await within(ex).findByText(`You've used all 30 changes for this hour. Try again at ${next} UTC.`)).toBeInTheDocument();
  });

  it("another limit is told as an error, for both kinds of switch", async () => {
    stub(guest, () => apiError(429, "RATE_LIMITED", "Too many requests, try again later"));
    const ex = await exhibit();
    for (const name of [/Fail everywhere/, "Deploy a slow version"]) {
      const sent = posts.length;
      await userEvent.click(within(ex).getByRole("button", { name }));
      await waitFor(() => expect(posts).toHaveLength(sent + 1));
      expect(await within(ex).findByRole("alert")).toHaveTextContent("Too many requests, try again later");
      expect(within(ex).getAllByText("Too many requests, try again later")).toHaveLength(1);
      await waitFor(() => expect(within(ex).getByRole("button", { name })).toBeEnabled());
    }
  });

  it("the demo's own limits are told once", async () => {
    for (const code of ["CHAOS_TOO_FAST", "CHAOS_HOURLY_LIMIT"]) {
      stub(guest, () => {
        demo = { ...demo, limits: code === "CHAOS_TOO_FAST" ? { nextClickAt: isoAt(Date.now() + 5000), clicksLeftThisHour: 20 } : { nextClickAt: null, clicksLeftThisHour: 0 } };
        return apiError(429, code, "from the API");
      });
      demo = demoState({ modeSince: isoAt(Date.now() - 200_000) });
      const { unmount } = renderApp("/app");
      const ex = await screen.findByRole("region", { name: "Break the demo site" });
      await userEvent.click(within(ex).getByRole("button", { name: /Fail everywhere/ }));
      expect(await within(ex).findByText(code === "CHAOS_TOO_FAST" ? /Next change in/ : /You've used all 30 changes/)).toBeInTheDocument();
      expect(within(ex).queryByRole("alert")).toBeNull();
      expect(within(ex).queryByText("from the API")).toBeNull();
      unmount();
    }
  });

  it("busy fast lane", async () => {
    demo = { ...demo, fastLane: false };
    stub(guest);
    const ex = await exhibit();
    expect(within(ex).getByText("The demo is busy, so results take up to 20 s.")).toBeInTheDocument();
  });

  it("the exhibit draws rounds as cells", async () => {
    const t = Date.now();
    demo = {
      ...demo, mode: "down_region:sin", modeSince: isoAt(t - 45_000),
      rounds: [demoRound(t - 10_000, "DEGRADED", ["sin"]), demoRound(t - 20_000, "DEGRADED", ["sin"]), demoRound(t - 30_000, "UP"), demoRound(t - 40_000, "UP")],
    };
    stub(guest);
    const ex = await exhibit();
    const cols = within(ex).getAllByTestId("tape-col");
    expect(cols).toHaveLength(4);
    const newest = cols[3]!;
    expect(newest).toHaveAttribute("data-newest", "true");
    expect(cols.filter((c) => c.dataset.newest === "true")).toHaveLength(1);
    expect(within(newest).getByTestId("tape-sin")).toHaveClass("fail");
    expect(within(newest).getByTestId("tape-fra")).toHaveClass("ok");
    expect(within(newest).getByTestId("tape-verdict")).toHaveClass("deg");
    expect(within(cols[0]!).getByTestId("tape-verdict")).toHaveClass("ok");
    // The ledger stamps what it saw.
    const expected = within(ex).getByRole("list", { name: "Expected" });
    expect(within(expected).getByText("Singapore fails").closest("li")).toHaveAttribute("data-done", "true");
  });

  it("the incident row starts at the round that opened it", async () => {
    const t = Date.now();
    demo = {
      ...demo, mode: "down_all", modeSince: isoAt(t - 45_000),
      rounds: [demoRound(t - 10_000, "DOWN", ["fra", "iad", "sin"]), demoRound(t - 20_000, "DOWN", ["fra", "iad", "sin"]), demoRound(t - 30_000, "DOWN", ["fra", "iad", "sin"])],
      // Opened by the second bad round (t − 20 s), evaluated 2 s after it was scheduled.
      incident: { id: "i1", status: "OPEN", openedAt: isoAt(t - 18_000), resolvedAt: null, summary: null },
    };
    stub(guest);
    const ex = await exhibit();
    const cells = within(ex).getAllByTestId("tape-incident");
    expect(cells.map((c) => c.classList.contains("ack"))).toEqual([false, true, true]);
  });

  it("the resolving round shows no open incident", async () => {
    const t = Date.now();
    demo = {
      ...demo, mode: "healthy", modeSince: isoAt(t - 45_000),
      rounds: [demoRound(t - 10_000, "UP"), demoRound(t - 20_000, "DOWN", ["fra", "iad", "sin"])],
      incident: { id: "i1", status: "RESOLVED", openedAt: isoAt(t - 60_000), resolvedAt: isoAt(t - 8_000), summary: null },
    };
    stub(guest);
    const ex = await exhibit();
    expect(within(ex).getAllByTestId("tape-incident").map((c) => c.classList.contains("ack"))).toEqual([true, false]);
  });

  it("the alert path follows the demo: quiet, then the incident and its message", async () => {
    const t = Date.now();
    demo = { ...demo, mode: "down_all", modeSince: isoAt(t - 25_000), rounds: [demoRound(t - 20_000, "DOWN", ["fra", "iad", "sin"])] };
    stub(guest);
    renderApp("/app");
    const ex = await screen.findByRole("region", { name: "Break the demo site" });
    const incident = within(ex).getByRole("group", { name: "Incident" });
    expect(incident).toHaveTextContent("No incident");
    demo = {
      ...demo,
      rounds: [demoRound(t - 10_000, "DOWN", ["fra", "iad", "sin"]), ...demo.rounds],
      incident: { id: "i1", status: "OPEN", openedAt: isoAt(t - 8000), resolvedAt: null, summary: "Down in all 3 regions." },
      feed: [{ id: "f1", event: "DOWN", status: "DELIVERED", createdAt: isoAt(t - 8000), deliveredAt: isoAt(t - 7000), summary: "Demo target is down" }],
    };
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    FakeEventSource.last.emit("live", { monitorId: CHAOS, verdict: "VERDICT_DOWN", verdictSinceMs: String(T), regions: {}, results: [] });
    await waitFor(() => expect(incident).toHaveTextContent("Incident open"));
    expect(within(ex).getByRole("listitem", { name: "Demo feed" })).toHaveTextContent("delivered in 1 s");
  });

  it("an alert that was not sent ends the scenario without a delivery", async () => {
    const t = Date.now();
    demo = {
      ...demo, mode: "down_all", modeSince: isoAt(t - 25_000),
      rounds: [demoRound(t - 10_000, "DOWN", ["fra", "iad", "sin"]), demoRound(t - 20_000, "DOWN", ["fra", "iad", "sin"])],
      incident: { id: "i1", status: "OPEN", openedAt: isoAt(t - 8000), resolvedAt: null, summary: "Down in all 3 regions." },
      feed: [{ id: "f1", event: "DOWN", status: "SKIPPED", skipReason: "demo feed off", createdAt: isoAt(t - 8000), deliveredAt: null, summary: "Demo target is down" }],
    };
    stub(guest);
    const ex = await exhibit();
    const message = within(ex).getByRole("listitem", { name: "Demo feed" });
    expect(message).toHaveTextContent("not sent");
    expect(message).toHaveTextContent("The demo's Discord channel is switched off.");
    const step = within(within(ex).getByRole("list", { name: "Expected" })).getByText("one alert in the feed").closest("li")!;
    expect(step).toHaveAttribute("data-done", "true");
    expect(step).toHaveTextContent("not sent, the demo's Discord channel is switched off");
    expect(within(ex).getAllByTestId("tape-alert").some((c) => c.classList.contains("acc"))).toBe(false);
  });

  it("every answer is there to open, round by round", async () => {
    const t = Date.now();
    demo = { ...demo, mode: "down_region:sin", modeSince: isoAt(t - 45_000), rounds: [demoRound(t - 10_000, "DEGRADED", ["sin"])] };
    stub(guest);
    const ex = await exhibit();
    const summary = within(ex).getByText("Results since your last change").closest("summary")!;
    expect(summary).toHaveTextContent("1 round");
    await userEvent.click(summary);
    expect(within(ex).getByText("Singapore HTTP_5XX")).toBeVisible();
  });

  it("reduced motion shows a still frame", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }));
    const t = Date.now();
    demo = { ...demo, rounds: [demoRound(t - 10_000, "UP"), demoRound(t - 20_000, "UP")] };
    stub(guest);
    const ex = await exhibit();
    expect(within(ex).getAllByTestId("tape-col")).toHaveLength(2);
    expect(ex.querySelector(".drop")).toBeNull();
  });

  it("a live result for the demo target refetches the demo", async () => {
    let gets = 0;
    stub(guest);
    server.use(http.get(url("/api/v2/demo"), () => {
      gets++;
      return HttpResponse.json({ demo });
    }));
    await exhibit();
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    expect(FakeEventSource.last.url).toContain(CHAOS);
    const before = gets;
    FakeEventSource.last.emit("live", { monitorId: CHAOS, verdict: "VERDICT_UP", verdictSinceMs: String(T), regions: {}, results: [] });
    await waitFor(() => expect(gets).toBe(before + 1));
  });

  it("demo monitors don't count toward the guest limit", async () => {
    stub(guest);
    server.use(
      http.get(url("/api/v2/monitors"), () =>
        HttpResponse.json({
          monitors: [summary(demo.monitors.chaos, "Demo target"), summary(demo.monitors.sleepy, "Sleepy"), summary(demo.monitors.public, "Public site"), summary(MID, "Shop")],
        }),
      ),
    );
    renderApp("/app");
    await screen.findByTestId(`monitor-row-${MID}`);
    await screen.findByRole("region", { name: "Break the demo site" });
    expect(screen.getByRole("link", { name: "Add monitor" })).toHaveAttribute("href", "/app/monitors/new");
  });

  it("members see no break-it", async () => {
    stub(member);
    server.use(http.get(url("/api/v2/demo"), () => apiError(404, "NOT_FOUND")));
    renderApp("/app");
    await screen.findByTestId(`monitor-row-${MID}`);
    expect(screen.queryByRole("region", { name: "Break the demo site" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Demo feed" })).toBeNull();
  });
});

