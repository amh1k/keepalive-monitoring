import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { mergeSnapshot, withAsOf, type MonitorData } from "../live/merge";
import { api, type ApiError } from "./client";
import type {
  CheckPoint,
  CreateMonitorInput,
  LatencyPoint,
  MonitorDetail,
  MonitorSummary,
  Region,
  RoundRow,
} from "./types";

export const keys = {
  me: ["me"] as const,
  regions: ["regions"] as const,
  monitors: ["monitors"] as const,
  monitor: (id: string) => ["monitors", id] as const,
  checks: (id: string) => ["monitors", id, "checks"] as const,
  rounds: (id: string) => ["monitors", id, "rounds"] as const,
  latency: (id: string) => ["monitors", id, "latency"] as const,
};

/** The REST safety net (D22, D26): every 60 s while visible, restarted by every load, and on focus. */
const SAFETY_NET = {
  refetchInterval: 60_000,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
} as const;

const base = (id: string) => `/api/v2/monitors/${encodeURIComponent(id)}`;

export function useRegions(): UseQueryResult<Region[]> {
  return useQuery({
    queryKey: keys.regions,
    queryFn: async () => (await api<{ regions: Region[] }>("/api/v2/regions")).regions,
    staleTime: 60 * 60_000,
  });
}

export function useMonitors(): UseQueryResult<MonitorSummary[]> {
  return useQuery({
    queryKey: keys.monitors,
    queryFn: async () => (await api<{ monitors: MonitorSummary[] }>("/api/v2/monitors")).monitors,
    ...SAFETY_NET,
  });
}

/** One monitor. Refetches merge monotonically with live data (D27). */
export function useMonitor(id: string): UseQueryResult<MonitorData> {
  return useQuery({
    queryKey: keys.monitor(id),
    queryFn: async () => withAsOf((await api<{ monitor: MonitorDetail }>(base(id))).monitor),
    structuralSharing: (old, fresh) => mergeSnapshot(old as MonitorData | undefined, fresh as MonitorData),
    ...SAFETY_NET,
  });
}

export function useChecks(id: string, minutes = 60): UseQueryResult<CheckPoint[]> {
  return useQuery({
    queryKey: [...keys.checks(id), minutes],
    queryFn: async () => (await api<{ checks: CheckPoint[] }>(`${base(id)}/checks?minutes=${minutes}`)).checks,
    ...SAFETY_NET,
  });
}

export function useRounds(id: string, limit = 20): UseQueryResult<RoundRow[]> {
  return useQuery({
    queryKey: [...keys.rounds(id), limit],
    queryFn: async () => (await api<{ rounds: RoundRow[] }>(`${base(id)}/rounds?limit=${limit}`)).rounds,
    ...SAFETY_NET,
  });
}

export function useLatency(id: string, hours = 24, enabled = true): UseQueryResult<LatencyPoint[]> {
  return useQuery({
    queryKey: [...keys.latency(id), hours],
    queryFn: async () => (await api<{ latency: LatencyPoint[] }>(`${base(id)}/latency?hours=${hours}`)).latency,
    staleTime: 60_000,
    enabled,
  });
}

export function useCreateMonitor(): UseMutationResult<MonitorDetail, ApiError, CreateMonitorInput> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input) =>
      (await api<{ monitor: MonitorDetail }>("/api/v2/monitors", { method: "POST", json: input })).monitor,
    onSuccess: async (m) => {
      qc.setQueryData(keys.monitor(m.id), withAsOf(m));
      await qc.invalidateQueries({ queryKey: keys.monitors, exact: true });
    },
  });
}

export function useUpdateMonitor(id: string): UseMutationResult<MonitorDetail, ApiError, Partial<CreateMonitorInput>> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (patch) => (await api<{ monitor: MonitorDetail }>(base(id), { method: "PATCH", json: patch })).monitor,
    onSuccess: async (m) => {
      qc.setQueryData(keys.monitor(id), withAsOf(m));
      await qc.invalidateQueries({ queryKey: keys.monitors, exact: true });
    },
  });
}

function usePauseToggle(id: string, action: "pause" | "resume"): UseMutationResult<void, ApiError, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { monitor } = await api<{ monitor: MonitorDetail }>(`${base(id)}/${action}`, { method: "POST" });
      qc.setQueryData(keys.monitor(id), withAsOf(monitor));
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.monitors, exact: true }),
  });
}

export function usePauseMonitor(id: string): UseMutationResult<void, ApiError, void> {
  return usePauseToggle(id, "pause");
}

export function useResumeMonitor(id: string): UseMutationResult<void, ApiError, void> {
  return usePauseToggle(id, "resume");
}

export function useDeleteMonitor(id: string): UseMutationResult<void, ApiError, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(base(id), { method: "DELETE" }),
    onSuccess: async () => {
      qc.removeQueries({ queryKey: keys.monitor(id) });
      await qc.invalidateQueries({ queryKey: keys.monitors, exact: true });
    },
  });
}
