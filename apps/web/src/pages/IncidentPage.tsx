import { Link, useParams } from "react-router";
import { ApiError } from "../api/client";
import { useAcknowledge, useIncident, useRounds } from "../api/queries";
import type { IncidentDetail } from "../api/types";
import s from "../components/app.module.css";
import { EventLedger } from "../components/EventLedger";
import { IncidentStrip } from "../components/IncidentStrip";
import { formatDuration, StatusCell, utcTime } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";

/** Rounds come from the monitor; 200 covers more than an hour at the shortest interval. */
function Timeline({ incident }: { incident: IncidentDetail }) {
  const rounds = useRounds(incident.monitorId, 200);
  return (
    <section className={ex.ex} aria-label="Incident timeline">
      <div className={s.exHead}>
        <span className={s.t}>Rounds and alerts</span>
        <span className={s.m}>one cell per round</span>
      </div>
      <IncidentStrip incident={incident} rounds={rounds.data ?? []} now={Date.now()} />
    </section>
  );
}

export function IncidentPage() {
  const { id = "" } = useParams();
  const incident = useIncident(id);
  const ack = useAcknowledge(id);

  if (incident.isPending) return <p role="status">Loading…</p>;
  if (incident.isError) {
    return (
      <p role="alert">
        {incident.error instanceof ApiError && incident.error.status === 404
          ? "This incident does not exist."
          : "The incident could not be loaded."}{" "}
        <Link to="/app/incidents">Back to incidents</Link>
      </p>
    );
  }

  const inc = incident.data;
  const now = Date.now();
  const since = `since ${utcTime(inc.openedAt)} UTC`;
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
            {inc.resolvedAt ? `${utcTime(inc.openedAt)} to ${utcTime(inc.resolvedAt)} UTC · ${length}` : `${since} · ${length}`}
          </span>
        </div>
        <h1 className={s.diag}>{inc.summary ?? `${inc.monitorName} is failing from ${inc.failingRegions.join(", ")}`}</h1>
        <div className={s.facts}>
          <span>
            Detected in <b>{formatDuration(inc.timeToDetectMs)}</b>
          </span>
          <span>
            Failing <b>{inc.failingRegions.join(", ") || "none"}</b>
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
              Alerts keep their state; acknowledging tells your team someone is on it.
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
        <EventLedger events={inc.timeline} />
      </section>
    </article>
  );
}

export default IncidentPage;
