import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MonitorDetail } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { detail, isoAt, liveJson, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { member, server, url } from "../server";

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
    expect(screen.getByText("all_reported")).toBeInTheDocument();
  });

  it("monitor page applies a live update", async () => {
    await openPage();
    await waitFor(() => expect(screen.getByTestId("latency-chart")).toHaveAttribute("data-points", "3"));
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
    // The first update failed without a total, so only the second adds a chart point.
    await waitFor(() => expect(screen.getByTestId("latency-chart")).toHaveAttribute("data-points", "4"));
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
    await userEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(within(header).queryByText("Paused")).toBeNull());
    expect(calls).toEqual(["pause", "resume"]);
  });
});
