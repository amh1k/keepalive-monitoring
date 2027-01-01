import { act, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MonitorDetail } from "../../src/api/types";
import type { Availability, PeriodAvailability } from "../../src/api/uptime";
import { percent } from "../../src/components/Uptime";
import { FakeEventSource } from "../fakeEventSource";
import { cronDetail, detail, liveJson, MID, MID2, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

const day = (over: Partial<Availability> = {}): Availability => ({ availability: 100, passed: 1440, failed: 0, unknown: 0, covers: null, ...over });
const periods = (...all: Partial<PeriodAvailability>[]): PeriodAvailability[] =>
  (["24h", "7d", "30d", "90d"] as const).map((period, i) => ({ period, ...day(), incidents: 0, incidentMs: 0, ...all[i] }));

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
  );
});
afterEach(() => vi.unstubAllGlobals());

it("percent never shows 100% for less", () => {
  expect([percent(100), percent(99.99), percent(99.9), percent(0)]).toEqual(["100%", "99.99%", "99.90%", "0.00%"]);
});

describe("the dashboard's 30 days", () => {
  const ids = [MID, MID2, "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"];
  const open = async () => {
    server.use(http.get(url("/api/v2/monitors"), () => HttpResponse.json({
      monitors: [summary(ids[0]!, "Shop"), summary(ids[1]!, "Docs"), summary(ids[2]!, "Blog"), summary(ids[3]!, "Backup", { type: "HEARTBEAT", target: null })],
    })));
    renderApp("/app");
    await screen.findByTestId(`monitor-row-${MID}`);
  };
  const row = (i: number) => screen.getByTestId(`monitor-row-${ids[i]}`);

  it("one number per monitor, what it covers, and no number without data", async () => {
    server.use(http.get(url("/api/v2/monitors/uptime"), () => HttpResponse.json({
      uptime: { [ids[0]!]: day({ availability: 99.95, failed: 1 }), [ids[1]!]: day({ covers: "3 days" }), [ids[3]!]: day({ availability: 96.66, passed: 29, failed: 1 }) },
    })));
    await open();
    await waitFor(() => expect(row(0)).toHaveTextContent("Availability, 30 days: 99.95%"));
    expect(row(1)).toHaveTextContent("Availability, 30 days: 100%3 days of data");
    expect(row(2)).toHaveTextContent("Availability, 30 days: No data");
    expect(row(3)).toHaveTextContent("Successful runs, 30 days: 96.66%29 of 30 runs");
  });

  it("is not read again for a live update, and a failure leaves the rest of the page", async () => {
    let gets = 0;
    server.use(http.get(url("/api/v2/monitors/uptime"), () => {
      gets++;
      return apiError(500, "INTERNAL");
    }));
    await open();
    await waitFor(() => expect(row(0)).toHaveTextContent("Not loaded"));
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    act(() => {
      FakeEventSource.last.emit("ready");
      FakeEventSource.last.emit("live", liveJson(MID, "iad", T, "VERDICT_DEGRADED", 0, false));
    });
    await waitFor(() => expect(within(row(0)).getByTestId("verdict-badge")).toHaveTextContent("Degraded"));
    expect(gets).toBe(1);
  });
});

describe("the monitor page's periods", () => {
  const open = async (monitor: MonitorDetail, uptime: PeriodAvailability[] | null) => {
    server.use(
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor })),
      http.get(url(`/api/v2/monitors/${MID}/checks`), () => HttpResponse.json({ checks: [] })),
      http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({ rounds: [] })),
      http.get(url(`/api/v2/monitors/${MID}/uptime`), () => (uptime ? HttpResponse.json({ uptime }) : apiError(500, "INTERNAL"))),
    );
    renderApp(`/app/monitors/${MID}`);
  };
  const lines = (period: string) => [...screen.getByTestId(`uptime-${period}`).querySelectorAll("dt, dd:not(:has(span)), dd > span")].map((e) => e.textContent);

  it("says how many rounds failed, and the incidents with their time", async () => {
    await open(detail(), periods(
      {}, { availability: 99.93, passed: 10_078, failed: 2 },
      { availability: 99.95, passed: 43_178, failed: 22, incidents: 1, incidentMs: 22 * 60_000, unknown: 1 },
      { availability: 99.9, passed: 1234, failed: 1, incidents: 3, incidentMs: 65 * 60_000, covers: "60 days", unknown: 12 },
    ));
    expect(await screen.findByRole("region", { name: "Availability" })).toBeInTheDocument();
    await screen.findByTestId("uptime-24h");
    expect(lines("24h")).toEqual(["24 hours", "100%", "No failed rounds"]);
    expect(lines("7d")).toEqual(["7 days", "99.93%", "2 of 10,080 rounds failed", "No incidents"]);
    expect(lines("30d")).toEqual(["30 days", "99.95%", "22 of 43,200 rounds failed", "1 incident, about 22 min", "1 round without a result"]);
    expect(lines("90d")).toEqual(["90 days", "99.90%", "60 days of data", "1 of 1,235 rounds failed", "3 incidents, about 1 h 5 min in total", "12 rounds without a result"]);
  });

  it("without data there is no number, but the rounds without a result are named", async () => {
    await open(detail(), periods({ availability: null, passed: 0 }, { availability: null, passed: 0, unknown: 5 }));
    await screen.findByTestId("uptime-24h");
    expect(lines("24h")).toEqual(["24 hours", "No data"]);
    expect(lines("7d")).toEqual(["7 days", "No data", "5 rounds without a result"]);
  });

  it("counts a cron job's runs and gives no time", async () => {
    await open(cronDetail(), periods(
      { passed: 1, incidentMs: null }, { passed: 7, incidentMs: null }, { availability: 96.66, passed: 29, failed: 1, incidents: 1, incidentMs: null, unknown: 1 },
    ));
    expect(await screen.findByRole("region", { name: "Successful runs" })).toBeInTheDocument();
    await screen.findByTestId("uptime-24h");
    expect(lines("24h")).toEqual(["24 hours", "100%", "The only run succeeded"]);
    expect(lines("7d")).toEqual(["7 days", "100%", "All 7 runs succeeded"]);
    expect(lines("30d")).toEqual(["30 days", "96.66%", "1 of 30 runs missed or failed", "1 incident", "1 run not judged"]);
  });

  it("offers another try when it could not be loaded", async () => {
    await open(detail(), null);
    expect(await screen.findByText(/^The availability could not be loaded/)).toBeInTheDocument();
  });
});
