import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Link, useParams } from "react-router";
import { ApiError } from "../api/client";
import { keys, useAcknowledge, useIncident, useRounds } from "../api/queries";
import type { IncidentDetail, RoundRow } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { AlertPath } from "../components/AlertPath";
import s from "../components/app.module.css";
import { cronCause } from "../components/cron";
import { EventLedger } from "../components/EventLedger";
import { incidentPath } from "../components/incidentPath";
import { IncidentStrip } from "../components/IncidentStrip";
import { LoadError, Loading } from "../components/LoadState";
import { PublicUpdate } from "../components/PublicUpdate";
import { joinCities, useCityName } from "../components/regions";
import { formatDuration, StatusCell, utcDate, utcTime } from "../components/StatusCell";
import { utcWhen } from "../components/when";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import { useLive } from "../live/useLive";

/** Rounds come from the monitor; 200 covers more than an hour at the shortest interval. */
const ROUNDS = 200;

/** Messages leave within seconds of an event, so the page looks often, but only for this long after one. */
const SENDING_POLL_MS = 2000;
const SENDING_WINDOW_MS = 2 * 60_000;

type Rounds = ReturnType<typeof useRounds>;

function Timeline({ incident, rounds }: { incident: IncidentDetail; rounds: Rounds }) {
  const word = cronCause(incident) ? "run" : "round";
  return (
    <section className={ex.ex} aria-label="Incident timeline">
      <div className={s.exHead}>
        <span className={s.t}>{word === "run" ? "Runs" : "Rounds"} and alerts</span>
        <span className={s.m}>one cell per {word}</span>
      </div>
      {rounds.data ? (
        <IncidentStrip incident={incident} rounds={rounds.data} limit={ROUNDS} now={Date.now()} />
      ) : (
        <div className={s.inEx}>
          {rounds.isError ? (
            <LoadError what={`The ${word}s`} onRetry={() => void rounds.refetch()} />
          ) : (
            <Loading rows={1} label={`Loading ${word}s…`} />
          )}
        </div>
      )}
    </section>
  );
}

/** Why the path ends at the incident: nobody to tell, or the channels are gone. */
function NoChannels({ incident }: { incident: IncidentDetail }) {
  if (incident.timeline.some((e) => e.kind === "ALERT_QUEUED")) return "The channels that were alerted have since been deleted.";
  return (
    <>
      This monitor had no alert channels, so no alert was sent.{" "}
      <Link to={`/app/monitors/${incident.monitorId}`}>Choose alert channels</Link>
    </>
  );
}

function Path({ incident, rounds, pressedAt }: { incident: IncidentDetail; rounds: Rounds; pressedAt: { x: number; y: number } | null }) {
  const path = useMemo(() => incidentPath(incident, rounds.data), [incident, rounds.data]);
  return (
    <section className={ex.ex} aria-label="Alert delivery">
      <div className={ex.head}>
        <span className={ex.title}>Alert delivery</span>
        <span className={ex.meta}>Times are in UTC</span>
      </div>
      {/* A new key once the rounds are in: learning which rounds they were is not news to play. */}
      <AlertPath key={rounds.data ? "rounds" : "no rounds"} {...path} empty={<NoChannels incident={incident} />} pressedAt={pressedAt} />
    </section>
  );
}

/** What the time to open counts from: the first failure we saw. The site may have broken any time before it. */
const COUNTS_FROM = { missed: "the deadline", failed: "the job's report" } as const;

/** The check right before the first failed one, when it is loaded and was good: the site broke after it. */
function lastGoodCheck(inc: IncidentDetail, rounds: RoundRow[] = []): RoundRow | null {
  const before = rounds
    .filter((r) => r.verdict && r.verdict !== "UNKNOWN" && Date.parse(r.scheduledAt) < Date.parse(inc.firstFailureAt))
    .sort((a, b) => Date.parse(b.scheduledAt) - Date.parse(a.scheduledAt))[0];
  return before?.verdict === "UP" ? before : null;
}

/** The heading when the incident has no summary. */
function fallback(inc: IncidentDetail, cities: string): string {
  const cause = cronCause(inc);
  if (cause === "missed") return `No ping from ${inc.monitorName} came in time`;
  if (cause === "failed") return `${inc.monitorName} reported a failure`;
  return `${inc.monitorName} ${inc.status === "RESOLVED" ? "failed" : "is failing"} from ${cities}`;
}

/** Keeps the incident fresh: every live round of its monitor, and every 2 s while a message is on its way. */
function useFreshIncident(inc: IncidentDetail) {
  const qc = useQueryClient();
  // The rounds first, so the path knows which rounds closed the incident when it hears that it closed.
  const refetch = useCallback(async () => {
    await qc.invalidateQueries({ queryKey: keys.rounds(inc.monitorId) });
    await qc.invalidateQueries({ queryKey: keys.incident(inc.id) });
  }, [qc, inc.id, inc.monitorId]);
  // A resolved incident never changes again, apart from its messages.
  useLive(inc.resolvedAt ? [] : [inc.monitorId], { onUpdate: () => void refetch(), onReady: () => void refetch() });

  const onItsWay = inc.alerts.some((a) => a.status === "PENDING" || a.status === "SENDING");
  const until = Date.parse(inc.resolvedAt ?? inc.openedAt) + SENDING_WINDOW_MS;
  useEffect(() => {
    if (!onItsWay) return;
    const t = setInterval(() => {
      if (Date.now() > until) clearInterval(t);
      else if (!document.hidden) void qc.invalidateQueries({ queryKey: keys.incident(inc.id) });
    }, SENDING_POLL_MS);
    return () => clearInterval(t);
  }, [qc, inc.id, onItsWay, until]);
}

function Incident({ inc }: { inc: IncidentDetail }) {
  const rounds = useRounds(inc.monitorId, ROUNDS);
  const ack = useAcknowledge(inc.id);
  const city = useCityName();
  const [pressedAt, setPressedAt] = useState<{ x: number; y: number } | null>(null);
  const acked = useRef<HTMLSpanElement>(null);
  useFreshIncident(inc);

  // The pressed button is gone once it worked, so what replaced it takes the focus.
  useEffect(() => {
    if (pressedAt && inc.status === "ACKNOWLEDGED") acked.current?.focus({ preventScroll: true });
  }, [pressedAt, inc.status]);

  const acknowledge = (e: MouseEvent<HTMLButtonElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    setPressedAt({ x: b.left + b.width / 2 + window.scrollX, y: b.top + b.height / 2 + window.scrollY });
    ack.mutate();
  };

  const now = Date.now();
  // A time alone is enough on the day itself.
  const day = now - Date.parse(inc.openedAt) > 86_400_000 ? `${utcDate(inc.openedAt)}, ` : "";
  const cause = cronCause(inc);
  const lastGood = cause ? null : lastGoodCheck(inc, rounds.data);
  const cities = joinCities(inc.failingRegions.map(city));
  const length = formatDuration(inc.durationMs ?? now - Date.parse(inc.openedAt));
  return (
    <article className={s.screen}>
      <div style={{ display: "grid", gap: 12 }}>
        <span className={s.kicker}>
          <Link to="/app/incidents">Incidents</Link> / <Link to={`/app/monitors/${inc.monitorId}`}>{inc.monitorName}</Link>
        </span>
        <div className={s.ackbar}>
          <StatusCell status={inc.status} testId="incident-status" />
          <span className={cx(s.mono, s.muted)} style={{ fontSize: 13 }}>
            {inc.resolvedAt ? `${day}${utcTime(inc.openedAt)} to ${utcTime(inc.resolvedAt)} UTC, ${length}` : `since ${day}${utcTime(inc.openedAt)} UTC, ${length} so far`}
          </span>
        </div>
        <h1 className={s.diag}>{inc.summary ?? fallback(inc, cities)}</h1>
        <div className={s.facts}>
          <span>
            Opened <b>{formatDuration(inc.timeToDetectMs)}</b> after {cause ? COUNTS_FROM[cause] : "the first failed check"}
          </span>
          {!cause && (
            <span>
              Failed from <b>{cities || "no city"}</b>
            </span>
          )}
          {lastGood && (
            <span>
              Last good check <b>{utcTime(lastGood.scheduledAt)} UTC</b>
            </span>
          )}
          <span>
            {/* A missed run's first failure is the deadline that passed. */}
            {cause === "missed" ? "Expected by" : cause ? "Reported at" : "First failed check"} <b>{utcTime(inc.firstFailureAt)} UTC</b>
          </span>
          {features.deploys && inc.suspectedDeploy && (
            <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
              Deploy <b>{`${inc.suspectedDeploy.service} ${inc.suspectedDeploy.version}`}</b> at <b>{utcWhen(inc.suspectedDeploy.deployedAt)} UTC</b>
            </span>
          )}
        </div>
        {inc.status === "OPEN" && (
          <div className={s.ackbar} style={{ marginTop: 6 }}>
            <button type="button" className={cx(s.btn, s.primary)} disabled={ack.isPending} onClick={acknowledge}>
              Acknowledge
            </button>
            <span className={s.muted} style={{ fontSize: 14 }}>
              This shows everyone who opens the alert that it is being handled.
            </span>
          </div>
        )}
        {inc.status === "ACKNOWLEDGED" && inc.acknowledgedAt && (
          // As tall as the button it replaces, so the path below stays where it is.
          <span ref={acked} tabIndex={-1} className={s.muted} style={{ fontSize: 14, minHeight: 44, marginTop: 6, alignContent: "center" }}>
            Acknowledged at {utcTime(inc.acknowledgedAt)} UTC.
          </span>
        )}
        {ack.error && (
          <p role="alert" className={s.err}>
            {ack.error.message}
          </p>
        )}
      </div>
      <Path incident={inc} rounds={rounds} pressedAt={pressedAt} />
      <Timeline incident={inc} rounds={rounds} />
      {features.statusPages && <PublicUpdate incident={inc} />}
      <section className={ex.ex} aria-label="Event log">
        <div className={s.exHead}>
          <span className={s.t}>Events</span>
          <span className={s.m}>UTC, oldest first</span>
        </div>
        <EventLedger events={inc.timeline} alerts={inc.alerts} />
      </section>
    </article>
  );
}

export function IncidentPage() {
  const { id = "" } = useParams();
  const incident = useIncident(id);
  usePageTitle(incident.data ? `${incident.data.monitorName} ${incident.data.status === "RESOLVED" ? "incident resolved" : "is down"}` : "Incident");

  if (incident.isPending) return <Loading rows={4} />;
  if (!incident.data) {
    if (incident.error instanceof ApiError && incident.error.status === 404) {
      return (
        <p role="alert">
          This incident does not exist. <Link to="/app/incidents">Back to incidents</Link>
        </p>
      );
    }
    return <LoadError what="The incident" onRetry={() => void incident.refetch()} />;
  }
  return <Incident key={incident.data.id} inc={incident.data} />;
}

export default IncidentPage;
