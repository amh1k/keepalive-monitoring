import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { mergeSnapshot, withAsOf, type MonitorData } from "../live/merge";
import { api, type ApiError } from "./client";
import { holdPingUrl } from "./pingUrl";
import type {
  Provider,
  SignInMethods,
  Alert,
  Channel,
  CreateChannelInput,
  Delivery,
  Incident,
  IncidentDetail,
  LinkIncident,
  Policy,
  CheckPoint,
  CreateCronInput,
  CreateMonitorInput,
  HistoryRound,
  LatencyPoint,
  MonitorDetail,
  MonitorSummary,
  Region,
  RoundRow,
  UpdateMonitorInput,
} from "./types";

export const keys = {
  me: ["me"] as const,
  providers: ["providers"] as const,
  signInMethods: ["signInMethods"] as const,
  regions: ["regions"] as const,
  monitors: ["monitors"] as const,
  /** Not under "monitors": writing a live list update must not touch it. */
  history: ["history"] as const,
  monitor: (id: string) => ["monitors", id] as const,
  checks: (id: string) => ["monitors", id, "checks"] as const,
  rounds: (id: string) => ["monitors", id, "rounds"] as const,
  latency: (id: string) => ["monitors", id, "latency"] as const,
  /** Every incident query starts with this, so one invalidation reaches lists, counts and pages. */
  incidentsAll: ["incidents"] as const,
  incidents: (f: IncidentFilter) => ["incidents", "list", f.status, f.monitorId ?? null] as const,
  incident: (id: string) => ["incidents", "one", id] as const,
  channels: ["channels"] as const,
  deliveries: (channelId: string) => ["channels", channelId, "deliveries"] as const,
  alert: (id: string) => ["alerts", id] as const,
  policies: (monitorId: string) => ["monitors", monitorId, "policies"] as const,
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

/** Every monitor's newest closed rounds, oldest first, by monitor id. */
export function useHistory(rounds = 40): UseQueryResult<Record<string, HistoryRound[]>> {
  return useQuery({
    queryKey: [...keys.history, rounds],
    queryFn: async () => (await api<{ history: Record<string, HistoryRound[]> }>(`/api/v2/monitors/history?rounds=${rounds}`)).history,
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

/** The ping URL goes to holdPingUrl, not into the result: results stay in the mutation cache. */
export function useCreateCron(): UseMutationResult<MonitorDetail, ApiError, CreateCronInput> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input) => {
      const { monitor, pingUrl } = await api<{ monitor: MonitorDetail; pingUrl: string }>("/api/v2/monitors", { method: "POST", json: input });
      holdPingUrl(monitor.id, pingUrl);
      return monitor;
    },
    onSuccess: async (m) => {
      qc.setQueryData(keys.monitor(m.id), withAsOf(m));
      await qc.invalidateQueries({ queryKey: keys.monitors, exact: true });
    },
  });
}

/** Replaces the ping URL and hands the new one to `show`; like above, it is not in the result. */
export function useReplacePingUrl(id: string, show: (url: string) => void): UseMutationResult<void, ApiError, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => show((await api<{ pingUrl: string }>(`${base(id)}/ping-url`, { method: "POST" })).pingUrl),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.monitor(id), exact: true }),
  });
}

export function useUpdateMonitor(id: string): UseMutationResult<MonitorDetail, ApiError, UpdateMonitorInput> {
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

/* ---------- M4: incidents ---------- */

export type IncidentFilter = { status: "open" | "all"; monitorId?: string };


export function useIncidents(f: IncidentFilter, enabled = true): UseQueryResult<Incident[]> {
  return useQuery({
    queryKey: keys.incidents(f),
    queryFn: async () => {
      const q = new URLSearchParams({ status: f.status, ...(f.monitorId ? { monitorId: f.monitorId } : {}) });
      return (await api<{ incidents: Incident[] }>(`/api/v2/incidents?${q}`)).incidents;
    },
    enabled,
    ...SAFETY_NET,
  });
}

export function useIncident(id: string): UseQueryResult<IncidentDetail> {
  return useQuery({
    queryKey: keys.incident(id),
    queryFn: async () => (await api<{ incident: IncidentDetail }>(`/api/v2/incidents/${encodeURIComponent(id)}`)).incident,
    ...SAFETY_NET,
  });
}

export function useAcknowledge(id: string): UseMutationResult<Incident, ApiError, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      (await api<{ incident: Incident }>(`/api/v2/incidents/${encodeURIComponent(id)}/ack`, { method: "POST" })).incident,
    onSuccess: async (inc) => {
      qc.setQueryData<IncidentDetail>(keys.incident(id), (old) => (old ? { ...old, ...inc } : old));
      await qc.invalidateQueries({ queryKey: keys.incidentsAll });
    },
  });
}

/* ---------- M4: channels, alerts, policies ---------- */


const ch = (id: string) => `/api/v2/channels/${encodeURIComponent(id)}`;

export function useChannels(enabled = true): UseQueryResult<Channel[]> {
  return useQuery({
    queryKey: keys.channels,
    queryFn: async () => (await api<{ channels: Channel[] }>("/api/v2/channels")).channels,
    enabled,
  });
}

export function useCreateChannel(): UseMutationResult<{ channel: Channel; signingSecret?: string }, ApiError, CreateChannelInput> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input) => api<{ channel: Channel; signingSecret?: string }>("/api/v2/channels", { method: "POST", json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.channels, exact: true }),
  });
}

export function useUpdateChannel(id: string): UseMutationResult<Channel, ApiError, { name?: string; enabled?: boolean }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (patch) => (await api<{ channel: Channel }>(ch(id), { method: "PATCH", json: patch })).channel,
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.channels, exact: true }),
  });
}

export function useDeleteChannel(id: string): UseMutationResult<void, ApiError, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(ch(id), { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.channels, exact: true }),
  });
}

export function useSendTest(id: string): UseMutationResult<{ alertId: string }, ApiError, void> {
  return useMutation({ mutationFn: () => api<{ alertId: string }>(`${ch(id)}/test`, { method: "POST" }) });
}

const settled = (a: Alert | undefined) => a?.status === "DELIVERED" || a?.status === "FAILED";

/** One alert, polled every second until it is DELIVERED or FAILED. */
export function useAlert(id: string | null): UseQueryResult<Alert> {
  return useQuery({
    queryKey: keys.alert(id ?? ""),
    queryFn: async () => (await api<{ alert: Alert }>(`/api/v2/alerts/${encodeURIComponent(id!)}`)).alert,
    enabled: id != null,
    refetchInterval: (q) => (settled(q.state.data) ? false : 1000),
  });
}

export function useRetryAlert(): UseMutationResult<Alert, ApiError, string> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id) => (await api<{ alert: Alert }>(`/api/v2/alerts/${encodeURIComponent(id)}/retry`, { method: "POST" })).alert,
    onSuccess: (a) => qc.setQueryData(keys.alert(a.id), a),
  });
}

export function useDeliveries(channelId: string | null): UseQueryResult<Delivery[]> {
  return useQuery({
    queryKey: keys.deliveries(channelId ?? ""),
    queryFn: async () => (await api<{ deliveries: Delivery[] }>(`${ch(channelId!)}/deliveries`)).deliveries,
    enabled: channelId != null,
  });
}

export function usePolicies(monitorId: string, enabled = true): UseQueryResult<Policy[]> {
  return useQuery({
    queryKey: keys.policies(monitorId),
    queryFn: async () => (await api<{ policies: Policy[] }>(`${base(monitorId)}/policies`)).policies,
    enabled,
  });
}

export function useSavePolicies(monitorId: string): UseMutationResult<Policy[], ApiError, Policy[]> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (policies) =>
      (await api<{ policies: Policy[] }>(`${base(monitorId)}/policies`, { method: "PUT", json: { policies } })).policies,
    onSuccess: (p) => qc.setQueryData(keys.policies(monitorId), p),
  });
}

/* ---------- M4: signed links (no session) ---------- */

export function useAckLink(token: string): UseQueryResult<LinkIncident, ApiError> {
  return useQuery({
    queryKey: ["ack", token],
    queryFn: async () => (await api<{ incident: LinkIncident }>(`/api/v2/ack/${encodeURIComponent(token)}`)).incident,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export function useAckByLink(token: string): UseMutationResult<{ id: string; status: string; acknowledgedAt: string | null }, ApiError, void> {
  return useMutation({
    mutationFn: async () =>
      (await api<{ incident: { id: string; status: string; acknowledgedAt: string | null } }>(
        `/api/v2/ack/${encodeURIComponent(token)}`,
        { method: "POST" },
      )).incident,
  });
}

export function useVerifyEmail(token: string): UseMutationResult<unknown, ApiError, void> {
  return useMutation({ mutationFn: () => api("/api/v2/channels/verify", { method: "POST", json: { token } }) });
}

/** The sign-in providers the API has keys for; none means no provider buttons. */
export function useProviders(): UseQueryResult<Provider[]> {
  return useQuery({
    queryKey: keys.providers,
    queryFn: async () => (await api<{ providers: Provider[] }>("/api/v2/auth/providers")).providers,
    staleTime: 5 * 60_000,
  });
}

export function useSignInMethods(enabled = true): UseQueryResult<SignInMethods> {
  return useQuery({
    queryKey: keys.signInMethods,
    queryFn: () => api<SignInMethods>("/api/v2/auth/identities"),
    enabled,
  });
}

export function useUnlink(): UseMutationResult<void, ApiError, Provider> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (p) => api<void>(`/api/v2/auth/identities/${p}`, { method: "DELETE" }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.signInMethods }),
  });
}
