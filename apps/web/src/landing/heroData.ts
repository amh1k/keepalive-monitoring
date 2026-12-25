/** The hero's places: three probe cities and one example server. The rounds they play are in heroSim.ts. */

export type RegionId = "FRA" | "IAD" | "SIN";
export type Place = { name: string; lon: number; lat: number };
export type Region = Place & { id: RegionId; tz: string; side: "l" | "r" };

export const REGIONS: Region[] = [
  { id: "FRA", name: "Frankfurt", lon: 8.68, lat: 50.11, tz: "Europe/Berlin", side: "r" },
  { id: "IAD", name: "Virginia", lon: -77.5, lat: 39.0, tz: "America/New_York", side: "l" },
  { id: "SIN", name: "Singapore", lon: 103.8, lat: 1.35, tz: "Asia/Singapore", side: "l" },
];

export const TARGET: Place = { name: "Server in Mumbai", lon: 72.88, lat: 19.08 };

/** The console's time axis in ms, and how many cells it is split into. */
export const AXIS = 400;
export const CELLS = 40;
