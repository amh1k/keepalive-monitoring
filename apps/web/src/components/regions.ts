import { useCallback } from "react";
import { useRegions } from "../api/queries";

const CITY: Record<string, string> = { fra: "Frankfurt", iad: "Virginia", sin: "Singapore" };

/** Turns a region code into its city, by the name the landing page uses. The API names any other region. */
export function useCityName(): (code: string) => string {
  const { data } = useRegions();
  return useCallback((code) => CITY[code] ?? data?.find((r) => r.code === code)?.displayName ?? code.toUpperCase(), [data]);
}

/** "Frankfurt", "Frankfurt and Virginia", "Frankfurt, Virginia and Singapore". */
export const joinCities = (names: string[]) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
