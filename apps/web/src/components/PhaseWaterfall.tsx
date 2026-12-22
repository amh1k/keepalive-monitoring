import { useState } from "react";
import type { LatestResult } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import styles from "./components.module.css";
import { useCityName } from "./regions";
import { utcWhen } from "./when";

const PHASES = [
  ["dns", "dnsMs", "DNS"],
  ["connect", "connectMs", "Connect"],
  ["tls", "tlsMs", "TLS"],
  ["ttfb", "ttfbMs", "First byte"],
] as const;

type Segment = { phase: string; name: string; ms: number };

/** The phases that happened. What is left of the total is transfer time only when the first byte arrived. */
function segments(r: LatestResult, restName: string): Segment[] {
  const out: Segment[] = [];
  for (const [phase, key, name] of PHASES) {
    const ms = r[key];
    if (ms != null) out.push({ phase, name, ms });
  }
  const used = sum(out);
  if (r.totalMs != null && r.totalMs > used && (r.ok || r.ttfbMs != null)) {
    out.push({ phase: "rest", name: restName, ms: r.totalMs - used });
  }
  return out;
}

const sum = (segs: Segment[]) => segs.reduce((n, s) => n + s.ms, 0);
const ms = (n: number) => `${n.toLocaleString("en-US")} ms`;

const SHORT: Record<string, string> = {
  LATENCY_EXCEEDED: "too slow",
  KEYWORD_MISSING: "text missing",
  KEYWORD_PRESENT: "text found",
  TOO_MANY_REDIRECTS: "redirects",
  BLOCKED_UNSAFE_TARGET: "blocked",
  TIMEOUT_BODY: "cut off",
};

/** What came back, in two words: "HTTP 503", "too slow", "no answer". */
function failure(r: LatestResult): string {
  if (r.errorClass?.startsWith("HTTP_") && r.statusCode) return `HTTP ${r.statusCode}`;
  return SHORT[r.errorClass ?? ""] ?? "no answer";
}

/** The end of the shared scale: the next 1, 2, 4, 6 or 8 times a power of ten. */
function axisFor(max: number): number {
  const unit = 10 ** Math.floor(Math.log10(Math.max(10, max)));
  return ([1, 2, 4, 6, 8].find((k) => k * unit >= max) ?? 10) * unit;
}

type LaneProps = { region: string; city: string; result: LatestResult | undefined; axis: number; waiting: string; missedSince: string | null; restName: string };

function Lane({ region, city, result: r, axis, waiting, missedSince, restName }: LaneProps) {
  // The bar grows and the cell lands only for a result that arrived while the lane was on screen.
  const at = r?.scheduledAt ?? null;
  const [seen, setSeen] = useState({ at, landed: false });
  if (at !== seen.at) setSeen({ at, landed: at !== null });
  const landed = seen.landed && at !== null;

  const segs = r ? segments(r, restName) : [];
  const state = !r ? "pending" : r.ok ? "up" : "down";
  const said = !r ? waiting : !r.ok ? failure(r) : r.totalMs != null ? ms(r.totalMs) : "answered";
  const numbers = segs.map((s) => ({ phase: s.phase, text: `${s.name} ${ms(s.ms)}` }));
  if (r && !r.ok && r.totalMs != null) numbers.push({ phase: "failed", text: `Failed at ${ms(r.totalMs)}` });

  return (
    <li className={styles.lane} data-testid={`waterfall-${region}`} data-landed={landed || undefined}>
      <span className={styles.laneLabel} data-testid={`region-chip-${region}`} data-state={state}>
        <span className={styles.city}>
          <i key={at} className={cx(ex.cell, !r ? (waiting === "asking" ? ex.wait : ex.none) : r.ok ? ex.ok : ex.fail, landed && styles.land)} aria-hidden="true" />
          {city}
        </span>{" "}
        <span className={styles.said}>{said}</span>
      </span>
      <span className={styles.track} aria-hidden="true">
        {r && (
          <span key={at} className={cx(styles.bar, landed && styles.grow)}>
            {segs.map((s) => (
              <span key={s.phase} className={styles.seg} data-phase={s.phase} style={{ width: `${(s.ms / axis) * 100}%` }} />
            ))}
            {!r.ok && <span className={styles.seg} data-phase="failed" />}
          </span>
        )}
      </span>
      {r && (
        <span className={styles.under}>
          <span className={styles.numbers}>
            {numbers.map((n, i) => (
              <span key={n.phase} className={styles.number}>
                <i className={styles.swatch} data-phase={n.phase} aria-hidden="true" />
                {n.text}
                {i < numbers.length - 1 && <span className={ex.vh}>, </span>}
              </span>
            ))}
          </span>
          {!r.ok && (r.errorClass || r.errorDetail) && (
            <span className={styles.why}>
              {r.errorClass && <b>{r.errorClass}</b>} {r.errorDetail !== failure(r) && r.errorDetail}
            </span>
          )}
          {missedSince && <span className={styles.missed}>No newer answer since {missedSince} UTC.</span>}
        </span>
      )}
    </li>
  );
}

type Props = { regions: string[]; latest: LatestResult[]; intervalS: number; paused: boolean; followRedirects: boolean };

/** One lane per city: what came back, a bar of the request's phases on a shared scale, and every number in writing. */
export function PhaseWaterfall({ regions, latest, intervalS, paused, followRedirects }: Props) {
  const cityName = useCityName();
  // Results of a region that was switched off stay in the API for a day; they are not part of the round.
  const codes = regions.length > 0 ? regions : latest.map((r) => r.region);
  const shown = latest.filter((r) => codes.includes(r.region));
  const newest = Math.max(0, ...shown.map((r) => Date.parse(r.scheduledAt)));
  const restName = followRedirects ? "Redirects and transfer" : "Transfer";
  // A request that never got an answer would squash every other bar, so its wait is hatched instead of measured.
  const longest = Math.max(0, ...shown.map((r) => sum(segments(r, restName)) * (r.ok ? 1 : 1.1)));
  const axis = axisFor(longest);
  return (
    <div className={styles.waterfall}>
      <ul className={styles.lanes}>
        {codes.map((code) => {
          const r = shown.find((x) => x.region === code);
          const missed = !paused && r && newest - Date.parse(r.scheduledAt) > intervalS * 1000;
          return (
            <Lane
              key={code}
              region={code}
              city={cityName(code)}
              result={r}
              axis={axis}
              waiting={paused ? "not checked" : "asking"}
              missedSince={missed ? utcWhen(r.scheduledAt) : null}
              restName={restName}
            />
          );
        })}
      </ul>
      {shown.length > 0 && (
        <div className={styles.axis} aria-hidden="true">
          <span>0</span>
          <span>{(axis / 2).toLocaleString("en-US")}</span>
          <span>{ms(axis)}</span>
        </div>
      )}
    </div>
  );
}
