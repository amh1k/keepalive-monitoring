import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { api } from "./client";

/** The shapes of apps/api/src/monitors/uptime.ts. */
export type Availability = {
  /** Percent, already rounded down to two decimals. Null: no data. */
  availability: number | null;
  passed: number;
  failed: number;
  /** Rounds without a result. They are in none of the other numbers. */
  unknown: number;
  /** "3 days", when there is less data than the period is long. */
  covers: string | null;
};

export type PeriodAvailability = Availability & {
  period: "24h" | "7d" | "30d" | "90d";
  incidents: number;
  /** Null for a cron job. */
  incidentMs: number | null;
};

/** Not under "monitors", and not read again for a live update: one round hardly moves these numbers. */
const KEY = ["uptime"] as const;
const SLOW = { staleTime: 4 * 60_000, refetchInterval: 5 * 60_000, refetchIntervalInBackground: false } as const;

/** The last 30 days of every monitor, by id. */
export function useUptimeList(enabled: boolean): UseQueryResult<Record<string, Availability>> {
  return useQuery({
    queryKey: KEY,
    queryFn: async () => (await api<{ uptime: Record<string, Availability> }>("/api/v2/monitors/uptime")).uptime,
    enabled,
    ...SLOW,
  });
}

/** One monitor over 24 hours, 7, 30 and 90 days. */
export function useUptime(id: string): UseQueryResult<PeriodAvailability[]> {
  return useQuery({
    queryKey: [...KEY, id],
    queryFn: async () => (await api<{ uptime: PeriodAvailability[] }>(`/api/v2/monitors/${encodeURIComponent(id)}/uptime`)).uptime,
    ...SLOW,
  });
}
