import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BreakId } from "../../src/follow/breaks";
import { laneOf } from "../../src/follow/round";
import { SAMPLE } from "../../src/follow/sample";
import { Tls } from "../../src/follow/scenes/Tls";
import { handshake, power } from "../../src/follow/scenes/tls";

function show(o: { broken?: BreakId; moving?: boolean; host?: string } = {}) {
  const onDone = vi.fn();
  render(<Tls subject={SAMPLE} lane={laneOf(SAMPLE, "fra")} city={(c) => c} host={o.host ?? "kalive.dev"} moving={o.moving ?? false} broken={o.broken ?? null} onDone={onDone} />);
  return onDone;
}
const pick = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const messages = () => within(screen.getByRole("group", { name: /^The handshake/ })).getAllByRole("button");

describe("the TLS drawing", () => {
  afterEach(() => void vi.useRealTimers());

  it("is complete without motion and explains a message and a field", () => {
    const onDone = show();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(messages()).toHaveLength(8);
    pick(/^CertificateVerify/);
    expect(screen.getByText(/also has the private key/)).toBeInTheDocument();
    pick(/^ClientHello/);
    pick("Server name");
    expect(screen.getByText(/Called SNI/)).toBeInTheDocument();
  });

  it("closes everything after ServerHello for someone on the way, and nothing before", () => {
    show();
    pick("Read on the way");
    const closed = messages().map((m) => m.querySelector("[data-closed]") !== null);
    expect(closed).toEqual([false, false, true, true, true, true, true, true]);
  });

  it("plays once and then reports that it is done", () => {
    vi.useFakeTimers();
    const onDone = show({ moving: true });
    for (const m of handshake("kalive.dev", "")) {
      expect(onDone).not.toHaveBeenCalled();
      act(() => void vi.advanceTimersByTime(m.ms));
    }
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("stops at an expired certificate, with its class and no request", () => {
    show({ broken: "expired-cert" });
    expect(messages().map((m) => m.getAttribute("aria-label")!.split(",")[0])).toEqual(["ClientHello", "ServerHello", "EncryptedExtensions", "Certificate", "Alert"]);
    expect(screen.getByText("TLS_EXPIRED")).toBeInTheDocument();
    expect(screen.getByText(/No request is sent/)).toBeInTheDocument();
  });

  it("gives each failed certificate check the class the probe records", () => {
    show();
    pick("Certificate");
    pick("Fails");
    for (const [check, name] of [[/^Is it valid/, "TLS_EXPIRED"], [/^Is it for/, "TLS_HOSTNAME"], [/^Is the signer/, "TLS_UNTRUSTED"]] as const) {
      pick(check);
      expect(screen.getByText(name)).toBeInTheDocument();
    }
  });

  it("reaches the same secret from both sides, whatever the two secret numbers are", () => {
    for (let a = 2; a <= 20; a++) for (let b = 2; b <= 20; b++) expect(power(power(5, b), a)).toBe(power(power(5, a), b));
  });

  it("sends no server name for an address", () => {
    show({ host: "203.0.113.7" });
    pick("Server name");
    expect(screen.getByText(/no name is sent/)).toBeInTheDocument();
  });
});
