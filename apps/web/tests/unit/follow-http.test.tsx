import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BreakId } from "../../src/follow/breaks";
import { laneOf } from "../../src/follow/round";
import { SAMPLE } from "../../src/follow/sample";
import { Body } from "../../src/follow/scenes/Body";
import { arrivals, MIB, trips } from "../../src/follow/scenes/flight";
import { Request } from "../../src/follow/scenes/Request";
import type { SceneProps } from "../../src/follow/scenes/scene";

function show(Scene: ComponentType<SceneProps>, broken: BreakId | null = null, moving = false) {
  const onDone = vi.fn();
  render(<Scene subject={SAMPLE} lane={laneOf(SAMPLE, "fra")} city={(c) => c} host="kalive.dev" moving={moving} broken={broken} onDone={onDone} />);
  return onDone;
}
const pick = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const slide = (name: RegExp, value: number) => fireEvent.change(screen.getByRole("slider", { name }), { target: { value } });

describe("the request drawing", () => {
  afterEach(() => void vi.useRealTimers());

  it("moves the first byte with distance and work, and keeps the measured sum apart", () => {
    const onDone = show(Request);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(screen.getByText("95 ms measured")).toBeInTheDocument();
    slide(/^Server work/, 0);
    slide(/^On to/, 100);
    expect(screen.getByText("120 ms")).toBeInTheDocument();
    expect(screen.getByText(/would still take 120 ms/)).toBeInTheDocument();
    pick("Direct");
    expect(screen.getByText("120 ms", { selector: "div > b" })).toBeInTheDocument();
  });

  it("calls onDone once after playing", () => {
    vi.useFakeTimers();
    const onDone = show(Request, null, true);
    expect(onDone).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(10_000));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("shows the same request in both forms", () => {
    show(Request);
    pick("The request");
    const lines = () => within(screen.getByRole("group", { name: /line by line/ })).getAllByRole("button").map((b) => b.textContent);
    expect(lines()).toContain(":authority kalive.dev");
    pick(/^Flags/);
    expect(screen.getByText(/END_STREAM: no body follows/)).toBeInTheDocument();
    pick("HTTP/1.1");
    expect(lines()).toEqual(["GET / HTTP/1.1", "Host: kalive.dev", `User-Agent: KeepaliveBot/2 (+${location.origin}/bot)`, "X-Keepalive-Region: fra", "Accept-Encoding: gzip", "Connection: close"]);
  });

  it("says what each status means for the check", () => {
    show(Request);
    pick("The status");
    expect(screen.getByText(/^Passes/)).toBeInTheDocument();
    pick("404");
    expect(screen.getByText("HTTP_4XX")).toBeInTheDocument();
    pick("503");
    expect(screen.getByText("HTTP_5XX")).toBeInTheDocument();
  });

  it("shows no first byte when the server never answers", () => {
    show(Request, "slow-answer");
    expect(screen.getByText("TIMEOUT_TTFB")).toBeInTheDocument();
    expect(screen.getByText("Limit, 10 s")).toBeInTheDocument();
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("completes the drawing for a 500 and names its class", () => {
    show(Request, "status-500");
    expect(screen.getByText("HTTP_5XX")).toBeInTheDocument();
    expect(screen.queryByText(/ms measured/)).toBeNull();
  });
});

describe("the body drawing", () => {
  it("doubles the packets of each trip from 10", () => {
    expect(trips(2_000)).toEqual([2]);
    expect(trips(14_600)).toEqual([10]);
    expect(trips(14_601)).toEqual([10, 1]);
    expect(trips(100_000)).toEqual([10, 20, 39]);
    expect(trips(MIB)).toEqual([10, 20, 40, 80, 160, 320, 89]);
  });

  it("is complete without motion, and changes at once with the size", () => {
    const onDone = show(Body);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/685 packets and 7 trips/)).toBeInTheDocument();
    pick("2 KB");
    expect(screen.getByText(/needs no trip of its own/)).toBeInTheDocument();
    pick("100 KB");
    pick("Trip 2, 20 packets");
    expect(screen.getByText(/slow start/)).toBeInTheDocument();
  });

  it("stops in the third trip with a status of 200", () => {
    show(Body, "cut-body");
    expect(screen.getByText("TIMEOUT_BODY")).toBeInTheDocument();
    expect(screen.getByText(/^Status 200/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Trip 4, not reached" })).toBeDisabled();
  });

  it("sends a lost packet again and hands everything on in order", () => {
    for (let lost = 1; lost <= 8; lost++) {
      const list = arrivals(lost);
      expect(list.map((a) => a.packet).sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(list.at(-1)).toEqual({ packet: lost, again: true, next: 9 });
    }
    show(Body);
    pick("Lost packets");
    expect(screen.getByText(/After three repeats/)).toBeInTheDocument();
    pick("Lose packet 8");
    expect(screen.getByText(/when its timer runs out/)).toBeInTheDocument();
  });

  it("says what is read, searched and kept", () => {
    show(Body);
    pick("What is read");
    pick(/^First 512 bytes/);
    expect(screen.getByText(/Only when the status fails the check/)).toBeInTheDocument();
  });
});
