import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { api } from "./client";
import type { Region } from "./types";

export const keys = {
  me: ["me"] as const,
  regions: ["regions"] as const,
  monitors: ["monitors"] as const,
  monitor: (id: string) => ["monitors", id] as const,
  checks: (id: string) => ["monitors", id, "checks"] as const,
  rounds: (id: string) => ["monitors", id, "rounds"] as const,
  latency: (id: string) => ["monitors", id, "latency"] as const,
};

export function useRegions(): UseQueryResult<Region[]> {
  return useQuery({
    queryKey: keys.regions,
    queryFn: async () => (await api<{ regions: Region[] }>("/api/v2/regions")).regions,
    staleTime: 60 * 60_000,
  });
}

// Task 5 adds the monitor queries and mutations.
