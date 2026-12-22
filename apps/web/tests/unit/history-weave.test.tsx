import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryRound, MonitorSummary } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { isoAt, liveJson, MID, MID2, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

const MIN = 60_000;
const good = { fra: true, iad: true, sin: true };
const threeCities = { state: { verdict: "UP" as const, verdictSince: isoAt(T - 60 * MIN), regionStatus: { fra: { ok: true, ms: 100 }, iad: { ok: true, ms: 80 }, sin: { ok: true, ms: 200 } } } };
const round = (at: number, answers: Record<string, boolean | null> = good): HistoryRound => ({ scheduledAt: isoAt(at), verdict: "UP", regions: answers });
const shop = summary(MID, "Shop", threeCities);
const blog = summary(MID2, "Blog", threeCities);

let calls = 0;
function stub(monitors: MonitorSummary[], history: () => Record<string, HistoryRound[]> | Response | Promise<Response>) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors })),
    http.get(url("/api/v2/monitors/history"), async () => {
      calls++;
      const h = await history();
      return h instanceof Response ? h : HttpResponse.json({ history: h });
    }),
  );
}

const row = (id = MID) => screen.findByTestId(`monitor-row-${id}`);
/** The squares, a string per round: p passed, f failed, s silent, w waiting, _ not asked. */
const squares = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-at]")].map((c) => c.dataset.cells);
/** As the evaluator sends it: one city's answer, and the latest answer of every city the monitor is checked from. */
const send = (region: string, at: number, ok = true, id = MID) => {
  const u = liveJson(id, region, at, "VERDICT_UP", 90, ok);
  act(() => FakeEventSource.last.emit("live", { ...u, regions: { ...threeCities.state.regionStatus, ...u.regions } }));
};
const streamOpen = () => waitFor(() => expect(FakeEventSource.all).toHaveLength(1));

describe("the history on the dashboard", () => {
  /** Every animation: what moved ("row" for a whole history) and from where. */
  const moves = vi.fn();
  beforeEach(() => {
    calls = 0;
    moves.mockClear();
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    // jsdom has no layout: columns are 14 px apart.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const left = this.dataset.at ? [...this.parentElement!.children].indexOf(this) * 14 : 0;
      return { left, top: 0, bottom: 10 } as DOMRect;
    });
    HTMLElement.prototype.animate = function (this: HTMLElement, frames: Keyframe[]) {
      const at = this.dataset.at ?? this.parentElement!.dataset.at;
      if (at) moves(this.dataset.at ? "column" : "square", (Number(at) - T) / MIN);
      else if (this.querySelector("[data-at]") && !this.dataset.testid) moves("row", frames[0]!.transform);
      return {} as Animation;
    } as unknown as HTMLElement["animate"];
  });
  afterEach(() => {
    delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("shows a column per round and says it in one sentence", async () => {
    stub([shop, blog], () => ({ [MID]: [round(T - 2 * MIN), round(T - MIN, { ...good, sin: false }), round(T, { fra: true, iad: true, sin: null })] }));
    renderApp("/app");
    const el = await row();
    await waitFor(() => expect(squares(el)).toEqual(["ppp", "ppf", "pps"]));
    expect(within(el).getByText("Last 3 rounds: 1 good, 1 with a failed answer, 1 with a missing answer.")).toBeInTheDocument();
    expect(el.querySelectorAll("[data-at]")[1]).toHaveAttribute("title", expect.stringMatching(/11:59:00 UTC: Frankfurt passed, Virginia passed, Singapore failed$/));
    // The squares stay out of the accessibility tree, and the row has one link.
    expect(within(el).getAllByRole("link")).toHaveLength(1);
    // A monitor without rounds.
    expect(squares(await row(MID2))).toEqual([]);
    expect(within(await row(MID2)).getByText("No finished rounds in the last two days.")).toBeInTheDocument();
  });

  it("fills in once, then a new round slides the row by one column and each answer lands in its square", async () => {
    stub([shop, blog], () => ({ [MID]: [round(T - MIN), round(T)], [MID2]: [round(T)] }));
    renderApp("/app");
    const el = await row();
    await waitFor(() => expect(moves.mock.calls).toEqual([["column", -1], ["column", 0], ["column", 0]]));
    await streamOpen();
    moves.mockClear();

    send("iad", T + MIN);
    await waitFor(() => expect(squares(el)).toEqual(["ppp", "ppp", "wpw"]));
    expect(moves.mock.calls).toEqual([["row", "translateX(14px)"], ["square", 1]]);
    moves.mockClear();

    send("sin", T + MIN, false);
    await waitFor(() => expect(squares(el)).toEqual(["ppp", "ppp", "wpf"]));
    expect(moves.mock.calls).toEqual([["square", 1]]);
    expect(squares(await row(MID2))).toEqual(["ppp"]);
  });

  it("a message changes only the column it is about", async () => {
    stub([shop, blog], () => ({ [MID]: [round(T - MIN), round(T)], [MID2]: [round(T)] }));
    renderApp("/app");
    const el = await row();
    await waitFor(() => expect(squares(el)).toHaveLength(2));
    await streamOpen();
    const changed = new Set<Node>();
    const mo = new MutationObserver((ms) => ms.forEach((m) => changed.add((m.target as HTMLElement).closest?.("[data-at], li") ?? m.target)));
    send("iad", T + MIN);
    await waitFor(() => expect(squares(el)).toHaveLength(3));
    mo.observe(screen.getByRole("region", { name: "Monitors" }), { subtree: true, attributes: true, childList: true });
    send("fra", T + MIN);
    await waitFor(() => expect(squares(el)[2]).toBe("ppw"));
    mo.disconnect();
    const columns = [...changed].filter((n) => (n as HTMLElement).dataset?.at);
    expect(columns).toEqual([el.querySelectorAll("[data-at]")[2]]);
    expect(changed.has(await row(MID2))).toBe(false);
  });

  it("answers that come before the history stay when it arrives", async () => {
    let arrive!: () => void;
    const gate = new Promise<void>((r) => (arrive = r));
    stub([shop], async () => {
      await gate;
      return HttpResponse.json({ history: { [MID]: [round(T - MIN), round(T)] } });
    });
    renderApp("/app");
    const el = await row();
    await streamOpen();
    expect(squares(el)).toEqual([]);
    send("fra", T + MIN);
    await waitFor(() => expect(squares(el)).toEqual(["pww"]));
    moves.mockClear();
    arrive();
    await waitFor(() => expect(squares(el)).toEqual(["ppp", "ppp", "pww"]));
    // The older rounds fill in. The newest one is where it was.
    expect(moves.mock.calls).toEqual([["column", -1], ["column", 0]]);
  });

  it("live messages do not load the history again; a reconnect does, and loses no answer", async () => {
    let history = [round(T - MIN)];
    stub([shop], () => ({ [MID]: history }));
    renderApp("/app");
    const el = await row();
    await waitFor(() => expect(squares(el)).toHaveLength(1));
    await streamOpen();
    for (const r of ["fra", "iad", "sin"]) send(r, T);
    await waitFor(() => expect(squares(el)).toEqual(["ppp", "ppp"]));
    expect(calls).toBe(1);

    // The answer was still on its way into the database.
    act(() => FakeEventSource.last.emit("ready"));
    await waitFor(() => expect(calls).toBe(2));
    expect(squares(el)).toEqual(["ppp", "ppp"]);

    moves.mockClear();
    history = [round(T - MIN), round(T), round(T + MIN, { ...good, fra: false })];
    act(() => FakeEventSource.last.emit("ready"));
    await waitFor(() => expect(squares(el)).toEqual(["ppp", "ppp", "fpp"]));
    expect(moves.mock.calls).toEqual([["row", "translateX(14px)"]]);
  });

  it("nothing moves while motion is paused", async () => {
    localStorage.setItem("ka-paused", "1");
    stub([shop], () => ({ [MID]: [round(T)] }));
    renderApp("/app");
    const el = await row();
    await waitFor(() => expect(squares(el)).toHaveLength(1));
    await streamOpen();
    send("fra", T + MIN);
    await waitFor(() => expect(squares(el)).toEqual(["ppp", "pww"]));
    expect(moves).not.toHaveBeenCalled();
  });

  it("a failed history call leaves the rows working and can be tried again", async () => {
    let answer: () => Response = () => apiError(404, "NOT_FOUND");
    stub([shop], () => answer());
    renderApp("/app");
    expect(await screen.findByText(/Past rounds could not be loaded/)).toBeInTheDocument();
    const el = await row();
    expect(within(el).getByTestId("verdict-badge")).toHaveTextContent("Up");
    expect(within(el).getByTestId("region-chip-sin")).toHaveTextContent("Singapore200 ms");
    expect(within(el).queryByText(/rounds/)).toBeNull();
    await streamOpen();
    send("fra", T);
    await waitFor(() => expect(squares(el)).toEqual(["pww"]));

    answer = () => HttpResponse.json({ history: { [MID]: [round(T - MIN)] } });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(squares(el)).toEqual(["ppp", "pww"]));
    expect(screen.queryByText(/Past rounds could not be loaded/)).toBeNull();
  });

  it("a paused monitor keeps its past rounds, and a city that is not asked has no square", async () => {
    const two = { fra: { ok: true, ms: 100 }, sin: { ok: true, ms: 200 } };
    stub(
      [summary(MID, "Shop", { pausedAt: isoAt(T), state: { ...threeCities.state, regionStatus: two } })],
      () => ({ [MID]: [round(T - 2 * MIN, { fra: true, sin: true }), round(T - MIN, { fra: true, sin: false })] }),
    );
    renderApp("/app");
    const el = await row();
    await screen.findByText("Last 2 rounds: 1 good, 1 with a failed answer.");
    await waitFor(() => expect(squares(el)).toEqual(["p_p", "p_f"]));
    expect(within(el).getByText("Paused")).toBeInTheDocument();
    expect(within(el).queryByTestId("region-chip-fra")).toBeNull();
  });
});
