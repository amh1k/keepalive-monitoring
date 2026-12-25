import { useState } from "react";
import type { LatestResult } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import styles from "./components.module.css";
import { useCityName } from "./regions";
import { axisFor, cellState, failure, ms, PHASE_ORDER, segments, sum, type Answer, type CellState, type Round } from "./rounds";
import { utcWhen } from "./when";

const CELL: Record<CellState, string> = { pass: ex.ok!, fail: ex.fail!, wait: ex.wait!, none: ex.none!, out: ex.none! };
const CHIP: Record<CellState, string> = { pass: "up", fail: "down", wait: "pending", none: "none", out: "none" };

type LaneProps = {
  region: string;
  city: string;
  /** The round's time, or null before the first one. */
  at: number | null;
  state: CellState;
  answer: Answer | undefined;
  axis: number;
  following: boolean;
  waiting: string;
  missedSince: string | null;
  restName: string;
};

function Lane({ region, city, at, state, answer: a, axis, following, waiting, missedSince, restName }: LaneProps) {
  // The cell lands and the bar takes its time only for an answer that arrived while the newest round was on screen.
  const got = a ? at : null;
  const [seen, setSeen] = useState({ got, at, following, landed: false });
  if (got !== seen.got || at !== seen.at || following !== seen.following) {
    const arrived = following && seen.following && got !== null && got !== seen.got && got >= (seen.at ?? 0);
    setSeen({ got, at, following, landed: arrived || (seen.landed && got === seen.got) });
  }
  const { landed } = seen;

  const segs = a ? segments(a, restName) : [];
  const failed = state === "fail";
  const said =
    state === "wait" ? waiting : state === "out" ? "not asked" : state === "none" ? "no answer" : failed ? failure(a!) : a!.totalMs != null ? ms(a!.totalMs) : "answered";
  const numbers = segs.map((s) => ({ phase: s.phase as string, text: `${s.name} ${ms(s.ms)}` }));
  if (failed && a!.totalMs != null) numbers.push({ phase: "failed", text: `Failed at ${ms(a!.totalMs)}` });
  const detail = a?.errorDetail && (!failed || a.errorDetail !== failure(a)) ? a.errorDetail : null;

  let start = 0;
  const bars = PHASE_ORDER.map((phase) => {
    const seg = segs.find((s) => s.phase === phase);
    const from = start;
    const len = seg ? Math.max(seg.ms / axis, 0.003) : 0;
    start += len;
    return { phase, from, len, on: seg !== undefined };
  });

  return (
    <li className={styles.lane} data-testid={`waterfall-${region}`} data-landed={landed || undefined}>
      <span className={styles.laneLabel} data-testid={`region-chip-${region}`} data-state={CHIP[state]}>
        <span className={styles.city}>
          <i key={landed ? got : "still"} className={cx(ex.cell, waiting === "asking" || state !== "wait" ? CELL[state] : ex.none, landed && styles.land)} aria-hidden="true" />
          {city}
        </span>{" "}
        <span className={styles.said}>{said}</span>
      </span>
      {/* Every phase is always there and only its place and length change, so one round grows or shrinks into the next. */}
      <span className={styles.track} aria-hidden="true" data-track data-end={Math.min(1, start)}>
        <span className={cx(styles.seg, styles.hatch)} data-phase={failed ? "failed" : undefined} />
        {bars.map((b) => (
          <span
            key={b.phase}
            className={cx(styles.seg, styles[b.phase])}
            data-phase={b.on ? b.phase : undefined}
            style={{ transform: `translateX(${b.from * 100}%) scaleX(${b.len})` }}
          />
        ))}
      </span>
      {/* The line for the numbers is kept while a city is still asked, so an answer moves nothing below it. */}
      <span className={styles.under}>
        {numbers.length > 0 && (
          <span className={styles.numbers}>
            {numbers.map((n, i) => (
              <span key={n.phase} className={styles.number}>
                <i className={cx(styles.swatch, styles[n.phase === "failed" ? "hatch" : n.phase])} data-phase={n.phase} aria-hidden="true" />
                {n.text}
                {i < numbers.length - 1 && <span className={ex.vh}>, </span>}
              </span>
            ))}
          </span>
        )}
        {a && !a.ok && (a.errorClass || detail) && (
          <span className={styles.why}>
            {a.errorClass && <b>{a.errorClass}</b>} {detail}
          </span>
        )}
        {missedSince && <span className={styles.missed}>No newer answer since {missedSince} UTC.</span>}
      </span>
    </li>
  );
}

type Props = {
  round: Round | null;
  open: boolean;
  /** The newest round is shown, and the next one will replace it. */
  following: boolean;
  regions: string[];
  latest: LatestResult[];
  paused: boolean;
  followRedirects: boolean;
  /** The scale of the line above, so bars can be compared from round to round. */
  top: number;
};

/** One lane per city: what came back, a bar of the request's phases on a shared scale, and every number in writing. */
export function PhaseWaterfall({ round, open, following, regions, latest, paused, followRedirects, top }: Props) {
  const still = useMotion().paused;
  const cityName = useCityName();
  const codes = round ? round.expected : regions;
  const restName = followRedirects ? "Redirects and transfer" : "Transfer";
  // A request that never got an answer would squash every other bar, so its wait is hatched instead of measured.
  const longest = Math.max(0, ...Object.values(round?.answers ?? {}).map((a) => sum(segments(a, restName)) * (a.ok ? 1 : 1.1)));
  const axis = Math.max(top, axisFor(longest));
  return (
    <div className={styles.waterfall} data-still={still || undefined}>
      <ul className={styles.lanes}>
        {codes.map((code) => {
          const state = round ? cellState(round, code, open) : "wait";
          const last = latest.find((r) => r.region === code);
          const missed = following && !paused && round && state === "none" && !round.answers[code] && last && Date.parse(last.scheduledAt) < round.t;
          return (
            <Lane
              key={code}
              region={code}
              city={cityName(code)}
              at={round?.t ?? null}
              state={state}
              answer={round?.answers[code]}
              axis={axis}
              following={following}
              waiting={!round && paused ? "not checked" : "asking"}
              missedSince={missed ? utcWhen(last.scheduledAt) : null}
              restName={restName}
            />
          );
        })}
      </ul>
      {round && (
        <div className={styles.axis} aria-hidden="true">
          <span>0</span>
          <span>{(axis / 2).toLocaleString("en-US")}</span>
          <span>{ms(axis)}</span>
        </div>
      )}
    </div>
  );
}
