import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { laneOf } from "../../src/follow/round";
import { Dns } from "../../src/follow/scenes/Dns";
import { addressBytes, dnsAnswer, dnsQuery, encodeName, hex } from "../../src/follow/scenes/packets";
import type { SceneProps } from "../../src/follow/scenes/scene";
import { SAMPLE } from "../../src/follow/sample";

const props = (over: Partial<SceneProps> = {}): SceneProps => ({
  subject: SAMPLE,
  lane: laneOf(SAMPLE, "fra"),
  city: (c) => c,
  host: "kalive.dev",
  moving: false,
  broken: null,
  onDone: () => {},
  ...over,
});
const bytes = (parts: { bytes: number[] }[]) => parts.flatMap((p) => p.bytes).map(hex).join(" ");
const lookup = () => within(screen.getByRole("group", { name: /The lookup of/ }));

describe("DNS bytes", () => {
  it("sends a name as lengths and letters, with a zero at the end", () => {
    expect(encodeName("kalive.dev").map(hex).join(" ")).toBe("06 6b 61 6c 69 76 65 03 64 65 76 00");
    expect(encodeName("KALIVE.dev.")).toEqual(encodeName("kalive.dev"));
    expect(encodeName("bücher.example")).toEqual(encodeName("xn--bcher-kva.example"));
  });

  it("writes the probe's query and the resolver's answer", () => {
    const question = "06 6b 61 6c 69 76 65 03 64 65 76 00 00 01 00 01";
    const opt = "00 00 29 04 d0 00 00 00 00 00 00";
    expect(bytes(dnsQuery("kalive.dev", "A"))).toBe(`4b 41 01 00 00 01 00 00 00 00 00 01 ${question} ${opt}`);
    expect(bytes(dnsAnswer("kalive.dev", ["104.21.50.87"], 300))).toBe(`4b 41 81 80 00 01 00 01 00 00 00 01 ${question} c0 0c 00 01 00 01 00 00 01 2c 00 04 68 15 32 57 ${opt}`);
  });

  it("writes out a shortened IPv6 address", () => {
    expect(addressBytes("2606:4700:3030::6815:3257").map(hex).join("")).toBe("26064700303000000000000068153257");
    expect(addressBytes("::1").map(hex).join("")).toBe(`${"0".repeat(31)}1`);
  });
});

describe("the DNS drawing", () => {
  it("is complete without movement", () => {
    const onDone = vi.fn();
    render(<Dns {...props({ onDone })} />);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(lookup().getAllByRole("button")).toHaveLength(8);
    expect(screen.getByText("3 trips there and back")).toBeInTheDocument();
    expect(screen.getByText(/checks every address/)).toBeInTheDocument();
  });

  it("explains a message and a field that is picked", () => {
    render(<Dns {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask the .dev servers" }));
    expect(screen.getByText(/called a referral/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^TTL/ }));
    expect(screen.getByText(/Time to live, in seconds/)).toBeInTheDocument();
  });

  it("asks nobody while the answer is stored, and everybody once it has expired", () => {
    render(<Dns {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "Answer stored" }));
    expect(lookup().getAllByRole("button")).toHaveLength(2);
    expect(screen.getByText("212 s left")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("slider"), { target: { value: "320" } });
    expect(lookup().getAllByRole("button")).toHaveLength(8);
    expect(screen.getByText(/^Expired/)).toBeInTheDocument();
  });

  it("ends a wrong name at the domain's name server", () => {
    render(<Dns {...props({ broken: "wrong-name" })} />);
    expect(screen.getAllByRole("button", { name: "NXDOMAIN" })).toHaveLength(2);
    expect(screen.getAllByText("DNS_NXDOMAIN").length).toBeGreaterThan(0);
    expect(screen.queryByText("104.21.50.87")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Answer stored" })).not.toBeInTheDocument();
  });

  it("states nothing about another site that isn't known", () => {
    const { container } = render(<Dns {...props({ host: "status.example.org" })} />);
    expect(container).toHaveTextContent("Name servers and TTL are example values");
    expect(container).not.toHaveTextContent(/lamar|cloudflare/);
  });

  it("looks up an example when the target is an address", () => {
    const { container } = render(<Dns {...props({ host: "2001:4860:4860::8888" })} />);
    expect(container).toHaveTextContent("This target is an address and needs no lookup");
  });
});

describe("the DNS drawing in motion", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("plays once in 8 to 16 seconds", () => {
    const onDone = vi.fn();
    render(<Dns {...props({ moving: true, onDone })} />);
    for (let i = 0; i < 7; i++) act(() => void vi.advanceTimersByTime(1350));
    expect(onDone).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1350));
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
