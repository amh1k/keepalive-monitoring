import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DemoState, Deploy, MonitorDetail } from "../../src/api/types";
import { DeployList, deployLink, layoutMarkers, placeOnRounds, type MarkerLayout } from "../../src/components/DeployMarkers";
import { eventSentence } from "../../src/components/EventLedger";
import { LatencyChart } from "../../src/components/LatencyChart";
import { runOf } from "../../src/components/cron";
import { observe } from "../../src/demo/scenarios";
import { features } from "../../src/features";
import { FakeEventSource } from "../fakeEventSource";
import { CHAOS, cronDetail, demoState, detail, IID, incidentDetail, isoAt, MID, regions, run, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { guest, member, server, url } from "../server";

const MIN = 60_000;
let n = 0;
const deploy = (at: number, over: Partial<Deploy> = {}): Deploy => ({
  id: `d${++n}`, service: "api", version: "1.4.2", commit: null, url: null, source: "WEBHOOK", deployedAt: isoAt(at), ...over,
});
const marks = (at: number[], width: number, version = "1.4.2") => layoutMarkers(at.map((x) => ({ x, deploy: deploy(T, { version }) })), width);

/** No label leaves the line, touches another, or has another group's line through it. */
function expectReadable({ groups, rows }: MarkerLayout, width: number) {
  expect(rows).toBeLessThanOrEqual(3);
  for (const g of groups) {
    expect(g.left).toBeGreaterThanOrEqual(0);
    expect(g.right).toBeLessThanOrEqual(width);
    for (const o of groups) {
      if (o === g) continue;
      if (o.row === g.row) expect(o.left > g.right || o.right < g.left).toBe(true);
      if (o.row < g.row) for (const x of g.xs) expect(x > o.left && x < o.right).toBe(false);
    }
  }
}

describe("where markers and labels go", () => {
  it("groups close deploys", () => {
    const m = marks([100, 105, 110, 300], 600);
    expect(m.groups.map((g) => [g.label, g.xs])).toEqual([["3 deploys", [100, 105, 110]], ["1.4.2", [300]]]);
    expect(marks([], 600)).toEqual({ rows: 0, groups: [] });
  });

  it("labels never overlap or overflow, at any width and number", () => {
    for (const width of [150, 172, 205, 320, 800]) {
      for (const count of [1, 2, 3, 5, 9, 40, 500]) {
        for (let seed = 1; seed <= 12; seed++) {
          // Spread, bunched at the end, and in between.
          const at = Array.from({ length: count }, (_, i) => width * (((i * 7919 * seed) % 997) / 996) ** (1 / seed));
          const m = marks(at, width, "2026.12.23-build-4711");
          expect(m.groups.reduce((sum, g) => sum + g.deploys.length, 0)).toBe(count);
          expectReadable(m, width);
        }
      }
    }
    expectReadable(marks([205, 204, 160], 205), 205);
  });

  it("a deploy sits in proportion between the rounds around it", () => {
    const rounds = [T, T + MIN, T + 2 * MIN];
    expect(placeOnRounds(rounds, T - 1, MIN, true)).toBeNull();
    expect(placeOnRounds(rounds, T, MIN, true)).toBe(0.5);
    expect(placeOnRounds(rounds, T + 1.5 * MIN, MIN, true)).toBe(2);
    // After the newest round, up to the end of the line.
    expect(placeOnRounds(rounds, T + 2.25 * MIN, MIN, true)).toBe(2.75);
    expect(placeOnRounds(rounds, T + 3.5 * MIN, MIN, true)).toBe(3);
    // A line that stopped, or that the user went back on.
    expect(placeOnRounds(rounds, T + 60 * MIN, MIN, true)).toBeNull();
    expect(placeOnRounds(rounds, T + 3.5 * MIN, MIN, false)).toBeNull();
    expect(placeOnRounds([], T, MIN, true)).toBeNull();
    // Just before a new monitor's very first round.
    expect(placeOnRounds(rounds, T - 0.25 * MIN, MIN, true, true)).toBe(0.25);
    expect(placeOnRounds(rounds, T - 2 * MIN, MIN, true, true)).toBeNull();
  });
});

describe("deploys as text", () => {
  it("lists deploys as text", async () => {
    const all = [0, 1, 2, 3, 4, 5, 6].map((i) => deploy(T - i * MIN, { version: `1.${i}` }));
    all[0] = deploy(T, { version: '<img src=x onerror="x">', commit: "a1b2c3d4e5f6", url: "https://ci.example.com/run?a=1&b=2" });
    all[1] = deploy(T - MIN, { url: "javascript:alert(1)" });
    const { container } = render(<DeployList deploys={all} />);
    const list = screen.getByRole("list", { name: "7 deploys in this view" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(5);
    expect(items[0]).toHaveTextContent('api <img src=x onerror="x"> commit a1b2c3d');
    expect(container.querySelector("img")).toBeNull();
    const links = within(list).getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "https://ci.example.com/run?a=1&b=2");
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]!.getAttribute("rel")!.split(" ")).toEqual(expect.arrayContaining(["noopener", "noreferrer"]));
    await userEvent.click(screen.getByRole("button", { name: "Show all 7" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(7);
  });

  it("shows nothing without deploys", () => {
    expect(render(<DeployList deploys={[]} />).container).toBeEmptyDOMElement();
  });

  it("only http and https become links", () => {
    for (const bad of [null, "", "javascript:alert(1)", " javascript:alert(1)", "data:text/html,x", "ftp://x.example/", "//x.example", "/path", "x"]) {
      expect(deployLink(bad), String(bad)).toBeNull();
    }
    expect(deployLink("http://ci.example.com/1")).toBe("http://ci.example.com/1");
  });

  it("the event log and the incident name the deploy", async () => {
    const data = { deploy_id: "d1", service: "api", version: "1.4.2", deployed_at: isoAt(T - 3 * MIN) };
    const event = { id: "9", at: isoAt(T), kind: "DEPLOY_DETECTED", actor: "system" as const, data };
    expect(eventSentence(event, [], (c) => c)).toMatch(/^api 1\.4\.2 was deployed at .*11:57:00 UTC and may be related$/);
    expect(eventSentence({ ...event, data: {} }, [], (c) => c)).toBe("A new version was deployed and may be related");

    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url(`/api/v2/incidents/${IID}`), () =>
        HttpResponse.json({ incident: incidentDetail({ suspectedDeploy: { id: "d1", service: "api", version: "1.4.2", deployedAt: isoAt(T - 3 * MIN) } }) })),
      http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({ rounds: [] })),
    );
    vi.stubGlobal("EventSource", FakeEventSource);
    renderApp(`/app/incidents/${IID}`);
    expect((await screen.findByText("api 1.4.2")).parentElement).toHaveTextContent(/^Deploy api 1\.4\.2 at .*11:57:00 UTC$/);
  });
});

describe("the latency chart", () => {
  const latency = [0, 1, 2, 3, 4].map((i) => ({ bucket: isoAt(T + i * 60 * MIN), region: "fra", p50: 100, p95: 180 }));
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      fn: (e: object[], o: object) => void;
      constructor(fn: (e: object[], o: object) => void) { this.fn = fn; }
      observe(target: Element) {
        const size = [{ inlineSize: 800, blockSize: 280 }];
        this.fn([{ target, contentRect: { width: 800, height: 280 }, contentBoxSize: size, borderBoxSize: size }], this);
      }
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(280);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 800, height: 280, left: 0, top: 0, right: 800, bottom: 280, x: 0, y: 0, toJSON: () => ({}) });
  });
  afterEach(() => vi.unstubAllGlobals());

  const chart = (deploys?: Deploy[]) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["regions"], regions);
    return render(<QueryClientProvider client={queryClient}><LatencyChart latency={latency} deploys={deploys} /></QueryClientProvider>);
  };
  const lineX = (el: Element) => Number(el.querySelector("line")!.getAttribute("x1"));

  it("draws a marker with its version", async () => {
    const { container } = chart([deploy(T + 120 * MIN)]);
    expect(await screen.findByTestId("deploy-marker")).toHaveTextContent("1.4.2");
    // In the middle of the axis, which the middle point is on too.
    const axis = container.querySelector(".recharts-cartesian-grid-horizontal line")!;
    const [x1, x2] = [Number(axis.getAttribute("x1")), Number(axis.getAttribute("x2"))];
    expect(Math.abs(lineX(screen.getByTestId("deploy-line")) - (x1 + x2) / 2)).toBeLessThanOrEqual(1);
    expect(screen.getByRole("list", { name: "Deploy in this view" })).toHaveTextContent("14:00:00 UTC");
  });

  it("leaves out a deploy older than the chart, and goes on to one of the last seconds", async () => {
    const { container } = chart([deploy(T - 24 * 60 * MIN, { version: "old" }), deploy(T + 5 * 60 * MIN, { version: "new" })]);
    expect((await screen.findAllByTestId("deploy-marker")).map((m) => m.textContent)).toEqual(["new"]);
    const axis = container.querySelector(".recharts-cartesian-grid-horizontal line")!;
    expect(Math.abs(lineX(screen.getByTestId("deploy-line")) - Number(axis.getAttribute("x2")))).toBeLessThanOrEqual(1);
    expect(screen.queryByText("old")).toBeNull();
  });

  it("is the same chart without deploys", async () => {
    const a = chart();
    await waitFor(() => expect(a.container.querySelector("svg.recharts-surface")).not.toBeNull());
    expect(a.container.querySelector(".recharts-reference-line")).toBeNull();
    const plain = a.container.innerHTML.replace(/recharts\d+-clip|recharts-[^" ]*:r\w+:|_r_\w+_/g, "");
    a.unmount();
    const b = chart([deploy(T - 24 * 60 * MIN)]);
    await waitFor(() => expect(b.container.querySelector("svg.recharts-surface")).not.toBeNull());
    expect(b.container.innerHTML.replace(/recharts\d+-clip|recharts-[^" ]*:r\w+:|_r_\w+_/g, "")).toBe(plain);
  });
});

describe("the monitor page", () => {
  let monitor: MonitorDetail;
  let deploys: Deploy[];
  let asked: string[];
  let user: object;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T + 5000);
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    monitor = detail({ services: ["api"] });
    deploys = [deploy(T - 2.5 * MIN)];
    asked = [];
    user = { ...member, isGuest: true };
    const at = (i: number) => isoAt(T - (4 - i) * MIN);
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor })),
      http.get(url(`/api/v2/monitors/${MID}/checks`), () => HttpResponse.json({
        checks: [0, 1, 2, 3, 4].flatMap((i) => ["fra", "iad", "sin"].map((region) => ({
          scheduledAt: at(i), region, ok: true, errorClass: null, dnsMs: 1, connectMs: 2, tlsMs: 3, ttfbMs: 4, totalMs: 100, isAnomaly: false, isColdStart: false,
        }))),
      })),
      http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({
        rounds: [4, 3, 2, 1, 0].map((i) => ({
          scheduledAt: at(i), expectedRegions: ["fra", "iad", "sin"], quorum: 2, verdict: "UP", reporting: 3, failures: 0, closedAt: at(i), closeReason: "ALL_REPORTED",
        })),
      })),
      http.get(url("/api/v2/deploys"), ({ request }) => (asked.push(new URL(request.url).search), HttpResponse.json({ deploys }))),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("marks a deploy on the line of rounds, at its time", async () => {
    renderApp(`/app/monitors/${MID}`);
    expect(await screen.findByTestId("deploy-marker")).toHaveTextContent("1.4.2");
    // Between the 2nd and the 3rd of five rounds, which fill the line's 60 places from the right: 57 of 60, 570 of 600 px.
    expect(screen.getByTestId("deploy-line")).toHaveStyle({ left: "95%" });
    expect(screen.getByRole("list", { name: "Deploy in this view" })).toHaveTextContent("api 1.4.2");
    expect(asked[0]).toBe(`?hours=24&monitorId=${MID}`);
  });

  it("a deploy from before the first round shown is not there", async () => {
    deploys = [deploy(T - 10 * MIN)];
    renderApp(`/app/monitors/${MID}`);
    await screen.findByTestId("round-timeline");
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(screen.queryByTestId("deploy-marker")).toBeNull();
    expect(screen.queryByText(/in this view/)).toBeNull();
  });

  it("asks only for a monitor with services, and not with the switch off", async () => {
    monitor = detail({ services: [] });
    const { unmount } = renderApp(`/app/monitors/${MID}`);
    await screen.findByTestId("round-timeline");
    unmount();
    monitor = detail({ services: ["api"] });
    vi.spyOn(features, "deploys", "get").mockReturnValue(false);
    renderApp(`/app/monitors/${MID}`);
    await screen.findByTestId("round-timeline");
    expect(asked).toEqual([]);
    expect(screen.queryByTestId("deploy-line")).toBeNull();
  });

  it("in the demo a new deploy is read within 15 seconds, elsewhere once a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], shouldAdvanceTime: false });
    vi.setSystemTime(T + 5000);
    monitor = detail({ services: ["demo-shop"] });
    const { unmount } = renderApp(`/app/monitors/${MID}`);
    await screen.findByTestId("deploy-marker");
    // waitFor polls with setInterval, which is stopped here.
    const pass = (ms: number) => act(async () => {
      vi.advanceTimersByTime(ms);
      await new Promise((ok) => setTimeout(ok, 100));
    });
    await pass(12_000);
    expect(asked).toHaveLength(2);
    unmount();
    asked = [];
    user = member;
    server.use(
      http.get(url("/api/v2/channels"), () => HttpResponse.json({ channels: [] })),
      http.get(url(`/api/v2/monitors/${MID}/policies`), () => HttpResponse.json({ policies: [] })),
    );
    vi.setSystemTime(T + 5000);
    renderApp(`/app/monitors/${MID}`);
    await screen.findByTestId("deploy-marker");
    expect(asked).toHaveLength(1);
    await pass(30_000);
    expect(asked).toHaveLength(1);
  });

  it("old runs of a cron job say what happened", async () => {
    monitor = cronDetail();
    server.use(http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({
      rounds: [{ ...run(T - 86_400_000, "DOWN"), errorClass: "HEARTBEAT_FAILED" }, { ...run(T - 2 * 86_400_000, "DOWN"), errorClass: "HEARTBEAT_MISSED" }],
    })), http.get(url(`/api/v2/monitors/${MID}/checks`), () => HttpResponse.json({ checks: [] })));
    renderApp(`/app/monitors/${MID}`);
    expect(await screen.findByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("Missed")).toBeInTheDocument();
    expect(screen.queryByText("Missed or failed")).toBeNull();
    expect(runOf(run(T, "DOWN"), null).word).toBe("Missed or failed");
  });
});

describe("a deploy in the demo", () => {
  let demo: DemoState;
  let posts: unknown[];
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    demo = demoState({ modeSince: isoAt(Date.now() - 200_000) });
    posts = [];
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
      http.get(url("/api/v2/demo"), () => HttpResponse.json({ demo })),
      http.post(url("/api/v2/demo/chaos"), async ({ request }) => {
        const body = (await request.json()) as { mode: string; deploy?: boolean };
        posts.push(body);
        const at = isoAt(Date.now());
        demo = { ...demo, mode: body.mode, modeSince: at, deploy: body.deploy ? { service: "demo-shop", version: "1.1.0", deployedAt: at } : null };
        return HttpResponse.json({ demo });
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());
  const exhibit = () => (renderApp("/app"), screen.findByRole("region", { name: "Break the demo site" }));

  it("one click deploys a slow version, and says only what happens", async () => {
    vi.spyOn(features, "detection", "get").mockReturnValue(false);
    const ex = await exhibit();
    const button = within(ex).getByRole("button", { name: "Deploy a slow version" });
    await userEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "true"));
    expect(posts).toEqual([{ mode: "slow:1500", deploy: true }]);
    expect(within(ex).getByRole("button", { name: "Slow it down" })).toHaveAttribute("aria-pressed", "false");
    const step = within(ex).getByText("the deploy appears on the chart").closest("li")!;
    expect(step).toHaveAttribute("data-done", "true");
    expect(step).toHaveTextContent("demo-shop 1.1.0");
    expect(ex).not.toHaveTextContent(/detect/i);
    expect(within(ex).getByRole("link", { name: "Open the charts" })).toHaveAttribute("href", `/app/monitors/${CHAOS}`);

    await userEvent.click(within(ex).getByRole("button", { name: "Slow it down" }));
    await waitFor(() => expect(posts.at(-1)).toEqual({ mode: "slow:1500" }));
    await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "false"));
    expect(within(ex).queryByText("the deploy appears on the chart")).toBeNull();
  });

  it("with detection on, it says when the slowdown is detected", async () => {
    vi.spyOn(features, "detection", "get").mockReturnValue(true);
    const ex = await exhibit();
    expect(ex).not.toHaveTextContent(/detected/);
    await userEvent.click(within(ex).getByRole("button", { name: "Deploy a slow version" }));
    expect(await within(ex).findByText(/at least 5 normal checks ran before the deploy, the slowdown is detected/)).toBeInTheDocument();
  });

  it("isn't offered with the switch off", async () => {
    vi.spyOn(features, "deploys", "get").mockReturnValue(false);
    demo = { ...demo, mode: "slow:1500", deploy: { service: "demo-shop", version: "1.1.0", deployedAt: demo.modeSince } };
    const ex = await exhibit();
    expect(within(ex).queryByRole("button", { name: "Deploy a slow version" })).toBeNull();
    expect(within(ex).getByRole("button", { name: "Slow it down" })).toHaveAttribute("aria-pressed", "true");
    expect(ex).not.toHaveTextContent(/deploy/i);
  });

  it("the step is open until the deploy is recorded", () => {
    expect(observe("slow:1500", demoState({ mode: "slow:1500" }), Date.now()).map((s) => s.id)).toEqual(["latency", "verdict"]);
  });
});
