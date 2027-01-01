import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiError } from "../api/client";
import {
  DEMO_SERVICE,
  keys,
  useChecks,
  useDeploys,
  useIncidents,
  useDeleteMonitor,
  useLatency,
  useMonitor,
  useRegressions,
  usePauseMonitor,
  useResumeMonitor,
  useRounds,
} from "../api/queries";
import type { CheckPoint, MonitorDetail, MonitorSummary, VerdictName } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { useMe } from "../auth/session";
import app from "../components/app.module.css";
import { CertificateLine } from "../components/CertificateLine";
import parts from "../components/components.module.css";
import { scheduleText } from "../components/cron";
import { isPortType, PORT_TYPES } from "../components/hostPort";
import { CRON_CHECK_MINUTES, HeartbeatPanel, Runs } from "../components/HeartbeatPanel";
import { Loading, LoadError } from "../components/LoadState";
import { PolicyPicker } from "../components/PolicyPicker";
import { formatDuration, StatusCell } from "../components/StatusCell";
import { LatencyChart } from "../components/LatencyChart";
import { useCityName } from "../components/regions";
import { RoundAnswer } from "../components/RoundAnswer";
import { checkMinutes, MAX_ROUNDS, scaleOf } from "../components/rounds";
import { RoundsTable } from "../components/RoundsTable";
import { RoundTimeline } from "../components/RoundTimeline";
import { groupSlowdowns, SlowdownList } from "../components/Slowdowns";
import { useFit, useRoundTimeline } from "../components/useRoundTimeline";
import { VerdictAnnouncer } from "../components/VerdictAnnouncer";
import { usePreviousVerdict, VERDICT, VerdictBadge } from "../components/VerdictBadge";
import { utcWhen } from "../components/when";
import { features } from "../features";
import { roundPath } from "../follow/address";
import type { LiveUpdate } from "../gen/keepalive/v1/events_pb";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import { applyLive, applyLiveToList, checkFromLive, mergeChecks, type MonitorData } from "../live/merge";
import { useLive } from "../live/useLive";
import styles from "./MonitorPage.module.css";

/** The table is for reading back a few rounds; the line above it reaches further. */
const TABLE_ROWS = 20;
const IS: Record<VerdictName, string> = { UP: "is up", DEGRADED: "is degraded", DOWN: "is down", UNKNOWN: "" };

/** Under the verdict, how long it has been so, or what it waits for. */
function Since({ m }: { m: MonitorDetail }) {
  const was = usePreviousVerdict(m.state?.verdict);
  const cron = m.type === "HEARTBEAT";
  if (m.pausedAt) return `since ${utcWhen(m.pausedAt)} UTC, ${cron ? "pings are not judged" : "no checks are sent"}`;
  if (cron && (!m.state || m.state.verdict === "UNKNOWN")) return `Waiting for the ${m.heartbeat?.lastPingAt ? "next" : "first"} ping`;
  if (!m.state) return "Waiting for the first round";
  return (
    <>
      since {utcWhen(m.state.verdictSince)} UTC
      {was && was !== "UNKNOWN" && <span>, was {VERDICT[was]} until then</span>}
    </>
  );
}

/** The name, and the one word that matters: the verdict, or "Paused" while nothing is checked. */
function Header({ m, children }: { m: MonitorDetail; children: ReactNode }) {
  return (
    <header className={styles.header}>
      <div className={styles.title}>
        <span className={app.kicker}>
          <Link to="/app">Dashboard</Link> / {m.name}
        </span>
        <h1>{m.name}</h1>
        {m.target !== null &&
          (isPortType(m.type) ? (
            <span className={styles.target}>{`${PORT_TYPES[m.type]}, ${m.target}`}</span>
          ) : (
            <a href={m.target} className={styles.target} rel="noreferrer noopener" target="_blank">
              {m.target}
            </a>
          ))}
        {m.type === "HEARTBEAT" && <span className={styles.target}>Cron job{m.heartbeat && `, ${scheduleText(m.heartbeat)}`}</span>}
        {features.certificates && <CertificateLine m={m} />}
      </div>
      <div className={styles.verdict}>
        {m.pausedAt ? <span className={styles.paused}>Paused</span> : <VerdictBadge verdict={m.state?.verdict} />}
        <span className={styles.since}>
          <Since m={m} />
        </span>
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

const YOUNG_MS = 10 * 60_000;
/** Everything we check ourselves has a response time to compare with what is usual. */
const measuresLatency = (m: MonitorDetail) => m.type !== "HEARTBEAT";

/** The rounds of the last hour on one line, the one the marker is on in full, and the newest ones as a table. */
function Rounds({ m, minutes, isMember }: { m: MonitorDetail; minutes: number; isMember: boolean }) {
  const [view, setView] = useState<"rounds" | "day">("rounds");
  const checks = useChecks(m.id, minutes);
  const rounds = useRounds(m.id, MAX_ROUNDS);
  const services = m.services ?? [];
  const often = !isMember && services.includes(DEMO_SERVICE) ? "demo" : "usual";
  const pace = features.deploys && services.length > 0 && often;
  const deploys = useDeploys(m.id, pace).data;
  const shown = pace ? deploys : undefined;
  const watched = features.detection && measuresLatency(m);
  const regressions = useRegressions(m.id, watched && often).data;
  const slowdowns = useMemo(() => (watched && regressions ? groupSlowdowns(regressions) : []), [watched, regressions]);
  // The chart of a new monitor is empty for its first minutes: keep asking until there is something.
  const young = Date.now() - Date.parse(m.createdAt) < YOUNG_MS;
  const marked = (shown !== undefined && shown.length > 0) || slowdowns.length > 0;
  const latency = useLatency(m.id, 24, view === "day", (marked || young) && often);
  const city = useCityName();
  const still = useMotion().paused;
  const line = useRef<HTMLDivElement>(null);
  const [trackRef, fit] = useFit();
  const t = useRoundTimeline({ monitor: m, checks: checks.data, checksAt: checks.dataUpdatedAt, rows: rounds.data, fit });

  const paused = m.pausedAt !== null;
  const { round, following } = t;
  const open = round !== null && t.isOpen(round);
  const when = round && `${utcWhen(round.at)} UTC`;
  const followed = round && open ? t.view.findLast((r) => r.row !== null) : round?.row ? round : null;
  const roundsPending = rounds.data === undefined && !rounds.isError;

  const onPick = (at: number) => {
    setView("rounds");
    t.goTo(at);
    // The line and the round are above the table: bring them into view if they are not.
    if ((line.current?.getBoundingClientRect().top ?? 0) < 0) line.current?.scrollIntoView?.({ block: "start", behavior: still ? "auto" : "smooth" });
  };

  const empty = paused
    ? `Checks are paused, and none ran in the last ${minutes === 60 ? "hour" : `${minutes / 60} hours`}.`
    : round
      ? `No round ran in the last ${minutes === 60 ? "hour" : `${minutes / 60} hours`}.`
      : "Each round will add a bar per city here. The first one hasn't finished yet.";

  return (
    <>
      <div ref={line} className={styles.line}>
        <Panel
          id="line-h"
          title={view === "rounds" ? "Recent rounds by city" : "Latency over 24 hours"}
          meta={
            <div className={styles.chartMeta}>
              <span className={parts.meta}>Times in UTC</span>
              <div className={app.seg} role="group" aria-label="What to show">
                <button type="button" aria-pressed={view === "rounds"} onClick={() => setView("rounds")}>
                  Rounds
                </button>
                <button type="button" aria-pressed={view === "day"} onClick={() => setView("day")}>
                  24 h latency
                </button>
              </div>
            </div>
          }
          load={
            view === "day"
              ? loadState(latency, "The latency of the last 24 hours", 4)
              : (loadState(checks, "The last rounds", 4) ?? (roundsPending ? loadState(rounds, "The last rounds", 4) : undefined))
          }
        >
          {view === "day" ? (
            <LatencyChart latency={latency.data ?? []} deploys={shown} slowdowns={slowdowns} checks={watched ? checks.data : undefined} young={young} />
          ) : t.view.length === 0 ? (
            <p className={parts.empty}>{empty}</p>
          ) : (
            <RoundTimeline
              rounds={t.view}
              slots={t.slots}
              index={t.index}
              following={following}
              missed={t.missed}
              paused={paused}
              regions={m.regions}
              city={city}
              isOpen={t.isOpen}
              goTo={t.goTo}
              follow={t.follow}
              trackRef={trackRef}
              deploys={shown}
              intervalS={m.intervalS}
            />
          )}
          {view === "rounds" && t.view[0] && <SlowdownList slowdowns={slowdowns.filter((d) => d.foundAt >= t.view[0]!.t)} />}
        </Panel>
      </div>

      <div className={cx(styles.top, isMember && styles.two)}>
        <Panel
          id="round-h"
          title={!following ? `The round at ${when}` : !round && !paused ? "The first round" : paused || t.view.length === 0 ? "The last round" : "This round, live"}
          meta={
            <span className={parts.meta}>
              {!following ? "Not live" : (when ?? (paused ? "Not checked yet" : "Waiting for the first answers"))}
              {/* An open round has nothing to replay yet: the last finished one stands in for it. */}
              {features.followRound && followed && (
                <Link to={roundPath(m.id, followed.at)} className={styles.follow}>
                  {followed === round ? "Follow this round" : "Follow the last round"}
                </Link>
              )}
            </span>
          }
        >
          <RoundAnswer
            round={round}
            open={open}
            following={following}
            loading={roundsPending}
            before={t.before}
            regions={m.regions}
            latest={m.latest}
            paused={paused}
            followRedirects={m.followRedirects}
            failureThreshold={m.failureThreshold}
            top={scaleOf(t.view).top}
          />
        </Panel>
        {isMember && <PolicyPicker monitorId={m.id} monitorName={m.name} certificate={m.type !== "TCP"} latencyCities={measuresLatency(m) ? m.regions.length : 0} />}
      </div>

      <Panel
        id="rounds-h"
        title="Recent rounds"
        meta={<span className={parts.meta}>Newest first, times in UTC</span>}
        load={loadState(rounds, "The recent rounds", 4)}
      >
        <RoundsTable rounds={(rounds.data ?? []).slice(0, TABLE_ROWS)} selected={round?.t ?? null} canPick={t.has} onPick={onPick} />
      </Panel>
    </>
  );
}

/** A cron job calls us: it has no cities, no request phases and no latency, only pings and runs. */
function CronJob({ m, isMember }: { m: MonitorDetail; isMember: boolean }) {
  return (
    <>
      <div className={cx(styles.top, isMember && styles.two)}>
        {m.heartbeat && <HeartbeatPanel m={m} h={m.heartbeat} />}
        {isMember && <PolicyPicker monitorId={m.id} monitorName={m.name} cron />}
      </div>
      <Runs m={m} />
    </>
  );
}

export function MonitorPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const monitor = useMonitor(id);
  const minutes = monitor.data?.type === "HEARTBEAT" ? CRON_CHECK_MINUTES : checkMinutes(monitor.data?.intervalS);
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
        old ? mergeChecks(old, add, minutes * 60_000, Date.now()) : old,
      );
      qc.setQueryData<MonitorSummary[]>(keys.monitors, (old) => (old ? applyLiveToList(old, u) : old));
    },
    [qc, id, minutes],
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

      {m.type === "HEARTBEAT" ? (
        <CronJob key={`runs-${m.id}`} m={m} isMember={isMember} />
      ) : (
        <Rounds key={`rounds-${m.id}`} m={m} minutes={minutes} isMember={isMember} />
      )}
    </article>
  );
}

export default MonitorPage;
