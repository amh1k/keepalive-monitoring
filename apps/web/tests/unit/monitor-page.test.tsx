import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MonitorDetail } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { detail, isoAt, latest, liveJson, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

let monitor: MonitorDetail;
let monitorGets = 0;

function stubApi() {
  monitorGets = 0;
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
    http.get(url(`/api/v2/monitors/${MID}`), () => {
      monitorGets++;
      return HttpResponse.json({ monitor });
    }),
    http.get(url(`/api/v2/monitors/${MID}/checks`), () =>
      HttpResponse.json({
        checks: ["fra", "iad", "sin"].map((region) => ({
          scheduledAt: isoAt(T), region, ok: true, dnsMs: 1, connectMs: 2, tlsMs: 3, ttfbMs: 4, totalMs: 100,
          isAnomaly: false, isColdStart: false,
        })),
      }),
    ),
    http.get(url(`/api/v2/monitors/${MID}/rounds`), () =>
      HttpResponse.json({
        rounds: [{ scheduledAt: isoAt(T), expectedRegions: ["fra", "iad", "sin"], quorum: 2, verdict: "UP", reporting: 3, failures: 0, closedAt: isoAt(T + 5000), closeReason: "ALL_REPORTED" }],
      }),
    ),
  );
}

async function openPage() {
  const app = renderApp(`/app/monitors/${MID}`);
  await screen.findByRole("heading", { name: "Shop" });
  await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
  return app;
}

describe("monitor page", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T + 5 * 60_000);
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    monitor = detail();
    stubApi();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("monitor page shows the waterfall for each region", async () => {
    await openPage();
    expect(screen.getAllByTestId(/^waterfall-/)).toHaveLength(3);
    const fra = screen.getByTestId("waterfall-fra");
    expect(fra.querySelector('[data-phase="tls"]')).not.toBeNull();
    const sin = screen.getByTestId("waterfall-sin");
    expect(sin.querySelector('[data-phase="tls"]')).toBeNull();
    expect(sin.querySelector('[data-phase="dns"]')).not.toBeNull();
    expect(screen.getByTestId("region-chip-fra")).toHaveAttribute("data-state", "up");
    expect(await screen.findByText("All three answered")).toBeInTheDocument();
    expect(screen.getByText(/3 of 3 answered, 2 must agree/)).toBeInTheDocument();
    expect(screen.getByText("12:00:00")).toBeInTheDocument();
  });

  it("prints every phase time of every city, and skips a phase that did not happen", async () => {
    monitor = detail({
      latest: [
        latest("fra", T, { dnsMs: 12, connectMs: 24, tlsMs: 41, ttfbMs: 70, totalMs: 153 }),
        latest("sin", T, { dnsMs: 12, connectMs: 24, tlsMs: null, ttfbMs: 70, totalMs: 106 }),
      ],
    });
    await openPage();
    const fra = screen.getByTestId("waterfall-fra");
    expect(fra).toHaveTextContent("Frankfurt");
    expect(fra).toHaveTextContent("DNS 12 ms, Connect 24 ms, TLS 41 ms, First byte 70 ms, Transfer 6 ms");
    expect(screen.getByTestId("region-chip-fra")).toHaveTextContent("153 ms");
    expect(screen.getByTestId("waterfall-sin")).toHaveTextContent("DNS 12 ms, Connect 24 ms, First byte 70 ms");
    expect(screen.getByTestId("waterfall-sin")).not.toHaveTextContent(/TLS|Transfer/);
  });

  it("a redirect's earlier requests are not called transfer time", async () => {
    monitor = detail({ followRedirects: true });
    await openPage();
    expect(screen.getByTestId("waterfall-fra")).toHaveTextContent("Redirects and transfer 20 ms");
  });

  it("a failed lane says what came back, why, and how far it got", async () => {
    monitor = detail({
      latest: [
        latest("fra", T, { ok: false, statusCode: 503, errorClass: "HTTP_5XX", errorDetail: "upstream connect error" }),
        latest("iad", T, { ok: false, statusCode: null, errorClass: "TIMEOUT_TTFB", errorDetail: "context deadline exceeded", ttfbMs: null, totalMs: 10_000 }),
        latest("sin", T),
      ],
    });
    await openPage();
    const fra = screen.getByTestId("waterfall-fra");
    expect(screen.getByTestId("region-chip-fra")).toHaveAttribute("data-state", "down");
    expect(screen.getByTestId("region-chip-fra")).toHaveTextContent("HTTP 503");
    expect(fra).toHaveTextContent("HTTP_5XX");
    expect(fra).toHaveTextContent("upstream connect error");
    expect(fra).toHaveTextContent("First byte 40 ms");
    const iad = screen.getByTestId("waterfall-iad");
    expect(screen.getByTestId("region-chip-iad")).toHaveTextContent("no answer");
    expect(iad).toHaveTextContent("DNS 10 ms, Connect 20 ms, TLS 30 ms, Failed at 10,000 ms");
    expect(iad).toHaveTextContent("TIMEOUT_TTFB");
    expect(iad.querySelector('[data-phase="failed"]')).not.toBeNull();
    // The wait is not time that a phase took.
    expect(iad.querySelector('[data-phase="rest"]')).toBeNull();
  });

  it("a new monitor shows a waiting lane per city, and each fills when its answer arrives", async () => {
    monitor = detail({ state: null, latest: [] });
    server.use(
      http.get(url(`/api/v2/monitors/${MID}/checks`), () => HttpResponse.json({ checks: [] })),
      http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({ rounds: [] })),
    );
    await openPage();
    for (const code of ["fra", "iad", "sin"]) {
      expect(screen.getByTestId(`region-chip-${code}`)).toHaveAttribute("data-state", "pending");
      expect(screen.getByTestId(`waterfall-${code}`)).toHaveTextContent("asking");
    }
    act(() => FakeEventSource.last.emit("live", liveJson(MID, "iad", T + 60_000, "VERDICT_UNKNOWN", 45)));
    await waitFor(() => expect(screen.getByTestId("region-chip-iad")).toHaveTextContent("45 ms"));
    expect(screen.getByTestId("waterfall-iad")).toHaveAttribute("data-landed", "true");
    expect(screen.getByTestId("waterfall-fra")).toHaveTextContent("asking");
  });

  it("only the lane with a new result moves", async () => {
    await openPage();
    expect(document.querySelector("[data-landed]")).toBeNull();
    act(() => FakeEventSource.last.emit("live", liveJson(MID, "iad", T + 60_000, "VERDICT_UP", 45)));
    await waitFor(() => expect(screen.getByTestId("waterfall-iad")).toHaveAttribute("data-landed", "true"));
    expect(document.querySelectorAll("[data-landed]")).toHaveLength(1);
  });

  it("failed checks are marked as failures, not drawn as latency", async () => {
    server.use(
      http.get(url(`/api/v2/monitors/${MID}/checks`), () =>
        HttpResponse.json({
          checks: [0, 1, 2].flatMap((i) =>
            ["fra", "iad"].map((region) => ({
              scheduledAt: isoAt(T + i * 60_000), region, ok: !(i === 1 && region === "fra"), dnsMs: 1, connectMs: 2, tlsMs: 3,
              ttfbMs: 4, totalMs: 100, isAnomaly: false, isColdStart: false,
            })),
          ),
        }),
      ),
    );
    await openPage();
    const states = async (code: string) =>
      [...(await screen.findByTestId(`track-${code}`)).querySelectorAll("[data-state]")].map((b) => b.getAttribute("data-state"));
    expect(await states("fra")).toEqual(["pass", "fail", "pass"]);
    expect(await states("iad")).toEqual(["pass", "pass", "pass"]);
    // A failed bar has no measured height.
    expect(screen.getByTestId("track-fra").querySelector<HTMLElement>('[data-state="fail"]')!.style.height).toBe("");
  });

  it("says that checks and rounds failed to load, and loads them on a retry", async () => {
    let broken = true;
    const fail = () => apiError(500, "INTERNAL");
    server.use(
      http.get(url(`/api/v2/monitors/${MID}/checks`), () => (broken ? fail() : undefined)),
      http.get(url(`/api/v2/monitors/${MID}/rounds`), () => (broken ? fail() : undefined)),
      http.get(url(`/api/v2/monitors/${MID}/latency`), () => fail()),
    );
    await openPage();
    const latency = screen.getByRole("region", { name: "The last rounds, one bar each" });
    const rounds = screen.getByRole("region", { name: "Recent rounds" });
    expect(await within(latency).findByRole("alert")).toHaveTextContent("could not be loaded");
    expect(await within(rounds).findByRole("alert")).toHaveTextContent("could not be loaded");
    expect(screen.queryByTestId("round-timeline")).toBeNull();
    expect(within(rounds).queryByText(/No finished rounds/)).toBeNull();

    broken = false;
    await userEvent.click(within(latency).getByRole("button", { name: "Try again" }));
    await userEvent.click(within(rounds).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("round-timeline")).toHaveAttribute("data-rounds", "1");
    expect(await within(rounds).findByTestId("round-verdict")).toHaveTextContent("Up");

    await userEvent.click(within(latency).getByRole("button", { name: "24 h latency" }));
    expect(await within(latency).findByRole("alert")).toHaveTextContent("could not be loaded");
  });

  it("the page itself offers another try, and says when the monitor does not exist", async () => {
    let status = 500;
    server.use(http.get(url(`/api/v2/monitors/${MID}`), () => (status === 200 ? undefined : apiError(status, "X"))));
    const app = renderApp(`/app/monitors/${MID}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("This monitor could not be loaded");
    status = 200;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Shop" })).toBeInTheDocument();
    app.unmount();
    status = 404;
    renderApp(`/app/monitors/${MID}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("This monitor does not exist");
  });

  it("the title and the header follow the verdict", async () => {
    await openPage();
    const header = screen.getByRole("heading", { name: "Shop" }).closest("header")!;
    expect(document.title).toBe("Shop is up | Keepalive");
    expect(header).toHaveTextContent("since 11:50:00 UTC");
    act(() => FakeEventSource.last.emit("live", liveJson(MID, "iad", T + 60_000, "VERDICT_DOWN", 0, false)));
    await waitFor(() => expect(document.title).toBe("Shop is down | Keepalive"));
    expect(header).toHaveTextContent("since 12:01:00 UTC");
    expect(header).toHaveTextContent("was Up until then");
    expect(screen.getByTestId("verdict-news")).toHaveTextContent("Shop is Down. It was Up.");
  });

  it("a date is added to a verdict that did not start today", async () => {
    monitor = detail({ state: { verdict: "UP", verdictSince: "2026-12-13T09:30:00.000Z", regionStatus: {} } });
    await openPage();
    expect(screen.getByText("since 13 December, 09:30:00 UTC")).toBeInTheDocument();
  });

  it("monitor page applies a live update", async () => {
    await openPage();
    const bars = () => screen.getByTestId("round-timeline").querySelectorAll('i[data-state="pass"]').length;
    await screen.findByTestId("round-timeline");
    expect(bars()).toBe(3);
    expect(screen.getByTestId("verdict-badge")).toHaveTextContent("Up");
    expect(FakeEventSource.last.url).toContain(`/api/v2/live?monitors=${MID}`);
    expect(FakeEventSource.last.init).toEqual({ withCredentials: true });

    act(() => FakeEventSource.last.emit("live", liveJson(MID, "iad", T + 60_000, "VERDICT_DOWN", 0, false)));
    await waitFor(() => expect(screen.getByTestId("verdict-badge")).toHaveTextContent("Down"));
    expect(screen.getByTestId("region-chip-iad")).toHaveAttribute("data-state", "down");

    act(() => FakeEventSource.last.emit("live", liveJson(MID, "iad", T + 120_000, "VERDICT_UP", 345)));
    await waitFor(() => expect(screen.getByTestId("verdict-badge")).toHaveTextContent("Up"));
    const chip = screen.getByTestId("region-chip-iad");
    expect(chip).toHaveAttribute("data-state", "up");
    expect(chip).toHaveTextContent("345 ms");
    // The first update failed, so only the second adds a bar with a time.
    await waitFor(() => expect(bars()).toBe(4));
  });

  it("monitor page reloads over REST on every ready", async () => {
    await openPage();
    await waitFor(() => expect(monitorGets).toBe(1));
    act(() => FakeEventSource.last.emit("ready"));
    await waitFor(() => expect(monitorGets).toBe(2));
    act(() => FakeEventSource.last.emit("ready"));
    await waitFor(() => expect(monitorGets).toBe(3));
  });

  it("delete asks for confirmation and returns to the dashboard", async () => {
    let deletes = 0;
    server.use(
      http.delete(url(`/api/v2/monitors/${MID}`), () => {
        deletes++;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { router } = await openPage();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(deletes).toBe(0);

    confirm.mockReturnValueOnce(true);
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/app"));
    expect(deletes).toBe(1);
  });

  it("pause and resume toggle the paused badge", async () => {
    const calls: string[] = [];
    server.use(
      http.post(url(`/api/v2/monitors/${MID}/pause`), () => {
        calls.push("pause");
        monitor = { ...monitor, pausedAt: isoAt(T + 60_000) };
        return HttpResponse.json({ monitor });
      }),
      http.post(url(`/api/v2/monitors/${MID}/resume`), () => {
        calls.push("resume");
        monitor = { ...monitor, pausedAt: null };
        return HttpResponse.json({ monitor });
      }),
    );
    await openPage();
    const header = screen.getByRole("heading", { name: "Shop" }).closest("header")!;
    expect(within(header).queryByText("Paused")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(await within(header).findByText("Paused")).toBeInTheDocument();
    expect(header).toHaveTextContent("since 12:01:00 UTC, no checks are sent");
    expect(document.title).toBe("Shop is paused | Keepalive");
    // The last verdict is old news while nothing is checked.
    expect(screen.queryByTestId("verdict-badge")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(within(header).queryByText("Paused")).toBeNull());
    expect(calls).toEqual(["pause", "resume"]);
  });
});
