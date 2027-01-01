import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { countedRounds, countRound, decide, majority, streakBefore, type Streak, type Thresholds, type Verdict, type Vote } from "../../src/follow/rule";
import { ALL_ON, makeRound } from "../../src/landing/heroSim";

// The same cases run against the evaluator and the scheduler in Go.
const cases = JSON.parse(readFileSync(resolve(__dirname, "../../../../proto/testdata/round_rules.json"), "utf8")) as {
  decide: { name: string; expected: number; quorum: number; votes: Vote[]; verdict: Verdict; reporting: number; failures: number }[];
  majority: { regions: number; quorum: number }[];
  streak: (Thresholds & { name: string; start: Streak; rounds: Verdict[]; after: (Streak & { effect: "open" | "resolve" | null })[] })[];
};

describe("decide", () => {
  it.each(cases.decide)("$name", ({ expected, quorum, votes, verdict, reporting, failures }) => {
    expect(decide(expected, quorum, votes)).toEqual({ verdict, reporting, failures });
  });
});

it.each(cases.majority)("$regions regions need $quorum failures", ({ regions, quorum }) => {
  expect(majority(regions)).toBe(quorum);
});

describe("countRound", () => {
  it.each(cases.streak)("$name", ({ start, rounds, after, ...cfg }) => {
    expect(after).toHaveLength(rounds.length);
    let s = start;
    for (const [i, verdict] of rounds.entries()) {
      const next = countRound(s, cfg, verdict);
      expect(next, `round ${i}`).toEqual(after[i]);
      s = next;
    }
  });
});

describe("streakBefore", () => {
  const fresh = cases.streak.filter((c) => c.start.down === 0 && c.start.up === 0 && !c.start.open);

  it.each(fresh)("rebuilds: $name", ({ rounds, after, ...cfg }) => {
    const { down, up, open } = after.at(-1)!;
    expect(streakBefore([...rounds].reverse(), cfg)).toEqual({ down, up, open });
  });

  it("without history nothing is counted", () => {
    expect(streakBefore([], { failureThreshold: 2, recoveryThreshold: 2 })).toEqual({ down: 0, up: 0, open: false });
  });
});

describe("the landing page's three cities follow the same rule", () => {
  const all = cases.decide.filter((c) => c.expected === 3 && c.quorum === majority(3) && c.votes.length === 3 && c.votes.every((v) => v.eligible));

  it("has a case for each number of failures", () => expect(new Set(all.map((c) => c.failures)).size).toBe(4));
  it.each(all)("$name", ({ votes, verdict }) => {
    const [FRA, IAD, SIN] = votes.map((v) => !v.ok) as [boolean, boolean, boolean];
    expect(makeRound({ ...ALL_ON, FRA, IAD, SIN }).verdict).toBe(verdict);
  });
});

describe("countedRounds", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 12, n)).toISOString();
  /** Newest first, like the API: the round itself is at minute 60. */
  const before = (...v: Verdict[]) => v.map((verdict, i) => ({ verdict, scheduledAt: at(59 - i) }));
  const two = { failureThreshold: 2, recoveryThreshold: 2 };
  const looks = (cells: ReturnType<typeof countedRounds>) => cells.map((c) => `${c.v}${c.open ? "*" : ""}${c.effect ? ` ${c.effect}` : ""}`);

  it("opens the incident where it was opened, and nowhere else", () => {
    const incident = { openedAt: at(59), openedHere: false, resolvedHere: false };
    expect(looks(countedRounds({ verdict: "DOWN", before: before("DOWN", "DOWN", "UP", "UP"), incident }, two)))
      .toEqual(["UP", "UP", "DOWN", "DOWN* open", "DOWN*"]);
  });

  it("counts every stored round, also when only the last few are drawn", () => {
    const incident = { openedAt: at(60), openedHere: true, resolvedHere: false };
    const cells = countedRounds({ verdict: "DOWN", before: before(...Array<Verdict>(9).fill("DOWN")), incident }, { failureThreshold: 10, recoveryThreshold: 2 });
    expect(cells.at(-1)).toMatchObject({ effect: "open", after: { down: 10, open: true } });
    expect(cells.filter((c) => c.open)).toHaveLength(1);
  });

  it("closes it with the round that resolved it, and shows no incident that isn't stored", () => {
    const incident = { openedAt: at(58), openedHere: false, resolvedHere: true };
    expect(looks(countedRounds({ verdict: "UP", before: before("UP", "DOWN", "DOWN", "UP"), incident }, two)))
      .toEqual(["UP", "DOWN", "DOWN* open", "UP*", "UP* resolve"]);
    expect(looks(countedRounds({ verdict: "DOWN", before: before("DOWN", "DOWN"), incident: null }, two))).toEqual(["DOWN", "DOWN", "DOWN"]);
  });
});
