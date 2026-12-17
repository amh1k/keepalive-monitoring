import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    expect(container.querySelectorAll("[data-pin]")).toHaveLength(4);
  });

  it("vote tape: one alert each around the outage", () => {
    const { container } = inMotion(<VoteTape />);
    expect(container.querySelector('[data-n="alone"]')).toHaveTextContent("1");
    expect(container.querySelector('[data-n="ka"]')).toHaveTextContent("1");
    expect(screen.getByText("alert from Keepalive")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-row]")).toHaveLength(6);
  });

  it("request anatomy: Singapore's slow DNS, and the tabs switch city", () => {
    inMotion(<RequestAnatomy />);
    expect(screen.getByRole("button", { name: "Singapore" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/DNS took 212 ms/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Virginia" }));
    expect(screen.getByRole("button", { name: "Virginia" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/96 ms from start to finish/)).toBeInTheDocument();
  });

  it("certificate: inside the warning window", () => {
    const { container } = inMotion(<CertCountdown />);
    expect(container.querySelector("[data-days]")).toHaveTextContent("12");
    expect(screen.getByText(/Inside the 14-day warning window/)).toBeInTheDocument();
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
  });

  it("bot request: the whole request from Singapore", () => {
    const { container } = inMotion(<BotRequest />);
    const term = container.querySelector("[data-term]");
    expect(term).toHaveTextContent("User-Agent: KeepaliveBot/2 (+https://keepalive.example/bot)");
    expect(term).toHaveTextContent("X-Keepalive-Region: sin");
    expect(container.querySelector('[data-code="sin"]')).toHaveClass("on");
  });
});

describe("motion", () => {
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
