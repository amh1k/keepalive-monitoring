/** Example data for the hero: three probe cities, one target, and the rounds the console cycles through. */

export type RegionId = "FRA" | "IAD" | "SIN";
export type Place = { name: string; lon: number; lat: number };
export type Region = Place & { id: RegionId; tz: string; side: "l" | "r"; flipSm?: boolean };

export const REGIONS: Region[] = [
  { id: "FRA", name: "Frankfurt", lon: 8.68, lat: 50.11, tz: "Europe/Berlin", side: "r" },
  { id: "IAD", name: "Virginia", lon: -77.5, lat: 39.0, tz: "America/New_York", side: "l" },
  { id: "SIN", name: "Singapore", lon: 103.8, lat: 1.35, tz: "Asia/Singapore", side: "l", flipSm: true },
];

export const TARGET: Place = { name: "Server in Mumbai", lon: 72.88, lat: 19.08 };

export type Lane = {
  /** DNS, connect, TLS and first byte in ms. A failed lane has only the step it got stuck on. */
  p: number[];
  fail?: boolean;
  status?: number;
  /** Start and end of each step, and the total: derived from `p`. */
  cum: [number, number][];
  total: number;
};

export type VerdictKey = "up" | "deg" | "down";
export type Scenario = { key: VerdictKey; word: string; text: string; lanes: Record<RegionId, Lane> };

type LaneInput = Pick<Lane, "p" | "fail" | "status">;

function lane(input: LaneInput): Lane {
  let a = 0;
  const cum = input.p.map((ms): [number, number] => {
    const r: [number, number] = [a, a + ms];
    a += ms;
    return r;
  });
  return { ...input, cum, total: a };
}

export const SCENARIOS: Scenario[] = [
  {
    key: "deg",
    word: "Degraded",
    text: "Singapore can't connect. Frankfurt and Virginia can, so nobody gets paged.",
    lanes: {
      FRA: lane({ p: [11, 26, 40, 105] }),
      IAD: lane({ p: [9, 13, 28, 46] }),
      SIN: lane({ p: [22], fail: true }),
    },
  },
  {
    key: "down",
    word: "Down",
    text: "All three cities got HTTP 503. That's a real outage, and it's confirmed.",
    lanes: {
      FRA: lane({ p: [12, 25, 42, 64], status: 503 }),
      IAD: lane({ p: [8, 15, 26, 31], status: 503 }),
      SIN: lane({ p: [20, 60, 90, 52], status: 503 }),
    },
  },
  {
    key: "up",
    word: "Up",
    text: "All three cities reached it, in 96 to 243 ms.",
    lanes: {
      FRA: lane({ p: [12, 24, 41, 105] }),
      IAD: lane({ p: [8, 14, 27, 47] }),
      SIN: lane({ p: [21, 61, 88, 73] }),
    },
  },
];

/** The console's time axis in ms, and how many cells it is split into. */
export const AXIS = 400;
export const CELLS = 40;
