import { useCallback } from "react";
import { useRegions } from "../api/queries";

const CITY: Record<string, string> = { fra: "Frankfurt", iad: "Virginia", sin: "Singapore" };

/** Turns a region code into its city: from the API, or the three known ones while that loads. */
export function useCityName(): (code: string) => string {
  const { data } = useRegions();
  return useCallback((code) => data?.find((r) => r.code === code)?.displayName ?? CITY[code] ?? code.toUpperCase(), [data]);
}

/** "Frankfurt", "Frankfurt and Virginia", "Frankfurt, Virginia and Singapore". */
export const joinCities = (names: string[]) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
