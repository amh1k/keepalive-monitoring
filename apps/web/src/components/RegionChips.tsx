import { useState, type CSSProperties } from "react";
import type { RegionStatus } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./CellVotes.module.css";
import { useCityName } from "./regions";

/** How often a value has changed since it was first shown. */
export function useChanges(value: string): number {
  const [seen, setSeen] = useState({ value, n: 0 });
  if (seen.value === value) return seen.n;
  const next = { value, n: seen.n + 1 };
  setSeen(next);
  return next.n;
}

function Vote({ code, answer, lane }: { code: string; answer: RegionStatus[string] | undefined; lane: number }) {
  const city = useCityName()(code);
  const state = !answer ? "pending" : answer.ok ? "up" : "down";
  const text = !answer ? "waiting" : !answer.ok ? "failed" : answer.ms !== undefined ? `${answer.ms} ms` : "passed";
  const changes = useChanges(`${state} ${text}`);
  return (
    <li className={s.vote} data-testid={`region-chip-${code}`} data-state={state} style={{ "--lane": lane } as CSSProperties}>
      {/* A new key per answer, so each one lands. The first ones shown are already there. */}
      <i
        key={changes}
        className={cx(ex.cell, s.cell, !answer ? ex.none : answer.ok ? ex.ok : ex.fail, changes > 0 && s.land)}
        aria-hidden="true"
      />
      <span className={s.city}>{city}</span>
      <span className={s.ms}>{text}</span>
    </li>
  );
}

/**
 * Each city's latest answer: hollow until its first one, then it lands when it changes. On a wide
 * screen these are the labels of the history's lanes, so each city stands on the line it has there.
 */
export function RegionChips({ codes, lanes, status }: { codes: string[]; lanes: string[]; status: RegionStatus | undefined }) {
  if (codes.length === 0) return null;
  return (
    <ul className={s.votes} aria-label="Cities">
      {codes.map((code) => (
        <Vote key={code} code={code} answer={status?.[code]} lane={lanes.indexOf(code) + 1} />
      ))}
    </ul>
  );
}
