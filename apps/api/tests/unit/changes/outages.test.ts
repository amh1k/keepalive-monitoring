import { describe, expect, it } from "vitest";
import { hidesOutages, type Reason, REASONS } from "../../../src/changes/outages.js";
import { patched, type Settings } from "../../../src/changes/settings.js";

const old: Settings = {
  name: "Shop", target: "https://shop.example.com/", keyword: "ok", keywordMode: "CONTAINS", expectStatus: [[200, 299], [301, 301]],
  intervalS: 60, timeoutMs: 10_000, regions: ["fra", "iad", "sin"], quorum: null, failureThreshold: 2, recoveryThreshold: 2, maxLatencyMs: 2000,
  tlsWarnDays: 14, paused: false, periodS: 3600, cronExpr: null, timezone: "UTC", graceS: 300,
};

/** What changes, what it hides, and from which settings when not from `old`. */
const cases: [string, Partial<Settings>, Reason[], Partial<Settings>?][] = [
  ["paused", { paused: true }, ["paused"]],
  ["resumed", { paused: false }, [], { paused: true }],
  ["another name", { name: "x" }, []],
  ["another address", { target: "https://shop.example.com/a" }, ["target"]],
  ["another keyword", { keyword: "fine" }, ["keyword"]],
  ["the other keyword mode", { keywordMode: "NOT_CONTAINS" }, ["keyword"]],
  ["one more code accepted", { expectStatus: [[200, 299], [301, 302]] }, ["expectStatus"]],
  ["codes moved", { expectStatus: [[500, 500]] }, ["expectStatus"]],
  ["fewer codes accepted", { expectStatus: [[200, 200]] }, ["expectStatus"]],
  ["the same codes in other ranges", { expectStatus: [[301, 301], [200, 250], [251, 299]] }, []],
  ["a region removed", { regions: ["fra", "iad"] }, ["regions"]],
  ["a region replaced", { regions: ["fra", "iad", "syd"] }, ["regions"]],
  ["a region added: a majority of 4 is 3", { regions: ["fra", "iad", "sin", "syd"] }, ["regions", "quorum"]],
  ["a region added, with a number", { regions: ["fra", "iad", "sin", "syd"] }, ["regions"], { quorum: 2 }],
  ["all regions needed", { quorum: 3 }, ["quorum"]],
  ["the majority as a number", { quorum: 2 }, []],
  ["one region is enough", { quorum: 1 }, ["quorum"]],
  ["back to the majority", { quorum: null }, ["quorum"], { quorum: 1 }],
  ["one more failed round", { failureThreshold: 3 }, ["failureThreshold"]],
  ["one less", { failureThreshold: 1 }, []],
  ["one second more between checks", { intervalS: 61 }, ["intervalS"]],
  ["more often", { intervalS: 30 }, []],
  ["one ms more to answer", { timeoutMs: 10_001 }, ["timeoutMs"]],
  ["less", { timeoutMs: 5000 }, ["timeoutMs"]],
  ["one ms more latency", { maxLatencyMs: 2001 }, ["maxLatencyMs"]],
  ["no latency limit", { maxLatencyMs: null }, ["maxLatencyMs"]],
  ["a first latency limit", { maxLatencyMs: 30_000 }, ["maxLatencyMs"], { maxLatencyMs: null }],
  ["a lower latency limit", { maxLatencyMs: 100 }, ["maxLatencyMs"]],
  ["a code no site answers", { expectStatus: [[599, 599]] }, ["expectStatus"]],
  ["recovers later", { recoveryThreshold: 3 }, ["recoveryThreshold"]],
  ["recovers earlier", { recoveryThreshold: 1 }, ["recoveryThreshold"]],
  ["certificate warning later", { tlsWarnDays: 13 }, ["tlsWarnDays"]],
  ["certificate warning earlier", { tlsWarnDays: 15 }, []],
  ["a longer period", { periodS: 7200 }, ["schedule"]],
  ["a shorter period", { periodS: 60 }, ["schedule"]],
  ["an expression", { periodS: null, cronExpr: "0 3 * * *" }, ["schedule"]],
  ["another zone", { timezone: "Europe/Berlin" }, ["schedule"], { periodS: null, cronExpr: "0 3 * * *" }],
  ["a longer grace", { graceS: 301 }, ["graceS"]],
  ["a shorter grace", { graceS: 0 }, ["graceS"]],
  ["several at once", { paused: true, intervalS: 3600, name: "y" }, ["paused", "intervalS"]],
  ["nothing", {}, []],
];

describe("which changes can hide an outage", () => {
  it.each(cases)("%s", (_name, change, reasons, from = {}) => {
    const before = { ...old, ...from };
    expect(hidesOutages(before, { ...before, ...change })).toEqual(reasons);
  });

  it("every reason has a case", () => {
    expect(new Set(cases.flatMap(([, , r]) => r))).toEqual(new Set(REASONS));
  });
});

describe("the settings after a request", () => {
  it("a period replaces an expression and its zone, and the other way round", () => {
    const cron = patched(old, { cronExpr: "0 3 * * *", timezone: "Europe/Berlin" });
    expect(cron).toMatchObject({ periodS: null, cronExpr: "0 3 * * *", timezone: "Europe/Berlin" });
    expect(patched(cron, { periodS: 60 })).toMatchObject({ periodS: 60, cronExpr: null, timezone: "UTC" });
  });
  it("null is a value, undefined is nothing", () => {
    expect(patched(old, { maxLatencyMs: null, quorum: undefined, intervalS: undefined })).toEqual({ ...old, maxLatencyMs: null });
  });
});
