import type { IncidentDetail, RoundRow } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { utcTime } from "./StatusCell";

const CELL: Record<string, string | undefined> = { DOWN: ex.fail, DEGRADED: ex.deg, UP: ex.ok };

type Mark = { at: number; label: string; tone: string | undefined };

/** Rounds from the incident opening to its resolution (or now), oldest first. */
export function incidentRounds(rounds: RoundRow[], inc: Pick<IncidentDetail, "openedAt" | "resolvedAt">, now: number): RoundRow[] {
  const from = Date.parse(inc.openedAt);
  const to = inc.resolvedAt ? Date.parse(inc.resolvedAt) : now;
  return rounds
    .filter((r) => {
      const t = Date.parse(r.scheduledAt);
      return t >= from && t < to;
    })
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
}

/** One cell per round between open and resolve, with markers for queued, delivered, acknowledged and resolved. */
export function IncidentStrip({ incident, rounds, now }: { incident: IncidentDetail; rounds: RoundRow[]; now: number }) {
  const cells = incidentRounds(rounds, incident, now);
  const from = Date.parse(incident.openedAt);
  const to = incident.resolvedAt ? Date.parse(incident.resolvedAt) : now;
  const span = Math.max(1, to - from);

  const first = (kind: string) => incident.timeline.find((e) => e.kind === kind);
  const count = (kind: string) => incident.timeline.filter((e) => e.kind === kind).length;
  const marks: Mark[] = [];
  const queued = first("ALERT_QUEUED");
  if (queued) marks.push({ at: Date.parse(queued.at), label: `queued ×${count("ALERT_QUEUED")}`, tone: s.mkQueued });
  const delivered = first("ALERT_DELIVERED");
  if (delivered) marks.push({ at: Date.parse(delivered.at), label: "delivered", tone: s.mkDelivered });
  if (incident.acknowledgedAt) marks.push({ at: Date.parse(incident.acknowledgedAt), label: "acknowledged", tone: s.mkAck });
  if (incident.resolvedAt) marks.push({ at: Date.parse(incident.resolvedAt), label: "resolved", tone: s.mkResolved });

  return (
    <div className={s.tl}>
      <div className={s.tlCells} style={{ ["--n" as string]: Math.max(cells.length, 1) }}>
        {cells.map((r) => (
          <i
            key={r.scheduledAt}
            className={cx(ex.cell, r.verdict ? CELL[r.verdict] : ex.none)}
            data-testid="strip-cell"
            data-verdict={r.verdict ?? "NONE"}
            title={`${utcTime(r.scheduledAt)} · ${r.verdict ?? "no verdict"}`}
          />
        ))}
      </div>
      <div className={s.tlMarks}>
        {marks.map((m, i) => {
          const x = Math.min(1, Math.max(0, (m.at - from) / span));
          return (
            <span
              key={m.label}
              className={cx(s.mk, m.tone, i % 2 === 1 && s.low, x > 0.7 && s.right)}
              style={{ left: `${x * 100}%` }}
            >
              <span>{m.label}</span>
            </span>
          );
        })}
      </div>
      <div className={s.tlAxis}>
        <span>{utcTime(incident.openedAt)}</span>
        <span>{incident.resolvedAt ? utcTime(incident.resolvedAt) : "now"}</span>
      </div>
    </div>
  );
}
