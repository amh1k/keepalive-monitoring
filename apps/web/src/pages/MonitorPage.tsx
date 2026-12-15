import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiError } from "../api/client";
import {
  keys,
  useChecks,
  useDeleteMonitor,
  useLatency,
  useMonitor,
  usePauseMonitor,
  useResumeMonitor,
  useRounds,
} from "../api/queries";
import type { CheckPoint, MonitorSummary } from "../api/types";
import { LatencyChart } from "../components/LatencyChart";
import { PhaseWaterfall } from "../components/PhaseWaterfall";
import { RegionChips } from "../components/RegionChips";
import { RoundsTable } from "../components/RoundsTable";
import { VerdictBadge } from "../components/VerdictBadge";
import type { LiveUpdate } from "../gen/keepalive/v1/events_pb";
import { applyLive, applyLiveToList, checkFromLive, mergeChecks, type MonitorData } from "../live/merge";
import { useLive } from "../live/useLive";
import styles from "./MonitorPage.module.css";

const HOUR_MS = 60 * 60_000;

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

  if (monitor.isPending) return <p role="status">Loading…</p>;
  if (monitor.isError) {
    return (
      <p role="alert">
        {monitor.error instanceof ApiError && monitor.error.status === 404
          ? "This monitor does not exist."
          : "The monitor could not be loaded."}{" "}
        <Link to="/app">Back to the dashboard</Link>
      </p>
    );
  }

  const m = monitor.data;
  const onDelete = () => {
    if (!window.confirm(`Delete "${m.name}"? Its history is deleted too.`)) return;
    del.mutate(undefined, { onSuccess: () => void navigate("/app") });
  };
  const busy = pause.isPending || resume.isPending || del.isPending;
  const actionError = pause.error ?? resume.error ?? del.error;

  return (
    <article className={styles.page}>
      <header className={styles.header}>
        <div className={styles.title}>
          <h1>{m.name}</h1>
          <a href={m.target} className={styles.target} rel="noreferrer noopener" target="_blank">
            {m.target}
          </a>
        </div>
        <div className={styles.verdict}>
          <VerdictBadge verdict={m.state?.verdict} />
          {m.pausedAt && <span className={styles.paused}>Paused</span>}
          {m.state && (
            <span className={styles.since}>since {new Date(m.state.verdictSince).toLocaleString()}</span>
          )}
        </div>
        <div className={styles.actions}>
          {m.pausedAt ? (
            <button type="button" disabled={busy} onClick={() => resume.mutate()}>
              Resume
            </button>
          ) : (
            <button type="button" disabled={busy} onClick={() => pause.mutate()}>
              Pause
            </button>
          )}
          <Link to={`/app/monitors/${m.id}/edit`} className={styles.button}>
            Edit
          </Link>
          <button type="button" className={styles.danger} disabled={busy} onClick={onDelete}>
            Delete
          </button>
        </div>
        {actionError && <p role="alert" className={styles.error}>{actionError.message}</p>}
      </header>

      <section aria-labelledby="regions-h">
        <h2 id="regions-h">Regions</h2>
        <RegionChips regions={m.regions} status={m.state?.regionStatus} />
      </section>

      <section aria-labelledby="latest-h">
        <h2 id="latest-h">Latest check</h2>
        <PhaseWaterfall latest={m.latest} />
      </section>

      <section aria-labelledby="latency-h">
        <div className={styles.sectionHead}>
          <h2 id="latency-h">Latency</h2>
          <div className={styles.toggle} role="group" aria-label="Chart window">
            <button type="button" aria-pressed={view === "hour"} onClick={() => setView("hour")}>
              Last hour
            </button>
            <button type="button" aria-pressed={view === "day"} onClick={() => setView("day")}>
              24 h
            </button>
          </div>
        </div>
        {view === "hour" ? (
          <LatencyChart view="hour" checks={checks.data ?? []} />
        ) : (
          <LatencyChart view="day" latency={latency.data ?? []} />
        )}
      </section>

      <section aria-labelledby="rounds-h">
        <h2 id="rounds-h">Recent rounds</h2>
        <RoundsTable rounds={rounds.data ?? []} />
      </section>
    </article>
  );
}

export default MonitorPage;
