import { Link, useSearchParams } from "react-router";
import { useIncidents, useMonitors } from "../api/queries";
import type { Incident } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import s from "../components/app.module.css";
import { CAUSE, cronCause, sentence } from "../components/cron";
import { LoadError, Loading } from "../components/LoadState";
import { joinCities, useCityName } from "../components/regions";
import { formatDuration, StatusCell } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";

/** The list strip draws an incident's length in one-minute cells, at most 24 (the list has no rounds). */
const MAX_CELLS = 24;

function MiniStrip({ inc, now }: { inc: Incident; now: number }) {
  const ms = inc.durationMs ?? now - Date.parse(inc.openedAt);
  const n = Math.min(MAX_CELLS, Math.max(1, Math.ceil(ms / 60_000)));
  const tone = inc.status === "RESOLVED" ? ex.ok : inc.status === "ACKNOWLEDGED" ? s.ack : ex.fail;
  return (
    <span className={s.miniStrip} aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <i key={i} className={cx(ex.cell, inc.status === "RESOLVED" && i < n - 1 ? ex.fail : tone)} />
      ))}
    </span>
  );
}

const day = (iso: string, now: number) =>
  now - Date.parse(iso) < 86_400_000
    ? `${new Date(iso).toISOString().slice(11, 16)} UTC`
    : new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

/** The line under the name when the incident has no summary. */
function fallback(inc: Incident, city: (code: string) => string): string {
  const cause = cronCause(inc);
  if (cause) return sentence(CAUSE[cause]);
  return `${inc.status === "RESOLVED" ? "Failed" : "Failing"} from ${joinCities(inc.failingRegions.map(city))}`;
}

/** Unresolved first, then newest first. */
function order(list: Incident[]): Incident[] {
  const rank = (i: Incident) => (i.status === "RESOLVED" ? 1 : 0);
  return [...list].sort((a, b) => rank(a) - rank(b) || Date.parse(b.openedAt) - Date.parse(a.openedAt));
}

export function Incidents() {
  const [params, setParams] = useSearchParams();
  const show = params.get("show") === "all" ? "all" : "open";
  const monitorId = params.get("monitor") ?? undefined;
  const incidents = useIncidents({ status: show, ...(monitorId ? { monitorId } : {}) });
  const monitors = useMonitors();
  const city = useCityName();
  const now = Date.now();
  usePageTitle("Incidents");

  const set = (key: string, value: string | null) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (value == null) n.delete(key);
        else n.set(key, value);
        return n;
      },
      { replace: true },
    );

  const list = order(incidents.data ?? []);
  return (
    <section className={s.screen}>
      <div className={s.screenTitle}>
        <h1>Incidents</h1>
        <div className={s.filters}>
          <div className={s.seg} role="group" aria-label="Show">
            <button type="button" aria-pressed={show === "open"} onClick={() => set("show", null)}>
              Open
            </button>
            <button type="button" aria-pressed={show === "all"} onClick={() => set("show", "all")}>
              All
            </button>
          </div>
          <select
            className={s.input}
            style={{ width: "auto", height: 34, fontSize: 13 }}
            aria-label="Monitor"
            value={monitorId ?? ""}
            onChange={(e) => set("monitor", e.target.value || null)}
          >
            <option value="">All monitors</option>
            {(monitors.data ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {incidents.isPending && <Loading />}
      {incidents.isError && <LoadError what="The incidents" onRetry={() => void incidents.refetch()} />}
      {incidents.isSuccess && list.length === 0 && (
        <div className={cx(ex.ex, s.empty)}>
          <p style={{ margin: 0, color: "var(--text)" }}>No incidents</p>
          <p style={{ margin: "4px 0 0", fontSize: 14, maxWidth: "62ch" }}>
            {show === "open" ? "None is open right now." : "None yet."} By default, an incident opens after two failed rounds in a row. A round fails when most of the cities fail.
            {monitors.data?.some((m) => m.type === "HEARTBEAT") && " A cron job's incident opens at its first missed or failed run."}
          </p>
        </div>
      )}
      {list.length > 0 && (
        <div className={ex.ex}>
          <ul className={s.list}>
            {list.map((inc) => (
              <li key={inc.id} className={s.inc} data-testid={`incident-row-${inc.id}`} data-status={inc.status}>
                <StatusCell status={inc.status} />
                <span className={s.who}>
                  <Link to={`/app/incidents/${inc.id}`}>{inc.monitorName}</Link>
                  <span>{inc.summary ?? fallback(inc, city)}</span>
                </span>
                <span className={s.stripCol}>
                  <MiniStrip inc={inc} now={now} />
                  <span className={s.dur}>
                    {formatDuration(inc.durationMs ?? now - Date.parse(inc.openedAt))}
                    {inc.status !== "RESOLVED" && " so far"}
                  </span>
                </span>
                <span className={s.ttd}>
                  <span>{formatDuration(inc.timeToDetectMs)}</span>
                  <small>after first failure</small>
                  <small>{day(inc.openedAt, now)}</small>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export default Incidents;
