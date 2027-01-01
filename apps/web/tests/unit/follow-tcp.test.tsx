import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { laneOf } from "../../src/follow/round";
import { SAMPLE } from "../../src/follow/sample";
import { checksum, greatCircle, ipFields, ipv4Bytes, maxReach, minTrip, synTimes, tcpFields, TLS_FIELDS } from "../../src/follow/scenes/packets";
import type { SceneProps } from "../../src/follow/scenes/scene";
import { Tcp } from "../../src/follow/scenes/Tcp";

const props = (over: Partial<SceneProps> = {}): SceneProps => ({
  subject: SAMPLE,
  lane: laneOf(SAMPLE, "fra"),
  city: (c) => (c === "fra" ? "Frankfurt" : c),
  host: "kalive.dev",
  moving: false,
  broken: null,
  onDone: () => {},
  ...over,
});
const messages = () => within(screen.getByRole("group", { name: "The TCP handshake" })).getAllByRole("button");
const open = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("TCP/IP values", () => {
  it("has headers of the right size and a valid IP checksum", () => {
    const bits = (f: { bits: number }[]) => f.reduce((n, x) => n + x.bits, 0);
    expect(bits(ipFields(162, "104.21.50.87", false))).toBe(160);
    expect(bits(tcpFields(443))).toBe(160);
    expect(bits(TLS_FIELDS)).toBe(40);
    expect(checksum(ipv4Bytes(162, 64, "104.21.50.87"))).toBe(0);
  });

  it("repeats a SYN with doubling waits, or once a second at first", () => {
    expect(synTimes(10)).toEqual([0, 1, 3, 7]);
    expect(synTimes(40)).toEqual([0, 1, 3, 7, 15, 31]);
    expect(synTimes(12, true)).toEqual([0, 1, 2, 3, 4, 5, 7, 11]);
  });

  it("works out distances and the shortest trips", () => {
    expect(greatCircle("fra", "iad")).toBeGreaterThan(6400);
    expect(greatCircle("fra", "iad")).toBeLessThan(6700);
    expect(greatCircle("fra", "sin")).toBeGreaterThan(10_100);
    expect(greatCircle("fra", "sin")).toBeLessThan(10_500);
    expect(minTrip(1000)).toBe(10);
    expect(maxReach(20)).toBe(2000);
  });
});

describe("the TCP/IP drawing", () => {
  it("is complete without movement and explains a picked message", () => {
    const onDone = vi.fn();
    render(<Tcp {...props({ onDone })} />);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(messages()).toHaveLength(4);
    open("SYN, ACK");
    expect(screen.getByText("5,000", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText("1,001", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText(/That is one trip/)).toBeInTheDocument();
  });

  it("stops at the reset of a closed port", () => {
    render(<Tcp {...props({ broken: "closed-port" })} />);
    expect(messages()).toHaveLength(2);
    expect(screen.getByText("TCP_REFUSED")).toBeInTheDocument();
  });

  it("repeats the SYN until the time limit when packets are dropped", () => {
    render(<Tcp {...props({ broken: "silent-port" })} />);
    expect(messages()).toHaveLength(synTimes(SAMPLE.monitor.timeoutMs / 1000).length);
    expect(screen.queryByText("SYN, ACK")).not.toBeInTheDocument();
    expect(screen.getByText("TCP_TIMEOUT")).toBeInTheDocument();
  });

  it("closes and opens the layers of the packet", () => {
    render(<Tcp {...props()} />);
    open("The packet");
    expect(screen.getByRole("button", { name: "Open a layer" })).toBeDisabled();
    for (let i = 0; i < 3; i++) open("Close a layer");
    expect(screen.getByRole("button", { name: "Close a layer" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "TCP, 142 bytes" })).toBeDisabled();
    open("IP, 162 bytes");
    expect(screen.getByRole("button", { name: "TCP, 142 bytes" })).toBeEnabled();
    open("TTL: 64");
    expect(screen.getByText(/Every router lowers it by one/)).toBeInTheDocument();
  });

  it("hides the request from anyone on the way", () => {
    render(<Tcp {...props()} />);
    open("The packet");
    open("Seen on the way");
    expect(screen.getByRole("button", { name: /HTTP.*not readable on the way/ })).toBeInTheDocument();
    expect(screen.queryByText("GET / from kalive.dev")).not.toBeInTheDocument();
  });

  it("drops a packet when its TTL reaches zero", () => {
    render(<Tcp {...props()} />);
    open("The way");
    expect(screen.getByRole("button", { name: "Router 4, TTL 60" })).toBeInTheDocument();
    open("Start with TTL 3");
    expect(screen.getByRole("button", { name: "Router 3, TTL 0" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Router 4" })).toBeInTheDocument();
    expect(screen.getByText(/drops the packet/)).toBeInTheDocument();
  });

  it("names Cloudflare only for the recorded round", () => {
    const { container, unmount } = render(<Tcp {...props()} />);
    open("The way");
    expect(container).toHaveTextContent("Frankfurt connected in 20 ms");
    expect(container).toHaveTextContent("anycast");
    unmount();
    const own = render(<Tcp {...props({ subject: { ...SAMPLE, kind: "own" } })} />);
    open("The way");
    expect(own.container).not.toHaveTextContent("Cloudflare");
  });
});
