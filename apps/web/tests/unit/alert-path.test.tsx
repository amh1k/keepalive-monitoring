import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentAlert, RoundRow } from "../../src/api/types";
import { AlertPath, type AlertPathProps, type PathChannel } from "../../src/components/AlertPath";
import { incidentPath } from "../../src/components/incidentPath";
import { demoPath } from "../../src/demo/demoPath";
import { AlertPathExhibit } from "../../src/landing/AlertPathExhibit";
import { MotionProvider, MotionToggle } from "../../src/landing/motion";
import { demoRound, demoState, incidentDetail, isoAt, T } from "../fixtures";

const QUIET: AlertPathProps = {
  id: null,
  rounds: [
    { label: "First failed round", time: "waiting", look: "none" },
    { label: "Second in a row", time: "waiting", look: "none" },
  ],
  incident: { status: "none", text: "An incident opens after two failed rounds in a row." },
  channels: [{ id: "c1", name: "#ops", type: "Slack", status: "idle", label: "not needed" }],
};
const channel = (over: Partial<PathChannel> = {}): PathChannel => ({
  id: "c1", name: "#ops", type: "Slack", message: "a1", status: "delivered", label: "delivered at 12:00:02", ...over,
});
const OPEN: AlertPathProps = {
  id: "i1",
  rounds: [
    { label: "First failed round", time: "11:59:00", look: "fail" },
    { label: "Second in a row", time: "12:00:00", look: "fail" },
  ],
  incident: { status: "open", text: "HTTP_5XX in every city." },
  channels: [channel()],
};

const incidentBox = () => screen.getByRole("group", { name: "Incident" });
const looks = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>("[data-round]")].map((r) => r.dataset.round);

/** jsdom has no layout and no animations: gives every box a size and lets the test finish each animation by hand. */
function withMotion() {
  const running: { el: Element; finish(): void; cancel(): void }[] = [];
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, right: 100, top: 0, bottom: 100, width: 100, height: 100, x: 0, y: 0 } as DOMRect);
  const animate = vi.fn(function (this: Element) {
    let done!: () => void;
    let fail!: (e: Error) => void;
    const finished = new Promise<void>((ok, no) => ((done = ok), (fail = no)));
    finished.catch(() => {});
    const a = { el: this, finished, finish: () => done(), cancel: () => fail(new Error("cancelled")) };
    running.push(a);
    return a as unknown as Animation;
  });
  Object.defineProperty(Element.prototype, "animate", { value: animate, configurable: true });
  return { animate, running };
}

describe("alert path", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (Element.prototype as Partial<Element>).animate;
  });

  it("the first render shows the current state, with nothing replayed", () => {
    const { animate } = withMotion();
    const { container } = render(<AlertPath {...OPEN} />);
    expect(looks(container)).toEqual(["fail", "fail"]);
    expect(incidentBox()).toHaveTextContent("Incident open");
    expect(within(screen.getByRole("listitem", { name: "#ops" })).getByText("delivered at 12:00:02")).toBeInTheDocument();
    expect(animate).not.toHaveBeenCalled();
    expect(container.querySelector("[data-run]")).toBeNull();
  });

  it("without motion a change shows its end state at once", () => {
    const { container, rerender } = render(<AlertPath {...QUIET} />);
    expect(incidentBox()).toHaveTextContent("No incident");
    rerender(<AlertPath {...OPEN} />);
    expect(looks(container)).toEqual(["fail", "fail"]);
    expect(incidentBox()).toHaveTextContent("Incident open");
    expect(screen.getByText("delivered at 12:00:02")).toBeInTheDocument();
  });

  it("the change plays in order: rounds, then the incident, then the channel", async () => {
    vi.useFakeTimers();
    const { running } = withMotion();
    const finish = async () => {
      await act(async () => {
        running.splice(0).forEach((a) => a.finish());
        await vi.advanceTimersByTimeAsync(400);
      });
    };
    const { container, rerender } = render(<AlertPath {...QUIET} />);
    rerender(<AlertPath {...OPEN} />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(400)));
    expect(looks(container)).toEqual(["fail", "fail"]);
    expect(container.querySelectorAll("[data-run]")).toHaveLength(2);
    expect(incidentBox()).toHaveTextContent("No incident");
    await finish();
    expect(incidentBox()).toHaveTextContent("Incident open");
    expect(screen.getByText("sending")).toBeInTheDocument();
    expect(screen.queryByText("delivered at 12:00:02")).toBeNull();
    await finish();
    expect(screen.getByText("delivered at 12:00:02")).toBeInTheDocument();
    await finish();
    expect(container.querySelector("[data-run]")).toBeNull();
  });

  it("pausing motion or hiding the page in the middle shows the end state and leaves nothing running", async () => {
    for (const interrupt of [
      () => screen.getByRole("button", { name: "Pause motion" }).click(),
      () => {
        vi.spyOn(document, "hidden", "get").mockReturnValue(true);
        document.dispatchEvent(new Event("visibilitychange"));
      },
    ]) {
      localStorage.clear();
      withMotion();
      const at = (p: AlertPathProps) => (
        <MotionProvider>
          <AlertPath {...p} />
          <MotionToggle />
        </MotionProvider>
      );
      const { container, rerender, unmount } = render(at(QUIET));
      rerender(at(OPEN));
      await act(async () => {});
      expect(incidentBox()).toHaveTextContent("No incident");
      await act(async () => interrupt());
      expect(incidentBox()).toHaveTextContent("Incident open");
      expect(screen.getByText("delivered at 12:00:02")).toBeInTheDocument();
      expect(container.querySelector("[data-run]")).toBeNull();
      unmount();
    }
  });

  it("back to quiet clears the path at once", () => {
    withMotion();
    const { container, rerender } = render(<AlertPath {...OPEN} />);
    vi.stubGlobal("innerHeight", -1); // off screen
    rerender(<AlertPath {...QUIET} />);
    expect(looks(container)).toEqual(["none", "none"]);
    expect(incidentBox()).toHaveTextContent("No incident");
  });

  it("no channels shows what the page says about it; ten channels are ten rows", () => {
    const { rerender } = render(<AlertPath {...OPEN} channels={[]} empty="No channel was set up to tell." />);
    expect(screen.getByText("No channel was set up to tell.")).toBeInTheDocument();
    rerender(<AlertPath {...OPEN} channels={Array.from({ length: 10 }, (_, i) => channel({ id: `c${i}`, name: `Channel ${i}` }))} />);
    expect(screen.getAllByRole("listitem", { name: /^Channel/ })).toHaveLength(10);
  });

  it("says what changed to screen readers, and nothing on the first render", () => {
    const { rerender } = render(<AlertPath {...QUIET} />);
    expect(screen.getByRole("status")).toHaveTextContent("");
    rerender(<AlertPath {...OPEN} />);
    expect(screen.getByRole("status")).toHaveTextContent("Incident open. #ops: delivered at 12:00:02.");
  });

  it("a last resize after it has left the page is harmless", () => {
    let resized = () => {};
    vi.stubGlobal("ResizeObserver", class { constructor(fn: () => void) { resized = fn; } observe() {} disconnect() {} });
    const { unmount } = render(<AlertPath {...OPEN} />);
    unmount();
    expect(resized).not.toThrow();
    vi.unstubAllGlobals();
  });
});

/* ---------- what the incident page's data says ---------- */

const round = (at: number, verdict: RoundRow["verdict"]): RoundRow => ({
  scheduledAt: isoAt(at), expectedRegions: ["fra", "iad", "sin"], quorum: 2, verdict, reporting: 3,
  failures: 3, closedAt: verdict ? isoAt(at + 2000) : null, closeReason: "ALL_REPORTED",
});
const alert = (over: Partial<IncidentAlert> = {}): IncidentAlert => ({
  id: "a1", channelId: "c1", channelName: "#ops", channelType: "SLACK", event: "DOWN", status: "DELIVERED",
  attempts: 1, lastError: null, deliveredAt: isoAt(T + 2000), ...over,
});
/** The first failure at T - 60 s, opened by the round at T - 3 s. */
const opened = { firstFailureAt: isoAt(T - 60_000), openedAt: isoAt(T) };

describe("incident path", () => {
  it("a round that finished just after the recovery did not cause it", () => {
    // The demo's quick rounds: the middle one was asked earlier but finished 87 ms after the incident closed.
    const at = (s: number, verdict: "UP" | "DOWN", closed: number): RoundRow => ({ ...round(T + s * 1000, verdict), closedAt: isoAt(T + closed * 1000) });
    const inc = incidentDetail({ ...opened, status: "RESOLVED", resolvedAt: isoAt(T + 13_020), alerts: [] });
    const rounds = [at(13, "UP", 13.02), at(11.7, "UP", 13.107), at(3, "UP", 3.02), at(0, "DOWN", 0.04)];
    expect(incidentPath(inc, rounds).rounds.map((r) => r.label)).toEqual(["First good round", "Second in a row"]);
  });

  it("names the rounds that opened it only when the rounds show them", () => {
    const inc = incidentDetail({ ...opened, alerts: [alert()] });
    const two = [round(T + 57_000, "DOWN"), round(T - 3000, "DOWN"), round(T - 60_000, "DOWN"), round(T - 120_000, "UP")];
    expect(incidentPath(inc, two).rounds).toEqual([
      { label: "First failed round", time: "11:59:00", look: "fail" },
      { label: "Second in a row", time: "11:59:57", look: "fail" },
    ]);
    // A monitor that waits for three.
    const three = [round(T - 3000, "DOWN"), round(T - 30_000, "DOWN"), round(T - 60_000, "DOWN")];
    expect(incidentPath(inc, three).rounds[1]).toMatchObject({ label: "Third in a row", time: "11:59:57" });
    // One bad round is enough for this one.
    expect(incidentPath({ ...inc, firstFailureAt: isoAt(T - 3000) }, [round(T - 3000, "DOWN")]).rounds).toHaveLength(1);
  });

  it("with the rounds not loaded it shows only the first failure, which the incident knows", () => {
    const inc = incidentDetail({ ...opened, alerts: [alert()] });
    for (const rounds of [undefined, [], [round(T + 7_200_000, "UP")], [round(T - 3000, "DOWN")]]) {
      expect(incidentPath(inc, rounds).rounds).toEqual([{ label: "First failed round", time: "11:59:00", look: "fail" }]);
    }
  });

  it("a resolved incident shows the good rounds and the Recovered messages", () => {
    const inc = incidentDetail({
      ...opened, status: "RESOLVED", resolvedAt: isoAt(T + 180_000), durationMs: 180_000,
      alerts: [
        alert(),
        alert({ id: "a2", channelId: "c2", channelName: "On-call", channelType: "EMAIL" }),
        alert({ id: "a3", event: "RECOVERED", deliveredAt: isoAt(T + 181_000) }),
      ],
    });
    const p = incidentPath(inc, [round(T + 177_000, "UP"), round(T + 117_000, "DEGRADED"), round(T + 57_000, "DOWN")]);
    expect(p.rounds.map((r) => [r.time, r.look])).toEqual([["12:01:57", "deg"], ["12:02:57", "ok"]]);
    expect(p.incident).toEqual({ status: "resolved", text: "Recovered after 3 min. It was failing with HTTP_5XX." });
    expect(p.caption).toBe("Recovered message");
    expect(p.channels.map((c) => [c.name, c.status, c.label])).toEqual([
      ["#ops", "delivered", "delivered at 12:03:01"],
      ["On-call", "idle", "no Recovered message"],
    ]);
  });

  it("says how each message is doing", () => {
    const at = (a: Partial<IncidentAlert>) => {
      const c = incidentPath(incidentDetail({ ...opened, alerts: [alert(a)] }), undefined).channels[0]!;
      return [c.status, c.label, c.note];
    };
    expect(at({ status: "PENDING", attempts: 0, deliveredAt: null })).toEqual(["waiting", "queued", undefined]);
    expect(at({ status: "SENDING", deliveredAt: null })).toEqual(["sending", "sending", undefined]);
    expect(at({ status: "SENDING", attempts: 2, lastError: "HTTP 503", deliveredAt: null })).toEqual(["sending", "sending, try 2", undefined]);
    expect(at({ status: "PENDING", lastError: "HTTP 503", deliveredAt: null })).toEqual(["failed", "will try again", "HTTP 503"]);
    expect(at({ attempts: 2 })).toEqual(["delivered", "delivered at 12:00:02 on try 2", undefined]);
    expect(at({ channelType: "EMAIL" })).toEqual(["delivered", "sent at 12:00:02", undefined]);
    expect(at({ status: "FAILED", attempts: 8, lastError: "HTTP 503", deliveredAt: null })).toEqual(["failed", "gave up after 8 tries", "HTTP 503"]);
    expect(at({ status: "FAILED", lastError: "HTTP 404", deliveredAt: null })).toEqual(["failed", "not delivered", "HTTP 404"]);
    const skipped = { status: "SKIPPED" as const, deliveredAt: null };
    expect(at({ ...skipped, skipReason: "channel disabled" })).toEqual(["idle", "not sent", "The channel is switched off."]);
    expect(at({ ...skipped, skipReason: "demo feed off" })).toEqual(["idle", "not sent", "The demo's Discord channel is switched off."]);
    expect(at(skipped)).toEqual(["idle", "not sent", undefined]);
    // An older API calls it delivered and puts the reason in lastError.
    expect(at({ lastError: "skipped: channel disabled" })).toEqual(["idle", "not sent", "The channel is switched off."]);
    expect(at({ lastError: "skipped: already delivered" })).toEqual(["delivered", "delivered at 12:00:02", undefined]);
  });
});

/* ---------- what the demo's data says ---------- */

const ALL = ["fra", "iad", "sin"];

describe("demo path", () => {
  const since = { modeSince: isoAt(T - 45_000) };

  it("one bad round waits for the next; a good one clears it", () => {
    const one = demoPath(demoState({ ...since, rounds: [demoRound(T - 20_000, "DOWN", ALL), demoRound(T - 30_000, "UP")] }));
    expect(one.rounds.map((r) => [r.time, r.look])).toEqual([["11:59:40", "fail"], ["waiting", "none"]]);
    expect(one.incident.status).toBe("none");
    const cleared = demoPath(demoState({ ...since, rounds: [demoRound(T - 10_000, "UP"), demoRound(T - 20_000, "DOWN", ALL)] }));
    expect(cleared.rounds.map((r) => r.look)).toEqual(["none", "none"]);
  });

  it("one failing city opens nothing, and the path says so", () => {
    const p = demoPath(demoState({ ...since, rounds: [demoRound(T - 10_000, "DEGRADED", ["sin"])] }));
    expect(p.rounds.map((r) => r.look)).toEqual(["none", "none"]);
    expect(p.incident).toEqual({ status: "none", text: "Only Singapore failed. The round is Degraded, so no incident opens." });
    expect(p.channels[0]).toMatchObject({ status: "idle", label: "not needed" });
  });

  const inc = { id: "i1", status: "OPEN", openedAt: isoAt(T - 8000), resolvedAt: null, summary: "Down in all 3 regions with HTTP_5XX." };
  const down = { id: "f1", event: "DOWN" as const, status: "DELIVERED", createdAt: isoAt(T - 8000), deliveredAt: isoAt(T - 6800), summary: "Down" };
  const open = demoState({ ...since, rounds: [demoRound(T - 10_000, "DOWN", ALL), demoRound(T - 20_000, "DOWN", ALL)], incident: inc, feed: [down] });

  it("an open incident: both rounds, its summary, and the message in the feed", () => {
    const p = demoPath(open);
    expect(p.rounds.map((r) => r.time)).toEqual(["11:59:40", "11:59:50"]);
    expect(p.incident).toEqual({ status: "open", text: inc.summary });
    expect(p.channels[0]).toMatchObject({ name: "Demo feed", status: "delivered", label: "delivered in 1.2 s" });
  });

  it("a message that was not sent says so, with the reason", () => {
    const p = demoPath({ ...open, feed: [{ ...down, status: "SKIPPED", skipReason: "demo feed off", deliveredAt: null }] });
    expect(p.channels[0]).toMatchObject({ status: "idle", label: "not sent", note: "The demo's Discord channel is switched off." });
  });

  it("a message from an earlier incident is not this one's", () => {
    const p = demoPath({ ...open, feed: [{ ...down, createdAt: isoAt(T - 600_000) }] });
    expect(p.channels[0]).toMatchObject({ status: "waiting", label: "queued" });
  });

  it("keeps the rounds it saw once the API no longer sends them", () => {
    const seen = {};
    demoPath(open, seen);
    const later = { ...open, rounds: [demoRound(T + 80_000, "DOWN", ALL)] };
    expect(demoPath(later, seen).rounds.map((r) => r.time)).toEqual(["11:59:40", "11:59:50"]);
    expect(demoPath(later).rounds.map((r) => [r.time, r.look])).toEqual([["earlier", "fail"], ["earlier", "fail"]]);
  });

  it("a recovered incident: the good rounds and the Recovered message", () => {
    const p = demoPath({
      ...open,
      incident: { ...inc, status: "RESOLVED", resolvedAt: isoAt(T + 22_000) },
      rounds: [demoRound(T + 20_000, "UP"), demoRound(T + 10_000, "UP"), demoRound(T, "DOWN", ALL)],
      feed: [{ ...down, id: "f2", event: "RECOVERED", createdAt: isoAt(T + 22_000), deliveredAt: isoAt(T + 23_000) }, down],
    });
    expect(p.rounds.map((r) => [r.label, r.time, r.look])).toEqual([["First good round", "12:00:10", "ok"], ["Second in a row", "12:00:20", "ok"]]);
    expect(p.incident).toEqual({ status: "resolved", text: "Recovered after 30 s." });
    expect(p.channels[0]).toMatchObject({ message: "f2", label: "delivered in 1 s", recovered: true });
    expect(p.caption).toBe("Recovered message");
  });
});

describe("landing exhibit", () => {
  it("off screen it shows the finished example, labelled as one", () => {
    const { container } = render(
      <MotionProvider>
        <AlertPathExhibit />
      </MotionProvider>,
    );
    expect(screen.getByText("Example alert")).toBeInTheDocument();
    expect(looks(container)).toEqual(["fail", "fail"]);
    expect(container.querySelector("[data-incident]")).toHaveAttribute("data-incident", "open");
    const states = [...container.querySelectorAll<HTMLElement>("[data-channel]")].map((c) => c.dataset.channel);
    expect(states).toEqual(["delivered", "delivered", "delivered", "delivered"]);
    expect(container).toHaveTextContent("delivered on try 2");
  });

  it("on screen it runs the story: quiet, a refused webhook, its retry, and it stops when paused", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private cb: IntersectionObserverCallback) {}
      observe(el: Element) {
        this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
    });
    const { container } = render(
      <MotionProvider>
        <AlertPathExhibit />
        <MotionToggle />
      </MotionProvider>,
    );
    const to = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    await to(100);
    expect(container.querySelector("[data-incident]")).toHaveAttribute("data-incident", "none");
    await to(6900);
    expect(container.querySelectorAll('[data-channel="failed"]')).toHaveLength(1);
    expect(container).toHaveTextContent("503, next try in 5 s");
    await to(4000);
    expect(container.querySelectorAll('[data-channel="delivered"]')).toHaveLength(4);
    await to(5000);
    expect(container.querySelector("[data-incident]")).toHaveAttribute("data-incident", "resolved");
    act(() => screen.getByRole("button", { name: "Pause motion" }).click());
    await to(30_000);
    expect(container.querySelector("[data-incident]")).toHaveAttribute("data-incident", "open");
  });
});
