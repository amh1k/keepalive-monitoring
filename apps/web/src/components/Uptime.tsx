import type { Availability, PeriodAvailability } from "../api/uptime";
import { useUptime } from "../api/uptime";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import parts from "./components.module.css";
import { roughly } from "./cron";
import { Loading, LoadError } from "./LoadState";
import s from "./Uptime.module.css";

/** As on the status page: two decimals, or "100%" when nothing failed. */
export const percent = (a: number): string => (a === 100 ? "100%" : `${a.toFixed(2)}%`);
const number = (n: number): string => n.toLocaleString("en-US");
const count = (n: number, word: string): string => `${number(n)} ${word}${n === 1 ? "" : "s"}`;

/** How many failed. A cron job's round is one run. */
function failures(a: Availability, cron: boolean): string {
  const all = a.passed + a.failed;
  if (a.failed === 0) return cron ? `${all === 1 ? "The only run" : `All ${number(all)} runs`} succeeded` : "No failed rounds";
  return cron ? `${number(a.failed)} of ${count(all, "run")} missed or failed` : `${number(a.failed)} of ${count(all, "round")} failed`;
}

function incidents(p: PeriodAvailability): string {
  if (p.incidents === 0) return "No incidents";
  return count(p.incidents, "incident") + (p.incidentMs === null ? "" : `, about ${roughly(p.incidentMs)}${p.incidents > 1 ? " in total" : ""}`);
}

const PERIOD = { "24h": "24 hours", "7d": "7 days", "30d": "30 days", "90d": "90 days" } as const;

function Period({ p, cron }: { p: PeriodAvailability; cron: boolean }) {
  const known = p.availability !== null;
  const lines = [
    known && p.covers && `${p.covers} of data`,
    known && failures(p, cron),
    (p.failed > 0 || p.incidents > 0) && incidents(p),
    p.unknown > 0 && (cron ? `${count(p.unknown, "run")} not judged` : `${count(p.unknown, "round")} without a result`),
  ].filter((line) => typeof line === "string");
  return (
    <div className={s.period} data-testid={`uptime-${p.period}`}>
      <dt>{PERIOD[p.period]}</dt>
      <dd className={cx(s.value, !known && s.none)}>{p.availability === null ? "No data" : percent(p.availability)}</dd>
      {lines.length > 0 && (
        <dd>
          {lines.map((line) => (
            <span key={line} className={s.line}>
              {line}
            </span>
          ))}
        </dd>
      )}
    </div>
  );
}

/** The share of rounds that passed over four periods, with the incidents in each. */
export function UptimePanel({ monitorId, cron }: { monitorId: string; cron: boolean }) {
  const { data, isError, refetch } = useUptime(monitorId);
  return (
    <section className={ex.ex} aria-labelledby="uptime-h">
      <div className={parts.head}>
        <h2 id="uptime-h">{cron ? "Successful runs" : "Availability"}</h2>
        <span className={parts.meta}>Updated every 5 minutes</span>
      </div>
      {data ? (
        <>
          <dl className={s.periods}>
            {data.map((p) => (
              <Period key={p.period} p={p} cron={cron} />
            ))}
          </dl>
          <p className={s.note}>
            {cron
              ? "Each ping counts as one run, and so does each missed one. "
              : "The share of rounds that passed; degraded ones count as passed. An incident lasts from its first failed round until it is resolved; hours without a result are left out. "}
            Days are in UTC and include today.
          </p>
        </>
      ) : isError ? (
        <div className={parts.failed}>
          <LoadError what={cron ? "The successful runs" : "The availability"} onRetry={() => void refetch()} />
        </div>
      ) : (
        <div className={parts.loading}>
          <Loading rows={2} />
        </div>
      )}
    </section>
  );
}

/** A dashboard row's number for 30 days. Undefined while it loads; "failed" when it could not be loaded. */
export function UptimeCell({ a, cron }: { a: Availability | "failed" | undefined; cron: boolean }) {
  if (a === undefined) return null;
  const known = a !== "failed" && a.availability !== null ? a : null;
  const more = known && (cron ? `${number(known.passed)} of ${count(known.passed + known.failed, "run")}` : known.covers && `${known.covers} of data`);
  return (
    <>
      <span className={s.label}>{cron ? "Successful runs" : "Availability"}, 30 days: </span>
      <span className={known ? s.share : undefined}>{known ? percent(known.availability!) : a === "failed" ? "Not loaded" : "No data"}</span>
      {more && <span className={s.more}>{more}</span>}
    </>
  );
}
