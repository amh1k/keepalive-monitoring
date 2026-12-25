import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hero } from "../../src/landing/HeroRound";
import { ALL_ON, countRound, makeRound, NO_STREAK, type Off } from "../../src/landing/heroSim";
import { MotionProvider } from "../../src/landing/motion";

const off = (...ids: (keyof Off)[]): Off => ({ ...ALL_ON, ...Object.fromEntries(ids.map((id) => [id, true])) });

describe("the simulated round follows the product's rules", () => {
  it.each([
    [[], "UP", "All three cities reached it, in 96 to 243 ms."],
    [["SIN"], "DEGRADED", "Singapore can't reach it. Frankfurt and Virginia can, so the round is Degraded."],
    [["FRA"], "DEGRADED", "Frankfurt can't reach it. Virginia and Singapore can, so the round is Degraded."],
    [["FRA", "SIN"], "DOWN", "Frankfurt and Singapore can't reach it. Two of three failed, so the round is Down."],
    [["FRA", "IAD", "SIN"], "DOWN", "None of the three cities can reach it."],
    [["SRV"], "DOWN", "All three cities got HTTP 503."],
    [["SRV", "SIN"], "DOWN", "The check failed in all three cities."],
  ] as [(keyof Off)[], string, string][])("%j is %s", (ids, verdict, text) => {
    expect(makeRound(off(...ids))).toMatchObject({ verdict, text });
  });

  it("an alert takes two failed rounds in a row, and a recovery two good ones", () => {
    let streak = NO_STREAK;
    const say = (v: "UP" | "DEGRADED" | "DOWN") => {
      const r = countRound(streak, v);
      streak = r.streak;
      return r.note;
    };
    expect(say("DOWN")).toBe("One failed round. A second in a row sends an alert.");
    expect(say("DEGRADED")).toBe("No alert is sent.");
    expect(say("DOWN")).toBe("One failed round. A second in a row sends an alert.");
    expect(say("DOWN")).toBe("Two failed rounds in a row. An alert is sent.");
    expect(say("DOWN")).toBe("Still down. The alert has already been sent.");
    expect(say("DEGRADED")).toBe("One round without a Down result. A second in a row resolves the incident.");
    expect(say("DOWN")).toBe("Still down. The alert has already been sent.");
    expect(say("UP")).toBe("One round without a Down result. A second in a row resolves the incident.");
    expect(say("UP")).toBe("Two in a row. A recovery message is sent.");
    expect(say("UP")).toBe("No alert is sent.");
  });
});

const show = () =>
  render(
    <MotionProvider>
      <Hero>
        <h1>Intro</h1>
      </Hero>
    </MotionProvider>,
  );
const plug = (city: string) => screen.getByRole("switch", { name: `${city} connected` });
const verdict = (c: HTMLElement) => c.querySelector("[data-verdict]")?.textContent;
const lane = (c: HTMLElement, id: string) => c.querySelector(`[data-lane="${id}"]`);
const pin = (c: HTMLElement, id: string) => c.querySelector(`[data-pin="${id}"]`);
const said = () => screen.getByRole("status").textContent;

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe("unplugging a city with motion paused shows the finished round at once", () => {
  beforeEach(() => localStorage.setItem("ka-paused", "1"));

  it("says it is a simulation and starts with Singapore unplugged", () => {
    const { container } = show();
    expect(screen.getByRole("region", { name: /^Example check round/ })).toBeInTheDocument();
    expect(screen.getByText("This is a simulation. No real site is checked.")).toBeInTheDocument();
    expect(plug("Singapore")).not.toBeChecked();
    expect(plug("Frankfurt")).toBeChecked();
    expect(verdict(container)).toBe("Degraded");
    expect(said()).toBe("");
  });

  it("two unplugged is Down, none is Up, one is Degraded", () => {
    const { container } = show();
    fireEvent.click(plug("Frankfurt"));
    expect(plug("Frankfurt")).not.toBeChecked();
    expect(lane(container, "FRA")).toHaveTextContent("timed out");
    expect(pin(container, "FRA")).toHaveClass("bad");
    expect(container.querySelector('[data-slot="FRA"]')).toHaveClass("fail");
    expect(verdict(container)).toBe("Down");
    expect(screen.getByText("Two rounds like this in a row send an alert.")).toBeInTheDocument();
    expect(said()).toMatch(/^Down\. Frankfurt and Singapore can't reach it\..* in a row send an alert\.$/);

    fireEvent.click(plug("Virginia"));
    expect(verdict(container)).toBe("Down");

    for (const c of ["Frankfurt", "Virginia", "Singapore"]) fireEvent.click(plug(c));
    expect(lane(container, "FRA")).toHaveTextContent("182 ms");
    expect(pin(container, "FRA")).toHaveClass("ok");
    expect(verdict(container)).toBe("Up");
    expect(said()).toMatch(/^Up\. /);

    fireEvent.click(plug("Virginia"));
    expect(verdict(container)).toBe("Degraded");
    expect(said()).toMatch(/^Degraded\. Virginia can't reach it\..*the round is Degraded/);
  });

  it("a failing server is Down from every city", () => {
    const { container } = show();
    fireEvent.click(plug("Singapore"));
    fireEvent.click(screen.getByRole("switch", { name: "Your server working" }));
    expect(lane(container, "IAD")).toHaveTextContent("HTTP 503");
    expect(pin(container, "TGT")).toHaveClass("bad");
    expect(verdict(container)).toBe("Down");
  });
});

describe("the running round", () => {
  const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame", "performance"],
    });
    class Visible {
      constructor(private cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", Visible);
  });

  it("plays on its own without announcing anything", () => {
    const { container } = show();
    const seen = new Set<string | undefined>();
    for (let i = 0; i < 120; i++) {
      pass(250);
      seen.add(verdict(container) ?? undefined);
      expect(said()).toBe("");
    }
    expect(seen).toEqual(new Set(["Degraded", "Down", "Up"]));
  });

  it("a press restarts the round, and its verdict is announced once", () => {
    const { container } = show();
    pass(1200);
    expect(lane(container, "IAD")).toHaveTextContent("ms");
    fireEvent.click(plug("Frankfurt"));
    pass(50);
    expect(container.querySelector('[data-lane="IAD"] [data-res]')).toHaveTextContent("");
    expect(said()).toBe("");
    pass(2600);
    expect(verdict(container)).toBe("Down");
    const first = said();
    expect(first).toMatch(/^Down\. .* A second in a row sends an alert\.$/);

    pass(6000);
    expect(screen.getByText("Two failed rounds in a row. An alert is sent.")).toBeInTheDocument();
    expect(said()).toBe(first);
    pass(20_000);
    expect(verdict(container)).toBe("Down");
    expect(said()).toBe(first);
  });

  it("two quick presses end in one verdict, for the last setting", () => {
    const { container } = show();
    pass(300);
    fireEvent.click(plug("Frankfurt"));
    pass(200);
    fireEvent.click(plug("Frankfurt"));
    pass(200);
    fireEvent.click(plug("Singapore"));
    pass(3000);
    expect(verdict(container)).toBe("Up");
    expect(said()).toMatch(/^Up\. /);
  });

  it("the example leaves the switches alone while one of them has the focus", () => {
    show();
    pass(300);
    act(() => plug("Virginia").focus());
    for (let i = 0; i < 40; i++) {
      pass(500);
      expect(plug("Singapore")).not.toBeChecked();
      expect(plug("Virginia")).toBeChecked();
    }
  });

  it("leaves no timer or frame behind", () => {
    const { unmount } = show();
    pass(1500);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
