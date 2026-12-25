import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckPoint, DemoState, Deploy, MonitorDetail, Regression } from "../../src/api/types";
import { LatencyChart } from "../../src/components/LatencyChart";
import { type CheckDot, dotsOf, groupSlowdowns, placeDotLabels, slowSentence } from "../../src/components/Slowdowns";
import { beforeSlowdown, observe } from "../../src/demo/scenarios";
import { features } from "../../src/features";
import { FakeEventSource } from "../fakeEventSource";
import { cronDetail, demoState, detail, isoAt, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { guest, server, url } from "../server";

const MIN = 60_000;
const HOUR = 60 * MIN;
const row = (region: string, over: Partial<Regression> = {}): Regression => ({
  id: `r-${region}`, group: "g", region, changepointAt: isoAt(T + 2 * HOUR + 5 * MIN), detectedAt: isoAt(T + 2 * HOUR + 17 * MIN),
  beforeMs: 180, afterMs: 420, deploy: null, ...over,
});
const check = (region: string, at: number, over: Partial<CheckPoint> = {}): CheckPoint => ({
  scheduledAt: isoAt(at), region, ok: true, errorClass: null, dnsMs: 1, connectMs: 2, tlsMs: 3, ttfbMs: 4, totalMs: 180, isAnomaly: false, isColdStart: false, ...over,
});
const named = { service: "api", version: "1.4.2", deployedAt: isoAt(T + 2 * HOUR + 4 * MIN) };
const cities: Record<string, string> = { fra: "Frankfurt", iad: "Virginia", sin: "Singapore" };
const city = (code: string) => cities[code]!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T + 4 * HOUR);
});
afterEach(() => vi.unstubAllGlobals());

describe("a slowdown in words", () => {
  it("cities of one group are one slowdown, from where the first one began", () => {
    const [d, ...more] = groupSlowdowns([row("iad", { changepointAt: isoAt(T + 2 * HOUR + 6 * MIN), deploy: named }), row("fra")]);
    expect(more).toEqual([]);
    expect(slowSentence(d!, city)).toBe(
      "Became slower at 14:05 UTC: 180 → 420 ms in Frankfurt and Virginia. api 1.4.2 was deployed at 14:04 UTC and may be related.",
    );
  });

  it("each city has its own level, and another day has its date", () => {
    const at = { changepointAt: isoAt(T - 24 * HOUR), detectedAt: isoAt(T - 23 * HOUR) };
    const [d] = groupSlowdowns([row("sin", { ...at, beforeMs: 400, afterMs: 1900 }), row("fra", at)]);
    expect(slowSentence(d!, city)).toBe("Became slower on 14 December, 12:00 UTC: 180 → 420 ms in Frankfurt, 400 → 1,900 ms in Singapore.");
  });

  it("the usual value is the middle one of the city's normal checks, once there are enough", () => {
    const many = (region: string, n: number) => Array.from({ length: n }, (_, i) => check(region, T + i * MIN, { totalMs: 170 + (i % 3) * 10 }));
    const slow = (region: string) => check(region, T + HOUR, { totalMs: 1240, isAnomaly: true });
    const cold = check("fra", T + HOUR + MIN, { totalMs: 9000, isColdStart: true });
    const dots = dotsOf([...many("fra", 12), ...many("iad", 9), slow("fra"), slow("iad"), cold, check("fra", T, { ok: false, totalMs: 9000 })]);
    expect(dots.map((d) => [d.region, d.ms, d.usual])).toEqual([["fra", 1240, 180], ["iad", 1240, undefined], ["fra", 9000, 180]]);
  });

  it("the new level after a slowdown isn't the usual value of the checks that found it", () => {
    const run = (from: number, n: number, totalMs: number, isAnomaly = false) => Array.from({ length: n }, (_, i) => check("fra", T + (from + i) * MIN, { totalMs, isAnomaly }));
    const usual = (normalBefore: number) => dotsOf([...run(0, normalBefore, 6), ...run(normalBefore, 3, 1503, true), ...run(normalBefore + 3, 40, 1502)]).map((d) => d.usual);
    expect(usual(12)).toEqual([6, 6, 6]);
    // Too few before it, as in the demo: no number instead of the new level.
    expect(usual(5)).toEqual([undefined, undefined, undefined]);
  });

  it("dot labels never leave the plot or touch each other or a deploy's line", () => {
    const dot = (ms: number, cold = false): CheckDot => ({ t: 0, ms, region: "fra", cold });
    for (const width of [150, 205, 320, 800]) {
      const dots = Array.from({ length: 25 }, (_, i) => ({ x: (width * ((i * 37) % 26)) / 25, y: (i * 11) % 200, dot: dot(1000 + i, i % 3 === 0) }));
      const lines = [width / 3, width / 2];
      const boxes = placeDotLabels(dots, lines, width).flatMap((l, i) => {
        if (!l) return [];
        const long = l.text.length * 7.2;
        const left = l.side === "right" ? dots[i]!.x : dots[i]!.x - long;
        return [{ left, right: left + long, y: dots[i]!.y }];
      });
      expect(boxes.length).toBeGreaterThan(0);
      for (const b of boxes) {
        expect(b.left).toBeGreaterThanOrEqual(0);
        expect(b.right).toBeLessThanOrEqual(width);
        for (const x of lines) expect(x > b.left && x < b.right).toBe(false);
        for (const o of boxes) if (o !== b && Math.abs(o.y - b.y) < 16) expect(o.left >= b.right || o.right <= b.left).toBe(true);
      }
    }
  });
});

describe("the latency chart", () => {
  const latency = [0, 1, 2, 3, 4].map((i) => ({ bucket: isoAt(T + i * HOUR), region: "fra", p50: 180, p95: 200 }));
  const size = (width: number) => {
    vi.stubGlobal("ResizeObserver", class {
      fn: (e: object[], o: object) => void;
      constructor(fn: (e: object[], o: object) => void) { this.fn = fn; }
      observe(target: Element) {
        const box = [{ inlineSize: width, blockSize: 280 }];
        this.fn([{ target, contentRect: { width, height: 280 }, contentBoxSize: box, borderBoxSize: box }], this);
      }
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(280);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width, height: 280, left: 0, top: 0, right: width, bottom: 280, x: 0, y: 0, toJSON: () => ({}) });
  };
  const chart = (over: { deploys?: Deploy[]; rows?: Regression[]; checks?: CheckPoint[] }) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["regions"], regions);
    return render(
      <QueryClientProvider client={queryClient}>
        <LatencyChart latency={latency} deploys={over.deploys} slowdowns={groupSlowdowns(over.rows ?? [])} checks={over.checks} />
      </QueryClientProvider>,
    );
  };

  it("renders a slowdown band and its sentence", async () => {
    size(800);
    const { container } = chart({ rows: [row("fra"), row("iad")] });
    const band = await screen.findByTestId("slow-band");
    const axis = container.querySelector(".recharts-cartesian-grid-horizontal line")!;
    const [x1, x2] = [Number(axis.getAttribute("x1")), Number(axis.getAttribute("x2"))];
    // The axis goes from 11:30 to 16:30; the band from 14:05 to 14:17.
    expect(Number(band.getAttribute("x"))).toBeCloseTo(x1 + ((x2 - x1) * 155) / 300, 0);
    expect(Number(band.getAttribute("width"))).toBeCloseTo(((x2 - x1) * 12) / 300, 0);
    expect(container.querySelectorAll(".slow-level line")).toHaveLength(2);
    expect(screen.getByRole("list", { name: "Slowdown in this view" })).toHaveTextContent("Became slower at 14:05 UTC: 180 → 420 ms in Frankfurt and Virginia.");
  });

  it("labels a cold start", async () => {
    size(800);
    chart({ checks: [check("fra", T + 2 * HOUR, { totalMs: 2400, isColdStart: true }), check("iad", T + HOUR, { totalMs: 1240, isAnomaly: true }), check("sin", T + HOUR)] });
    expect(await screen.findByTestId("cold-dot")).toHaveTextContent("cold start");
    expect(screen.getByTestId("slow-dot")).toHaveTextContent("1,240 ms");
    const items = within(screen.getByRole("list", { name: "Recent slow checks and cold starts" })).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "14:00:00 UTCFrankfurt 2,400 ms, cold start, not counted as slow", "13:00:00 UTCVirginia 1,240 ms, slower than usual",
    ]);
  });

  it("on a phone the band, a dot and a deploy are all there", async () => {
    size(335);
    const deploy: Deploy = { id: "d", commit: null, url: null, source: "WEBHOOK", ...named };
    chart({ rows: [row("fra", { deploy: named })], deploys: [deploy], checks: [check("fra", T + 4 * HOUR, { totalMs: 1240, isAnomaly: true })] });
    expect(await screen.findByTestId("deploy-marker")).toHaveTextContent("1.4.2");
    expect(screen.getByTestId("slow-band")).toBeInTheDocument();
    // The label turns to the left at the right edge.
    expect(screen.getByTestId("slow-dot").querySelector("text")).toHaveAttribute("text-anchor", "end");
  });
});

describe("the monitor page", () => {
  let monitor: MonitorDetail;
  let asked: string[];
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.setSystemTime(T + 5000);
    monitor = detail();
    asked = [];
    const at = (i: number) => isoAt(T - (4 - i) * MIN);
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor })),
      http.get(url(`/api/v2/monitors/${MID}/checks`), () => HttpResponse.json({ checks: [0, 1, 2, 3, 4].map((i) => check("fra", T - i * MIN)) })),
      http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({
        rounds: [4, 3, 2, 1, 0].map((i) => ({
          scheduledAt: at(i), expectedRegions: ["fra", "iad", "sin"], quorum: 2, verdict: "UP", reporting: 3, failures: 0, closedAt: at(i), closeReason: "ALL_REPORTED",
        })),
      })),
      http.get(url(`/api/v2/monitors/${MID}/regressions`), ({ request }) => {
        asked.push(new URL(request.url).search);
        return HttpResponse.json({ regressions: [row("fra", { changepointAt: at(1), detectedAt: at(3) })] });
      }),
    );
  });

  it("says it under the rounds", async () => {
    renderApp(`/app/monitors/${MID}`);
    expect(await screen.findByRole("list", { name: "Slowdown in this view" })).toHaveTextContent("Became slower at 11:57 UTC: 180 → 420 ms in Frankfurt.");
    expect(asked).toEqual(["?hours=24"]);
  });

  it("a new monitor's empty chart says when its first checks appear", async () => {
    server.use(http.get(url(`/api/v2/monitors/${MID}/latency`), () => HttpResponse.json({ latency: [] })));
    monitor = detail({ createdAt: isoAt(T - MIN) });
    const { unmount } = renderApp(`/app/monitors/${MID}`);
    await userEvent.click(await screen.findByRole("button", { name: "24 h latency" }));
    expect(await screen.findByText("A new monitor's first checks appear here after about 2 minutes.")).toBeInTheDocument();
    unmount();
    monitor = detail({ createdAt: isoAt(T - 11 * MIN) });
    renderApp(`/app/monitors/${MID}`);
    await userEvent.click(await screen.findByRole("button", { name: "24 h latency" }));
    expect(await screen.findByText("No answered checks in the last 24 hours.")).toBeInTheDocument();
  });

  it("a port has a usual response time too", async () => {
    monitor = detail({ type: "TCP", target: "db.example.com:5432" });
    renderApp(`/app/monitors/${MID}`);
    expect(await screen.findByRole("list", { name: "Slowdown in this view" })).toBeInTheDocument();
  });

  it("asks for nothing with the switch off, nor for a cron job", async () => {
    const off = vi.spyOn(features, "detection", "get").mockReturnValue(false);
    const first = renderApp(`/app/monitors/${MID}`);
    await screen.findByTestId("round-timeline");
    expect(screen.queryByText(/Slower/)).toBeNull();
    first.unmount();
    off.mockRestore();
    monitor = cronDetail();
    renderApp(`/app/monitors/${MID}`);
    await screen.findByRole("heading", { name: "Nightly backup" });
    expect(asked).toEqual([]);
  });
});

describe("a slowdown in the demo", () => {
  const none = { normalChecks: 3, slowSeen: false, foundBefore: false, slowdown: null };
  const slow = (detection: DemoState["detection"], deploy: DemoState["deploy"] = { service: "demo-shop", version: "1.1.0", deployedAt: isoAt(T) }) =>
    observe("slow:1500", demoState({ mode: "slow:1500", deploy, detection: detection! }), T + 60_000).find((s) => s.id === "slowdown")!;

  it("the demo asks for five normal checks first", async () => {
    vi.useRealTimers();
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    const demo = demoState({ modeSince: isoAt(Date.now() - 200_000), detection: none });
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
      http.get(url("/api/v2/demo"), () => HttpResponse.json({ demo })),
    );
    const { unmount } = renderApp("/app");
    const name = { name: "Break the demo site" };
    expect(await screen.findByRole("region", name)).toHaveTextContent("Finding a slowdown needs 5 normal checks first (3 of 5).");
    unmount();
    vi.spyOn(features, "detection", "get").mockReturnValue(false);
    renderApp("/app");
    expect(await screen.findByRole("region", name)).not.toHaveTextContent(/slowdown/);
  });

  it("the sentence follows what has run", () => {
    const say = (over: object, mode = "healthy") => beforeSlowdown(demoState({ mode, detection: { ...none, ...over } }));
    expect(say({ normalChecks: 5, slowSeen: true })).toMatch(/can be found\.$/);
    expect(say({ slowSeen: true })).toMatch(/an hour of normal checks or longer/);
    expect(say({ normalChecks: 5, foundBefore: true })).toMatch(/an hour of normal checks or longer/);
    expect(say({}, "slow:1500")).toBe("");
    expect(beforeSlowdown(demoState())).toBe("");
  });

  it("the step is done when the slowdown is found with this deploy", () => {
    const found = (version: string | null) => ({
      ...none, normalChecks: 5, slowdown: { detectedAt: isoAt(T + 40_000), deploy: version ? { service: "demo-shop", version } : null },
    });
    expect(slow(found("1.1.0"))).toMatchObject({ done: true, at: isoAt(T + 40_000), label: "the slowdown is found, and names the deploy", note: "demo-shop 1.1.0" });
    expect(slow(found(null))).toMatchObject({ done: false });
    expect(slow(found("1.0.0"), null)).toMatchObject({ done: true, label: "the slowdown is found" });
    expect(slow(none)).toMatchObject({ done: false, note: "only 3 of the 5 normal checks it needs ran before" });
    expect(slow({ ...none, normalChecks: 5 })).toMatchObject({ done: false, note: "after about 5 slow checks" });
  });
});
