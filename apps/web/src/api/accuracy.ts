import { useQuery } from "@tanstack/react-query";
import { api } from "./client";

/** GET /api/v2/accuracy: how the demo runs of the last 90 days were judged. */
export type Accuracy = {
  since: string | null;
  sessions: number;
  /** False below 20 outages or 5 sessions; every time is then null. */
  enough: boolean;
  /** `excluded` covers the last 30 days. */
  outages: { found: number; missed: number; excluded: number; medianMs: number | null; slowestMs: number | null };
  recovery: { count: number; medianMs: number | null };
  heldBack: number;
  falseAlerts: number;
};

/** One try and no refetching: without an answer the landing page simply has no such section. */
export function useAccuracy() {
  return useQuery({
    queryKey: ["accuracy"],
    queryFn: ({ signal }) => api<Accuracy>("/api/v2/accuracy", { signal, timeoutMs: 8000 }),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
