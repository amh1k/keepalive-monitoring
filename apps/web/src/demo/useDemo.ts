import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from "@tanstack/react-query";
import { api, ApiError } from "../api/client";
import type { DemoState } from "../api/types";
import { demoRefetchInterval, type PanelMode } from "./scenarios";

export const demoKey = ["demo"] as const;

/** The guest's demo session. 404 means "no demo" (members, or the demo is off): not retried. */
export function useDemo(enabled = true): UseQueryResult<DemoState, ApiError> {
  return useQuery<DemoState, ApiError>({
    queryKey: demoKey,
    queryFn: async () => (await api<{ demo: DemoState }>("/api/v2/demo")).demo,
    enabled,
    // A full demo (503 DEMO_BUSY) is an answer, not an outage: no quick retries; the 60 s refetch tries again.
    retry: (n, e) => !(e instanceof ApiError && (e.status < 500 || e.code === "DEMO_BUSY")) && n < 2,
    refetchInterval: (q) => demoRefetchInterval(q.state.data, Date.now()),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

/** One click on the switchboard. A 429 refetches the state, whose limits drive the countdown. */
export function useSetMode(): UseMutationResult<DemoState, ApiError, PanelMode> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (mode) => (await api<{ demo: DemoState }>("/api/v2/demo/chaos", { method: "POST", json: { mode } })).demo,
    onSuccess: (d) => qc.setQueryData(demoKey, d),
    onError: (e) => {
      if (e.status === 429) void qc.invalidateQueries({ queryKey: demoKey });
    },
  });
}
