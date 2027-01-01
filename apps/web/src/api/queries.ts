import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryResult,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { demoKey } from "../demo/useDemo";
import { mergeSnapshot, withAsOf, type MonitorData } from "../live/merge";
import { api, ApiError } from "./client";
import { holdPingUrl } from "./pingUrl";
import type {
  ApiToken,
  AppChange,
  AppChanges,
  TokenScope,
  Provider,
  SignInMethods,
  Alert,
  Channel,
  Connection,
  CreateChannelInput,
  Delivery,
  Incident,
  IncidentDetail,
  LinkIncident,
  Policy,
  CheckPoint,
  CreateCronInput,
  CreateMonitorInput,
  Deploy,
  DemoState,
  HistoryRound,
  LatencyPoint,
  MonitorDetail,
  MonitorSummary,
  Region,
  Regression,
  RoundDetail,
  RoundRow,
  StatusPage,
  StatusPageMonitor,
  TimelineEvent,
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
  /** Not under "rounds": a closed round doesn't change when a new one arrives. */
  round: (id: string, scheduledAt: string) => ["monitors", id, "round", scheduledAt] as const,
  latency: (id: string) => ["monitors", id, "latency"] as const,
  deploys: (id: string) => ["monitors", id, "deploys"] as const,
  regressions: (id: string) => ["monitors", id, "regressions"] as const,
  tokens: ["tokens"] as const,
  connections: ["connections"] as const,
  /** Both of the next two start with this. */
  appChanges: ["appChanges"] as const,
  appChangeList: ["appChanges", "list"] as const,
  unseenChanges: ["appChanges", "unseen"] as const,
  /** Every incident query starts with this, so one invalidation reaches lists, counts and pages. */
  incidentsAll: ["incidents"] as const,
  incidents: (f: IncidentFilter) => ["incidents", "list", f.status, f.monitorId ?? null] as const,
  incident: (id: string) => ["incidents", "one", id] as const,
  channels: ["channels"] as const,
  deliveries: (channelId: string) => ["channels", channelId, "deliveries"] as const,
  alert: (id: string) => ["alerts", id] as const,
  policies: (monitorId: string) => ["monitors", monitorId, "policies"] as const,
  statusPages: ["statusPages"] as const,
  statusPage: (id: string) => ["statusPages", id] as const,
};

/** The REST safety net (D22, D26): every 60 s while visible, restarted by every load, and on focus. */
const SAFETY_NET = {
  refetchInterval: 60_000,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
} as const;

/** How often a page with deploys or slowdowns reads again: every 10 s in the demo, where a click should show soon, else as everything. */
export type DeployPace = false | "demo" | "usual";
const paced = (pace: "demo" | "usual") => ({ ...SAFETY_NET, ...(pace === "demo" && { refetchInterval: 10_000 }) });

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

/** Open, or with an alert that is still on its way. */
const unfinished = (d: RoundDetail): boolean =>
  d.round.closedAt === null || d.round.alerts.some((a) => a.status === "PENDING" || a.status === "SENDING");

/** One round. A finished one is read again only on focus, for the round after it and the end of its incident. */
export function useRound(monitorId: string, scheduledAt: string): UseQueryResult<RoundDetail> {
  return useQuery({
    queryKey: keys.round(monitorId, scheduledAt),
    queryFn: () => api<RoundDetail>(`${base(monitorId)}/rounds/${encodeURIComponent(scheduledAt)}`),
    // The round is gone, never was, or the address is wrong: asking again gives the same answer.
    retry: (count, err) => count < 1 && !(err instanceof ApiError && (err.status === 404 || err.status === 400)),
    refetchInterval: (q) => (q.state.data && unfinished(q.state.data) ? 5000 : false),
  });
}

/** `refresh` keeps it current while it is shown, so the line goes on past a deploy. False: read once. */
export function useLatency(id: string, hours = 24, enabled = true, refresh: DeployPace = false): UseQueryResult<LatencyPoint[]> {
  return useQuery({
    queryKey: [...keys.latency(id), hours],
    queryFn: async () => (await api<{ latency: LatencyPoint[] }>(`${base(id)}/latency?hours=${hours}`)).latency,
    staleTime: 60_000,
    enabled,
    ...(refresh && paced(refresh)),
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
      // What an app set may be the user's now, and can't be undone.
      void qc.invalidateQueries({ queryKey: keys.appChanges });
      // Its services may have changed.
      void qc.invalidateQueries({ queryKey: keys.deploys(id) });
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
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.appChanges });
      return qc.invalidateQueries({ queryKey: keys.monitors, exact: true });
    },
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
      // It has left every status page too.
      void qc.invalidateQueries({ queryKey: keys.statusPages });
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

const settled = (a: Alert | undefined) => a != null && a.status !== "PENDING" && a.status !== "SENDING";

/** One alert, polled every second until it is DELIVERED, FAILED or SKIPPED. */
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

/* ---------- M5: status pages ---------- */

const page = (id: string) => `/api/v2/status-pages/${encodeURIComponent(id)}`;

/** Offline, these fail at once: a change that waited for the connection would be sent when nobody expects it. */
const AT_ONCE = { networkMode: "always" } as const;
const TIMEOUT_MS = 20_000;

/** Puts the server's answer in the cache. A read that began before the change must not overwrite it. */
async function storePage(qc: QueryClient, p: StatusPage): Promise<void> {
  await qc.cancelQueries({ queryKey: keys.statusPage(p.id), exact: true });
  qc.setQueryData(keys.statusPage(p.id), p);
  await qc.invalidateQueries({ queryKey: keys.statusPages, exact: true });
}

/** After an error the change may still have been made, or something it needs is gone: read everything again. */
function rereadPages(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: keys.statusPages });
  void qc.invalidateQueries({ queryKey: keys.monitors, exact: true });
}

export function useStatusPages(enabled = true): UseQueryResult<StatusPage[]> {
  return useQuery({
    queryKey: keys.statusPages,
    queryFn: async () => (await api<{ statusPages: StatusPage[] }>("/api/v2/status-pages")).statusPages,
    enabled,
  });
}

export function useStatusPage(id: string): UseQueryResult<StatusPage> {
  return useQuery({
    queryKey: keys.statusPage(id),
    queryFn: async () => (await api<{ statusPage: StatusPage }>(page(id), { timeoutMs: TIMEOUT_MS })).statusPage,
    ...AT_ONCE,
  });
}

export function useCreateStatusPage(): UseMutationResult<StatusPage, ApiError, { title: string; slug: string }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input) =>
      (await api<{ statusPage: StatusPage }>("/api/v2/status-pages", { method: "POST", json: input, timeoutMs: TIMEOUT_MS })).statusPage,
    onSuccess: (p) => storePage(qc, p),
    onError: () => rereadPages(qc),
    ...AT_ONCE,
  });
}

export type StatusPagePatch = { title?: string; slug?: string; published?: boolean };

export function useUpdateStatusPage(id: string): UseMutationResult<StatusPage, ApiError, StatusPagePatch> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (patch) =>
      (await api<{ statusPage: StatusPage }>(page(id), { method: "PATCH", json: patch, timeoutMs: TIMEOUT_MS })).statusPage,
    onSuccess: (p) => storePage(qc, p),
    onError: () => rereadPages(qc),
    ...AT_ONCE,
  });
}

/** Replaces the whole ordered list. */
export function useSavePageMonitors(id: string): UseMutationResult<StatusPage, ApiError, StatusPageMonitor[]> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (monitors) =>
      (await api<{ statusPage: StatusPage }>(`${page(id)}/monitors`, { method: "PUT", json: { monitors }, timeoutMs: TIMEOUT_MS })).statusPage,
    onSuccess: (p) => storePage(qc, p),
    onError: () => rereadPages(qc),
    ...AT_ONCE,
  });
}

export function useDeleteStatusPage(id: string): UseMutationResult<void, ApiError, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(page(id), { method: "DELETE", timeoutMs: TIMEOUT_MS }),
    onSuccess: async () => {
      qc.removeQueries({ queryKey: keys.statusPage(id) });
      await qc.invalidateQueries({ queryKey: keys.statusPages, exact: true });
    },
    onError: () => rereadPages(qc),
    ...AT_ONCE,
  });
}

export function usePostUpdate(incidentId: string): UseMutationResult<TimelineEvent, ApiError, string> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (message) =>
      (await api<{ update: TimelineEvent }>(`/api/v2/incidents/${encodeURIComponent(incidentId)}/updates`, {
        method: "POST", json: { message }, timeoutMs: TIMEOUT_MS,
      })).update,
    onSuccess: (update) => {
      qc.setQueryData<IncidentDetail>(keys.incident(incidentId), (old) =>
        old && !old.timeline.some((e) => e.id === update.id) ? { ...old, timeline: [...old.timeline, update] } : old,
      );
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.incident(incidentId) }),
    ...AT_ONCE,
  });
}

/* ---------- M5: deploys and API tokens ---------- */

/** The service of the demo target. */
export const DEMO_SERVICE = "demo-shop";

/** The last day's deploys of the monitor's services, newest first. */
export function useDeploys(id: string, pace: DeployPace): UseQueryResult<Deploy[]> {
  return useQuery({
    queryKey: keys.deploys(id),
    queryFn: async () => (await api<{ deploys: Deploy[] }>(`/api/v2/deploys?hours=24&monitorId=${encodeURIComponent(id)}`)).deploys,
    enabled: pace !== false,
    ...(pace && paced(pace)),
  });
}

/** The last day's slowdowns, newest first: a row per city. */
export function useRegressions(id: string, pace: DeployPace): UseQueryResult<Regression[]> {
  return useQuery({
    queryKey: keys.regressions(id),
    queryFn: async () => (await api<{ regressions: Regression[] }>(`${base(id)}/regressions?hours=24`)).regressions,
    enabled: pace !== false,
    ...(pace && paced(pace)),
  });
}

/** One click in the demo: a demo deploy, and answers that take 1.5 s longer. */
export function useDeployInDemo(): UseMutationResult<DemoState, ApiError, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      (await api<{ demo: DemoState }>("/api/v2/demo/chaos", { method: "POST", json: { mode: "slow:1500", deploy: true } })).demo,
    onSuccess: (d) => {
      qc.setQueryData(demoKey, d);
      void qc.invalidateQueries({ queryKey: keys.monitor(d.monitors.chaos) });
    },
    onError: (e) => {
      if (e.status === 429) void qc.invalidateQueries({ queryKey: demoKey });
    },
  });
}

export function useTokens(): UseQueryResult<ApiToken[]> {
  return useQuery({
    queryKey: keys.tokens,
    queryFn: async () => (await api<{ tokens: ApiToken[] }>("/api/v2/tokens")).tokens,
  });
}

/** Hands the secret to `show`. It is not in the result: results stay in the mutation cache. */
export function useCreateToken(
  show: (token: ApiToken, secret: string) => void,
): UseMutationResult<ApiToken, ApiError, { name: string; scope: TokenScope }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ name, scope }) => {
      const { token, secret } = await api<{ token: ApiToken; secret: string }>("/api/v2/tokens", {
        // Without a scope it is for deploys, also for an API that doesn't know scopes yet.
        method: "POST", json: { name, ...(scope !== "deploys:write" && { scope }) }, timeoutMs: TIMEOUT_MS,
      });
      show(token, secret);
      return token;
    },
    // Also after an error: it may have been created.
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.tokens }),
    ...AT_ONCE,
  });
}

export function useRevokeToken(): UseMutationResult<void, ApiError, string> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id) => {
      try {
        await api<void>(`/api/v2/tokens/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: TIMEOUT_MS });
      } catch (e) {
        // Revoked in another tab: what was asked for is so.
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
      qc.setQueryData<ApiToken[]>(keys.tokens, (old) => old?.filter((t) => t.id !== id));
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.tokens }),
    ...AT_ONCE,
  });
}

/* ---------- Connected apps ---------- */

export function useConnections(): UseQueryResult<Connection[]> {
  return useQuery({
    queryKey: keys.connections,
    queryFn: async () => (await api<{ connections: Connection[] }>("/api/v2/connections")).connections,
  });
}

export function useRemoveConnection(): UseMutationResult<void, ApiError, string> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id) => {
      try {
        await api<void>(`/api/v2/connections/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: TIMEOUT_MS });
      } catch (e) {
        // Removed in another tab, or by the app itself.
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
      qc.setQueryData<Connection[]>(keys.connections, (old) => old?.filter((c) => c.id !== id));
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.connections }),
    ...AT_ONCE,
  });
}

/* ---------- What connected apps changed ---------- */

const appChanges = (before = "") => api<AppChanges>(`/api/v2/app-changes${before && `?before=${encodeURIComponent(before)}`}`);

/** Newest first, a page at a time. */
export function useAppChanges(): UseInfiniteQueryResult<InfiniteData<AppChanges>, ApiError> {
  return useInfiniteQuery({
    queryKey: keys.appChangeList,
    queryFn: ({ pageParam }) => appChanges(pageParam),
    initialPageParam: "",
    getNextPageParam: (last) => (last.more ? last.changes.at(-1)?.id : undefined),
  });
}

/** How many changes that can hide an outage the user hasn't seen. Stops asking after an error: an older API has no such list. */
export function useUnseenChanges(enabled: boolean): number {
  const { data } = useQuery({
    queryKey: keys.unseenChanges,
    queryFn: async () => (await appChanges()).unseenRisky,
    enabled,
    ...SAFETY_NET,
    retry: false,
    refetchInterval: (q) => (q.state.status === "error" ? false : SAFETY_NET.refetchInterval),
  });
  return data ?? 0;
}

export function useChangesSeen(): UseMutationResult<{ unseenRisky: number }, ApiError, string> {
  const qc = useQueryClient();
  return useMutation({
    /** The id of the newest change that was on the page. */
    mutationFn: (newest) => api<{ unseenRisky: number }>("/api/v2/app-changes/seen", { method: "POST", json: { newest }, timeoutMs: TIMEOUT_MS }),
    onSuccess: ({ unseenRisky }) => {
      qc.setQueryData(keys.unseenChanges, unseenRisky);
      qc.setQueryData<InfiniteData<AppChanges>>(keys.appChangeList, (old) =>
        old && { ...old, pages: old.pages.map((p) => ({ ...p, unseenRisky })) });
    },
    ...AT_ONCE,
  });
}

export function useUndoChange(id: string): UseMutationResult<AppChange, ApiError, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      (await api<{ change: AppChange }>(`/api/v2/app-changes/${encodeURIComponent(id)}/undo`, { method: "POST", timeoutMs: TIMEOUT_MS })).change,
    onSuccess: (change) => {
      qc.setQueryData<InfiniteData<AppChanges>>(keys.appChangeList, (old) =>
        old && { ...old, pages: old.pages.map((p) => ({ ...p, changes: p.changes.map((c) => (c.id === id ? change : c)) })) });
    },
    onSettled: () => {
      // An earlier change may be possible to undo now. After an error the list says why this one isn't.
      void qc.invalidateQueries({ queryKey: keys.appChangeList });
      void qc.invalidateQueries({ queryKey: keys.monitors });
    },
    ...AT_ONCE,
  });
}
