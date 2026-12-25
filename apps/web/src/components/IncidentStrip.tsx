import type { IncidentDetail, RoundRow, VerdictName } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { cronCause, runOf } from "./cron";
import { utcDate, utcTime } from "./StatusCell";
import { VERDICT } from "./VerdictBadge";

const CELL: Partial<Record<VerdictName, string>> = { DOWN: ex.fail, DEGRADED: ex.deg, UP: ex.ok };

type Mark = { at: number; label: string; tone: string | undefined };

/** When the trouble began: the first failed round, which comes before the round that opened the incident. */
const began = (inc: Pick<IncidentDetail, "firstFailureAt" | "openedAt">) =>
  Math.min(Date.parse(inc.firstFailureAt), Date.parse(inc.openedAt));

/** Rounds from the first failure to the resolution (or now), oldest first. */
export function incidentRounds(rounds: RoundRow[], inc: Pick<IncidentDetail, "firstFailureAt" | "openedAt" | "resolvedAt">, now: number): RoundRow[] {
  const from = began(inc);
  const to = inc.resolvedAt ? Date.parse(inc.resolvedAt) : now;
  return rounds
    .filter((r) => {
      const t = Date.parse(r.scheduledAt);
      return t >= from && t < to;
    })
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
}

/** Why an incident has no cells to draw. */
function emptyReason(incident: IncidentDetail, rounds: RoundRow[], runs: boolean): string {
  const word = runs ? "run" : "round";
  if (!incident.resolvedAt) return `No ${word} has finished since the incident opened.`;
  const oldest = rounds.map((r) => r.scheduledAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  if (oldest && Date.parse(oldest) > Date.parse(incident.openedAt)) {
    return `This incident is older than the ${word}s this page loads, which start on ${utcDate(oldest)} at ${utcTime(oldest)} UTC. Its events are in the event log below.`;
  }
  return `There are no ${word}s to show for this incident. Its events are in the event log below.`;
}

/** One cell per round from the first failure to the resolution, with markers for queued, delivered, acknowledged and resolved. */
export function IncidentStrip({ incident, rounds, limit, now }: {
  incident: IncidentDetail;
  /** The monitor's latest rounds, at most `limit`. */
  rounds: RoundRow[];
  limit: number;
  now: number;
}) {
  const cells = incidentRounds(rounds, incident, now);
  const runs = cronCause(incident) !== null;
  if (cells.length === 0) return <p className={s.empty} style={{ margin: 0 }}>{emptyReason(incident, rounds, runs)}</p>;

  // A full page of rounds that all belong to the incident: its start was not loaded, so the axis starts later.
  const cut = rounds.length >= limit && rounds.every((r) => Date.parse(r.scheduledAt) >= began(incident));
  const start = cut ? cells[0]!.scheduledAt : new Date(began(incident)).toISOString();
  const from = Date.parse(start);
  const to = incident.resolvedAt ? Date.parse(incident.resolvedAt) : now;
  // A long incident still fits a phone: the cells touch instead of pushing the page wider.
  const gap = cells.length > 100 ? 0 : cells.length > 40 ? 1 : 3;
  const span = Math.max(1, to - from);

  const first = (kind: string) => incident.timeline.find((e) => e.kind === kind);
  const count = (kind: string) => incident.timeline.filter((e) => e.kind === kind).length;
  const marks: Mark[] = [];
  const queued = first("ALERT_QUEUED");
  if (queued) marks.push({ at: Date.parse(queued.at), label: `${count("ALERT_QUEUED")} queued`, tone: s.mkQueued });
  const delivered = first("ALERT_DELIVERED");
  if (delivered) marks.push({ at: Date.parse(delivered.at), label: "delivered", tone: s.mkDelivered });
  if (incident.acknowledgedAt) marks.push({ at: Date.parse(incident.acknowledgedAt), label: "acknowledged", tone: s.mkAck });
  if (incident.resolvedAt) marks.push({ at: Date.parse(incident.resolvedAt), label: "resolved", tone: s.mkResolved });

  const shown = marks.filter((m) => m.at >= from);

  return (
    <div className={s.tl}>
      {cut && <p className={s.tlNote}>The strip starts at {utcTime(start)} UTC. Earlier {runs ? "runs" : "rounds"} are not loaded here.</p>}
      <div className={cx(s.tlCells, gap < 3 && s.dense)} style={{ ["--n" as string]: cells.length, gap }}>
        {cells.map((r) => (
          <i
            key={r.scheduledAt}
            className={cx(ex.cell, (r.verdict && CELL[r.verdict]) ?? (runs || !r.verdict ? ex.none : undefined))}
            data-testid="strip-cell"
            data-verdict={r.verdict ?? "NONE"}
            title={`${utcTime(r.scheduledAt)} UTC: ${runs ? runOf(r, null).word : r.verdict ? VERDICT[r.verdict] : "no verdict"}`}
          />
        ))}
      </div>
      <div className={s.tlMarks} style={{ ["--marks" as string]: shown.length }}>
        {shown.map((m, i) => {
          const x = Math.min(1, Math.max(0, (m.at - from) / span));
          return (
            <span
              key={m.label}
              className={cx(s.mk, m.tone, x > 0.7 && s.right)}
              style={{ left: `${x * 100}%`, ["--row" as string]: i }}
            >
              <span>{m.label}</span>
            </span>
          );
        })}
      </div>
      <div className={s.tlAxis}>
        <span>{utcTime(start)} UTC</span>
        <span>{incident.resolvedAt ? `${utcTime(incident.resolvedAt)} UTC` : "now"}</span>
      </div>
    </div>
  );
}
