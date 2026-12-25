import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { features } from "../../src/features";
import { BotRequest } from "../../src/landing/BotRequest";
import { CertCountdown } from "../../src/landing/CertCountdown";
import { Hero } from "../../src/landing/HeroRound";
import { KeywordScan } from "../../src/landing/KeywordScan";
import { LiveStream } from "../../src/landing/LiveStream";
import { MotionProvider, MotionToggle } from "../../src/landing/motion";
import { RequestAnatomy } from "../../src/landing/RequestAnatomy";
import { VoteTape } from "../../src/landing/VoteTape";

const inMotion = (ui: ReactNode) =>
  render(
    <MotionProvider>
      {ui}
      <MotionToggle />
    </MotionProvider>,
  );

/** An IntersectionObserver that reports every element as on screen. */
function everythingVisible() {
  class Visible {
    constructor(private cb: IntersectionObserverCallback) {}
    observe(el: Element) {
      this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    disconnect() {}
    unobserve() {}
  }
  vi.stubGlobal("IntersectionObserver", Visible);
}

/** Lays every element out `px` wide: the tape fits one column per 13 px without a stylesheet. */
const laidOut = (px: number) =>
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: px } as DOMRect);

const WARNS = "Keepalive warns you 14 days before a certificate expires, and again at 3 days and 1 day.";

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe("exhibits show their still frame off screen", () => {
  it("hero round: the degraded round, finished", () => {
    const { container } = inMotion(
      <Hero>
        <h1>Intro</h1>
      </Hero>,
    );
    expect(screen.getByRole("heading", { name: "Intro" })).toBeInTheDocument();
    expect(container.querySelector('[data-lane="SIN"]')).toHaveTextContent("timed out");
    expect(container.querySelector('[data-lane="FRA"]')).toHaveTextContent("182 ms");
    expect(container.querySelector("[data-verdict]")).toHaveTextContent("Degraded");
    expect(container.querySelector('[data-slot="SIN"]')).toHaveClass("fail");
    expect(container.querySelector('[data-slot="SIN"]')).toHaveTextContent("Singapore");
    expect(container.querySelectorAll("[data-pin]")).toHaveLength(4);
  });

  it("vote tape: several alerts for one city, one for Keepalive", () => {
    laidOut(23 * 13);
    const { container } = inMotion(<VoteTape />);
    expect(Number(container.querySelector('[data-n="alone"]')?.textContent)).toBeGreaterThanOrEqual(3);
    expect(container.querySelector('[data-n="ka"]')).toHaveTextContent("1");
    expect(screen.getByText("alert from Keepalive")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-row]")).toHaveLength(6);
  });

  it("request anatomy: Singapore's slow DNS, and the tabs switch city", () => {
    inMotion(<RequestAnatomy />);
    expect(screen.getByRole("button", { name: "Singapore" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/DNS took 212 ms/)).toBeInTheDocument();
    expect(screen.getByText("Example times. The animation runs slower than a real request.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Virginia" }));
    expect(screen.getByRole("button", { name: "Virginia" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/96 ms from start to finish/)).toBeInTheDocument();
  });

  it("the landing page describes the warning", () => {
    const { container } = inMotion(<CertCountdown />);
    expect(container.querySelector("[data-days]")).toHaveTextContent("12");
    expect(container.querySelector("[data-msg]")).toHaveTextContent(WARNS);
    expect(container).not.toHaveTextContent(/coming soon|for now/i);
  });

  it("certificate, switched off: the warning is marked as coming soon", () => {
    vi.spyOn(features, "certificates", "get").mockReturnValue(false);
    const { container } = inMotion(<CertCountdown />);
    expect(container.querySelector("[data-days]")).toHaveTextContent("12");
    expect(container.querySelector("[data-soon]")).toHaveTextContent("Coming soon");
    expect(container.querySelector("[data-msg]")).toHaveTextContent("Coming soon: a warning");
    expect(screen.getByText("For now, an expired certificate fails the check and is shown as the incident's cause.")).toBeInTheDocument();
  });

  it("keyword check: the keyword is missing", () => {
    inMotion(<KeywordScan />);
    expect(screen.getByText("200 OK, but “Add to cart” is missing. The check fails.")).toBeInTheDocument();
  });

  it("live stream: a full list of rounds", () => {
    const { container } = inMotion(<LiveStream />);
    expect(container.querySelector("[data-inner]")?.children).toHaveLength(8);
    expect(screen.getAllByText("shop.example.com").length).toBeGreaterThan(0);
    expect(screen.getByText("Connected")).toBeInTheDocument();
    for (const city of ["Frankfurt", "Virginia", "Singapore"]) expect(screen.getByText(city)).toBeInTheDocument();
  });

  it("bot request: the whole request from Singapore", () => {
    const { container } = inMotion(<BotRequest />);
    const term = container.querySelector("[data-term]");
    expect(term).toHaveTextContent(`User-Agent: KeepaliveBot/2 (+${window.location.origin}/bot)`);
    expect(term).toHaveTextContent("X-Keepalive-Region: sin");
    expect(container.querySelector('[data-code="sin"]')).toHaveClass("on");
  });
});

describe("motion", () => {
  // 15 columns fit at 320 px, 23 at 390 px and 78 at 1440 px.
  it.each([15, 23, 40, 60, 78])("vote tape: one city alone always alerts clearly more than Keepalive, %i columns", (columns) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    everythingVisible();
    laidOut(columns * 13);
    const { container } = inMotion(<VoteTape />);
    const n = (k: string) => Number(container.querySelector(`[data-n="${k}"]`)?.textContent);
    const seen = new Set<number>();
    // 300 ms to start, then 450 ms per round: more than one whole loop of 160 rounds.
    act(() => void vi.advanceTimersByTime(300));
    for (let i = 0; i < 170; i++) {
      seen.add(n("ka"));
      if (n("ka") > 0) expect(n("alone")).toBeGreaterThanOrEqual(n("ka") + 2);
      act(() => void vi.advanceTimersByTime(450));
    }
    expect(seen).toEqual(new Set([0, 1]));
  });

  it.each([
    { on: true, says: /^Keepalive warns you 14 days/, texts: 2 },
    { on: false, says: /^Coming soon: /, texts: 3 },
  ])("certificate: every moment of the loop is true with the switch on: $on", ({ on, says, texts }) => {
    vi.spyOn(features, "certificates", "get").mockReturnValue(on);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    everythingVisible();
    const { container } = inMotion(<CertCountdown />);
    const said = new Set<string>();
    for (let i = 0; i < 400; i++) {
      said.add(container.querySelector("[data-msg]")?.textContent ?? "");
      act(() => void vi.advanceTimersByTime(55));
    }
    expect(said.size).toBeGreaterThanOrEqual(texts);
    for (const text of said) if (/warn|flag|alert/i.test(text)) expect(text).toMatch(says);
  });

  it("runs on screen, and pausing shows the still frame", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    everythingVisible();
    const { container } = inMotion(<CertCountdown />);
    const days = () => container.querySelector("[data-days]");
    expect(days()).toHaveTextContent("90");
    act(() => void vi.advanceTimersByTime(55 * 3));
    expect(days()).toHaveTextContent("87");

    fireEvent.click(screen.getByRole("button", { name: "Pause motion" }));
    expect(days()).toHaveTextContent("12");
    expect(screen.getByRole("button", { name: "Play motion" })).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("ka-paused")).toBe("1");
    act(() => void vi.advanceTimersByTime(5000));
    expect(days()).toHaveTextContent("12");

    fireEvent.click(screen.getByRole("button", { name: "Play motion" }));
    expect(days()).toHaveTextContent("90");
    expect(localStorage.getItem("ka-paused")).toBe("0");
  });

  it("starts paused when the user prefers reduced motion", () => {
    everythingVisible();
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q }));
    const { container } = inMotion(<CertCountdown />);
    expect(screen.getByRole("button", { name: "Play motion" })).toBeInTheDocument();
    expect(container.querySelector("[data-days]")).toHaveTextContent("12");
  });

  it("remembers a pause across visits", () => {
    everythingVisible();
    localStorage.setItem("ka-paused", "1");
    const { container } = inMotion(<BotRequest />);
    expect(screen.getByRole("button", { name: "Play motion" })).toBeInTheDocument();
    expect(container.querySelector("[data-term]")).toHaveTextContent("X-Keepalive-Region: sin");
  });
});
