import { describe, expect, it } from "vitest";
import { demoRefetchInterval, expectedSteps, observe, PANEL_MODES, SCENARIO_WINDOW_MS, type Step } from "../../src/demo/scenarios";
import { demoRound, demoState, isoAt, T } from "../fixtures";

const byId = (steps: Step[]) => Object.fromEntries(steps.map((s) => [s.id, s]));

describe("scenarios", () => {
  it("expectedSteps covers every mode", () => {
    for (const mode of PANEL_MODES) {
      const ids = expectedSteps(mode).map((s) => s.id);
      expect(ids.length, mode).toBeGreaterThanOrEqual(2);
      expect(ids.includes("incident") && ids.includes("no_incident"), mode).toBe(false);
    }
  });

  it("down_region observed", () => {
    const s = demoState({
      mode: "down_region:sin",
      rounds: [demoRound(T + 30_000, "DEGRADED", ["sin"]), demoRound(T + 20_000, "DEGRADED", ["sin"]), demoRound(T + 10_000, "DEGRADED", ["sin"])],
    });
    const steps = byId(observe("down_region:sin", s, T + 35_000));
    expect(steps.regions).toMatchObject({ done: true, at: isoAt(T + 10_000), label: "Singapore fails" });
    expect(steps.verdict).toMatchObject({ done: true, at: isoAt(T + 10_000) });
    expect(steps.no_incident).toMatchObject({ done: true, at: isoAt(T + 30_000) });
    expect(steps.no_alert).toMatchObject({ done: true, at: isoAt(T + 30_000) });
    expect(steps.no_alert!.note).toBe("a monitor in one city would have sent an alert");
  });

  it("down_region counts clean rounds out loud", () => {
    const s = demoState({ mode: "down_region:sin", rounds: [demoRound(T + 20_000, "DEGRADED", ["sin"]), demoRound(T + 10_000, "DEGRADED", ["sin"])] });
    const steps = byId(observe("down_region:sin", s, T + 25_000));
    expect(steps.no_alert).toMatchObject({ done: false, note: "2 of 3 rounds, nothing sent" });
  });

  it("down_all observed", () => {
    const rounds = [demoRound(T + 20_000, "DOWN", ["fra", "iad", "sin"]), demoRound(T + 10_000, "DOWN", ["fra", "iad", "sin"])];
    const incident = { id: "i1", status: "OPEN", openedAt: isoAt(T + 20_000), resolvedAt: null, summary: "Down everywhere" };
    const pending = demoState({
      mode: "down_all", rounds, incident,
      feed: [{ id: "f1", event: "DOWN", status: "PENDING", createdAt: isoAt(T + 21_000), deliveredAt: null, summary: "Down" }],
    });
    let steps = byId(observe("down_all", pending, T + 22_000));
    expect(steps.regions).toMatchObject({ done: true, at: isoAt(T + 10_000) });
    expect(steps.verdict).toMatchObject({ done: true, at: isoAt(T + 10_000) });
    expect(steps.incident).toMatchObject({ done: true, at: isoAt(T + 20_000) });
    expect(steps.alert!.done).toBe(false);
    const delivered = { ...pending, feed: [{ ...pending.feed[0]!, status: "DELIVERED", deliveredAt: isoAt(T + 22_500) }] };
    steps = byId(observe("down_all", delivered, T + 23_000));
    expect(steps.alert).toMatchObject({ done: true, at: isoAt(T + 22_500) });
  });

  it("an alert that was not sent ends its step and says why", () => {
    const row = { id: "f1", event: "DOWN" as const, status: "SKIPPED", skipReason: "demo feed off", createdAt: isoAt(T + 21_000), deliveredAt: null, summary: "Down" };
    const incident = { id: "i1", status: "OPEN", openedAt: isoAt(T + 20_000), resolvedAt: null, summary: null };
    const want = { done: true, at: isoAt(T + 21_000), note: "not sent, the demo's Discord channel is switched off" };
    for (const mode of ["down_all", "tls_expired"] as const) {
      expect(byId(observe(mode, demoState({ mode, incident, feed: [row] }), T + 25_000)).alert).toMatchObject(want);
    }
    const resolved = { ...incident, status: "RESOLVED", openedAt: isoAt(T - 60_000), resolvedAt: isoAt(T + 20_000) };
    const back = demoState({ mode: "healthy", incident: resolved, feed: [{ ...row, event: "RECOVERED" }] });
    expect(byId(observe("healthy", back, T + 25_000)).recovered).toMatchObject(want);
  });

  it("where no alert is expected, one that was not sent is not called sent", () => {
    const row = { id: "f1", event: "RECOVERED" as const, status: "SKIPPED", skipReason: "demo feed off", createdAt: isoAt(T + 5000), deliveredAt: null, summary: "Up" };
    const s = demoState({ mode: "down_region:sin", feed: [row] });
    expect(byId(observe("down_region:sin", s, T + 6000)).no_alert).toMatchObject({ done: false, note: "an alert was created, but not sent" });
    const sent = { ...s, feed: [{ ...row, status: "DELIVERED", skipReason: null, deliveredAt: isoAt(T + 6000) }] };
    expect(byId(observe("down_region:sin", sent, T + 6000)).no_alert).toMatchObject({ done: false, note: "an alert was sent" });
  });

  it("an incident open before the click is noted", () => {
    const s = demoState({
      mode: "down_all",
      incident: { id: "i1", status: "OPEN", openedAt: isoAt(T - 120_000), resolvedAt: null, summary: null },
    });
    expect(byId(observe("down_all", s, T + 1000)).incident).toMatchObject({ done: true, note: "already open since 11:58" });
  });

  it("rounds before the click don't count", () => {
    const s = demoState({ mode: "down_all", rounds: [demoRound(T - 1000, "DOWN", ["fra", "iad", "sin"])] });
    expect(byId(observe("down_all", s, T + 1000)).verdict!.done).toBe(false);
  });

  it("restore with nothing open", () => {
    const s = demoState({ mode: "healthy", rounds: [demoRound(T + 10_000, "UP")] });
    const steps = byId(observe("healthy", s, T + 12_000));
    expect(steps.regions).toMatchObject({ done: true, at: isoAt(T + 10_000) });
    expect(steps.resolved).toMatchObject({ done: true, label: "nothing to recover" });
  });

  it("slow and flaky", () => {
    const slow = demoState({
      mode: "slow:1500",
      rounds: [demoRound(T + 10_000, "UP", [], { fra: { totalMs: 1600 }, iad: { totalMs: 1700 }, sin: { totalMs: 1550 } })],
    });
    expect(byId(observe("slow:1500", slow, T + 12_000))).toMatchObject({ latency: { done: true }, verdict: { done: true } });

    const rounds = [0, 1, 2, 3, 4, 5].map((i) => demoRound(T + (6 - i) * 10_000, "UP", i % 2 ? ["iad"] : []));
    const flaky = byId(observe("flaky:30", demoState({ mode: "flaky:30", rounds }), T + 70_000));
    expect(flaky.regions).toMatchObject({ done: true, note: "3 single-city failures in 6 rounds" });
    expect(flaky.no_incident!.done).toBe(true);
  });

  it("tls_expired observed", () => {
    const s = demoState({
      mode: "tls_expired",
      rounds: [demoRound(T + 10_000, "DOWN", ["fra", "iad", "sin"], { fra: { errorClass: "TLS_EXPIRED" }, iad: { errorClass: "TLS_EXPIRED" }, sin: { errorClass: "TLS_EXPIRED" } })],
      incident: { id: "i1", status: "OPEN", openedAt: isoAt(T + 10_000), resolvedAt: null, summary: "The certificate expired" },
    });
    const steps = byId(observe("tls_expired", s, T + 12_000));
    expect(steps.tls!.done).toBe(true);
    expect(steps.incident).toMatchObject({ done: true, note: "The certificate expired" });
  });

  it("polling stops after the scenario", () => {
    const s = demoState({ modeSince: isoAt(T) });
    expect(demoRefetchInterval(s, T + 30_000)).toBe(2000);
    expect(demoRefetchInterval(s, T + SCENARIO_WINDOW_MS + 1000)).toBe(60_000);
    expect(demoRefetchInterval(undefined, T)).toBe(60_000);
  });
});
