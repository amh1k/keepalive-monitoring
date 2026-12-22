import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiError } from "../api/client";
import {
  keys,
  useChecks,
  useIncidents,
  useDeleteMonitor,
  useLatency,
  useMonitor,
  usePauseMonitor,
  useResumeMonitor,
  useRounds,
} from "../api/queries";
import type { CheckPoint, MonitorDetail, MonitorSummary, VerdictName } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { useMe } from "../auth/session";
import app from "../components/app.module.css";
import parts from "../components/components.module.css";
import { Loading, LoadError } from "../components/LoadState";
import { PolicyPicker } from "../components/PolicyPicker";
import { formatDuration, StatusCell } from "../components/StatusCell";
import { LatencyChart } from "../components/LatencyChart";
import { PhaseWaterfall } from "../components/PhaseWaterfall";
import { RoundsTable } from "../components/RoundsTable";
import { VerdictAnnouncer } from "../components/VerdictAnnouncer";
import { usePreviousVerdict, VERDICT, VerdictBadge } from "../components/VerdictBadge";
import { utcWhen } from "../components/when";
import type { LiveUpdate } from "../gen/keepalive/v1/events_pb";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import { applyLive, applyLiveToList, checkFromLive, mergeChecks, type MonitorData } from "../live/merge";
import { useLive } from "../live/useLive";
import styles from "./MonitorPage.module.css";

const HOUR_MS = 60 * 60_000;
const IS: Record<VerdictName, string> = { UP: "is up", DEGRADED: "is degraded", DOWN: "is down", UNKNOWN: "" };

/** The name, and the one word that matters: the verdict, or "Paused" while nothing is checked. */
function Header({ m, children }: { m: MonitorDetail; children: ReactNode }) {
  const verdict = m.state?.verdict;
  const was = usePreviousVerdict(verdict);
  return (
    <header className={styles.header}>
      <div className={styles.title}>
        <span className={app.kicker}>
          <Link to="/app">Dashboard</Link> / {m.name}
        </span>
        <h1>{m.name}</h1>
        <a href={m.target} className={styles.target} rel="noreferrer noopener" target="_blank">
          {m.target}
        </a>
      </div>
      <div className={styles.verdict}>
        {m.pausedAt ? <span className={styles.paused}>Paused</span> : <VerdictBadge verdict={verdict} />}
        {m.pausedAt ? (
          <span className={styles.since}>since {utcWhen(m.pausedAt)} UTC, no checks are sent</span>
        ) : m.state ? (
          <span className={styles.since}>
            since {utcWhen(m.state.verdictSince)} UTC
            {was && was !== "UNKNOWN" && <span>, was {VERDICT[was]} until then</span>}
          </span>
        ) : (
          <span className={styles.since}>The first round is on its way</span>
        )}
      </div>
      {children}
    </header>
  );
}

/** A panel with a heading. `load` replaces its content while the data is on its way or could not be loaded. */
function Panel({ id, title, meta, load, children }: { id: string; title: string; meta?: ReactNode; load?: ReactNode; children?: ReactNode }) {
  return (
    <section className={ex.ex} aria-labelledby={id}>
      <div className={parts.head}>
        <h2 id={id}>{title}</h2>
        {meta}
      </div>
      {load ?? children}
    </section>
  );
}

/** What a panel shows instead of its content, or undefined once there is data (kept when a refresh fails). */
function loadState(q: { data: unknown; isError: boolean; refetch(): unknown }, what: string, rows: number): ReactNode {
  if (q.data !== undefined) return undefined;
  return q.isError ? (
    <div className={parts.failed}>
      <LoadError what={what} onRetry={() => void q.refetch()} />
    </div>
  ) : (
    <div className={parts.loading}>
      <Loading rows={rows} />
    </div>
  );
}

export function MonitorPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [view, setView] = useState<"hour" | "day">("hour");
  const monitor = useMonitor(id);
  const checks = useChecks(id, 60);
  const rounds = useRounds(id);
  const latency = useLatency(id, 24, view === "day");
  const pause = usePauseMonitor(id);
  const resume = useResumeMonitor(id);
  const del = useDeleteMonitor(id);
  const me = useMe();
  const isMember = me.data != null && !me.data.isGuest;
  const open = useIncidents({ status: "open", monitorId: id }, monitor.isSuccess);

  const onUpdate = useCallback(
    (u: LiveUpdate) => {
      if (u.monitorId !== id) return;
      qc.setQueryData<MonitorData>(keys.monitor(id), (old) => (old ? applyLive(old, u) : old));
      const add = u.results.filter((r) => r.result).map(checkFromLive);
      qc.setQueriesData<CheckPoint[]>({ queryKey: keys.checks(id) }, (old) =>
        old ? mergeChecks(old, add, HOUR_MS, Date.now()) : old,
      );
      qc.setQueryData<MonitorSummary[]>(keys.monitors, (old) => (old ? applyLiveToList(old, u) : old));
    },
    [qc, id],
  );
  const onReady = useCallback(() => {
    void qc.invalidateQueries({ queryKey: keys.monitor(id), exact: true });
    void qc.invalidateQueries({ queryKey: keys.checks(id) });
    void qc.invalidateQueries({ queryKey: keys.rounds(id) });
  }, [qc, id]);
  useLive(monitor.isSuccess ? [id] : [], { onUpdate, onReady });

  const m = monitor.data;
  const verdict = m?.state?.verdict;
  const gone = monitor.error instanceof ApiError && monitor.error.status === 404;
  const watched = useMemo(() => (m ? [{ id: m.id, name: m.name, verdict }] : []), [m?.id, m?.name, verdict]);
  usePageTitle(gone ? "Monitor not found" : m && `${m.name} ${m.pausedAt ? "is paused" : verdict ? IS[verdict] : ""}`.trim());

  if (gone) {
    return (
      <p role="alert">
        This monitor does not exist. <Link to="/app">Back to the dashboard</Link>
      </p>
    );
  }
  if (!m) return monitor.isError ? <LoadError what="This monitor" onRetry={() => void monitor.refetch()} /> : <Loading rows={4} />;

  const onDelete = () => {
    if (!window.confirm(`Delete "${m.name}"? Its history is deleted too.`)) return;
    del.mutate(undefined, { onSuccess: () => void navigate("/app") });
  };
  const busy = pause.isPending || resume.isPending || del.isPending;
  const actionError = pause.error ?? resume.error ?? del.error;
  const button = cx(app.btn, app.line, app.sm);

  return (
    <article className={styles.page}>
      <VerdictAnnouncer monitors={watched} />
      <Header key={m.id} m={m}>
        <div className={styles.actions}>
          {m.pausedAt ? (
            <button type="button" className={button} disabled={busy} onClick={() => resume.mutate()}>
              Resume
            </button>
          ) : (
            <button type="button" className={button} disabled={busy} onClick={() => pause.mutate()}>
              Pause
            </button>
          )}
          <Link to={`/app/monitors/${m.id}/edit`} className={button}>
            Edit
          </Link>
          <button type="button" className={cx(button, styles.danger)} disabled={busy} onClick={onDelete}>
            Delete
          </button>
          {actionError && (
            <span role="alert" className={app.err}>
              {actionError.message}
            </span>
          )}
        </div>
      </Header>

      {(open.data ?? []).slice(0, 1).map((inc) => (
        <p key={inc.id} className={styles.incident} data-testid="open-incident">
          <StatusCell status={inc.status} />
          <Link to={`/app/incidents/${inc.id}`}>{inc.summary ?? "An incident is open"}</Link>
          <span className={styles.since}>open for {formatDuration(Date.now() - Date.parse(inc.openedAt))}</span>
        </p>
      ))}

      <div className={cx(styles.top, isMember && styles.two)}>
        <Panel
          id="latest-h"
          title="The latest round"
          meta={
            <span className={parts.meta}>
              {m.asOf > 0 ? `${utcWhen(new Date(m.asOf).toISOString())} UTC` : m.pausedAt ? "Not checked yet" : "Waiting for the first answers"}
            </span>
          }
        >
          <PhaseWaterfall
            regions={m.regions}
            latest={m.latest}
            intervalS={m.intervalS}
            paused={m.pausedAt !== null}
            followRedirects={m.followRedirects}
          />
        </Panel>
        {isMember && <PolicyPicker monitorId={m.id} monitorName={m.name} />}
      </div>

      <Panel
        id="latency-h"
        title="Latency"
        meta={
          <div className={styles.chartMeta}>
            <span className={parts.meta}>Times in UTC</span>
            <div className={app.seg} role="group" aria-label="Chart window">
              <button type="button" aria-pressed={view === "hour"} onClick={() => setView("hour")}>
                Last hour
              </button>
              <button type="button" aria-pressed={view === "day"} onClick={() => setView("day")}>
                24 h
              </button>
            </div>
          </div>
        }
        load={view === "hour" ? loadState(checks, "The last hour of checks", 4) : loadState(latency, "The latency of the last 24 hours", 4)}
      >
        {view === "hour" ? (
          <LatencyChart view="hour" checks={checks.data ?? []} />
        ) : (
          <LatencyChart view="day" latency={latency.data ?? []} />
        )}
      </Panel>

      <Panel
        id="rounds-h"
        title="Recent rounds"
        meta={<span className={parts.meta}>Newest first, times in UTC</span>}
        load={loadState(rounds, "The recent rounds", 4)}
      >
        <RoundsTable rounds={rounds.data ?? []} />
      </Panel>
    </article>
  );
}

export default MonitorPage;
