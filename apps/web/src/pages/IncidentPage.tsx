import { Link, useParams } from "react-router";
import { ApiError } from "../api/client";
import { useAcknowledge, useIncident, useRounds } from "../api/queries";
import type { IncidentDetail } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import s from "../components/app.module.css";
import { EventLedger } from "../components/EventLedger";
import { IncidentStrip } from "../components/IncidentStrip";
import { LoadError, Loading } from "../components/LoadState";
import { joinCities, useCityName } from "../components/regions";
import { formatDuration, StatusCell, utcDate, utcTime } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";

/** Rounds come from the monitor; 200 covers more than an hour at the shortest interval. */
const ROUNDS = 200;

function Timeline({ incident }: { incident: IncidentDetail }) {
  const rounds = useRounds(incident.monitorId, ROUNDS);
  return (
    <section className={ex.ex} aria-label="Incident timeline">
      <div className={s.exHead}>
        <span className={s.t}>Rounds and alerts</span>
        <span className={s.m}>one cell per round</span>
      </div>
      {rounds.data ? (
        <IncidentStrip incident={incident} rounds={rounds.data} limit={ROUNDS} now={Date.now()} />
      ) : (
        <div className={s.inEx}>
          {rounds.isError ? (
            <LoadError what="The rounds" onRetry={() => void rounds.refetch()} />
          ) : (
            <Loading rows={1} label="Loading rounds…" />
          )}
        </div>
      )}
    </section>
  );
}

export function IncidentPage() {
  const { id = "" } = useParams();
  const incident = useIncident(id);
  const ack = useAcknowledge(id);
  const city = useCityName();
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

  const inc = incident.data;
  const now = Date.now();
  // A time alone is enough on the day itself.
  const day = now - Date.parse(inc.openedAt) > 86_400_000 ? `${utcDate(inc.openedAt)}, ` : "";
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
        <h1 className={s.diag}>{inc.summary ?? `${inc.monitorName} ${inc.status === "RESOLVED" ? "failed" : "is failing"} from ${cities}`}</h1>
        <div className={s.facts}>
          <span>
            Detected in <b>{formatDuration(inc.timeToDetectMs)}</b>
          </span>
          <span>
            Failed from <b>{cities || "no city"}</b>
          </span>
          <span>
            First failure <b>{utcTime(inc.firstFailureAt)} UTC</b>
          </span>
        </div>
        {inc.status === "OPEN" && (
          <div className={s.ackbar} style={{ marginTop: 6 }}>
            <button type="button" className={cx(s.btn, s.primary)} disabled={ack.isPending} onClick={() => ack.mutate()}>
              Acknowledge
            </button>
            <span className={s.muted} style={{ fontSize: 14 }}>
              Anyone who opens the alert sees that someone is on it.
            </span>
          </div>
        )}
        {inc.status === "ACKNOWLEDGED" && inc.acknowledgedAt && (
          <span className={s.muted} style={{ fontSize: 14 }}>
            Acknowledged at {utcTime(inc.acknowledgedAt)} UTC.
          </span>
        )}
        {ack.error && (
          <p role="alert" className={s.err}>
            {ack.error.message}
          </p>
        )}
      </div>
      <Timeline incident={inc} />
      <section className={ex.ex} aria-label="Event ledger">
        <div className={s.exHead}>
          <span className={s.t}>Ledger</span>
          <span className={s.m}>UTC, oldest first</span>
        </div>
        <EventLedger events={inc.timeline} alerts={inc.alerts} />
      </section>
    </article>
  );
}

export default IncidentPage;
