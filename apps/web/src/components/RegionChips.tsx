import { useState } from "react";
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

function Vote({ code, answer }: { code: string; answer: RegionStatus[string] | undefined }) {
  const city = useCityName()(code);
  const state = !answer ? "pending" : answer.ok ? "up" : "down";
  const text = !answer ? "waiting" : !answer.ok ? "failed" : answer.ms !== undefined ? `${answer.ms} ms` : "passed";
  const changes = useChanges(`${state} ${text}`);
  return (
    <li className={s.vote} data-testid={`region-chip-${code}`} data-state={state}>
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

/** One square cell per city: hollow until its first answer, then its latest answer, which lands when it changes. */
export function RegionChips({ regions, status }: { regions: string[]; status: RegionStatus | undefined }) {
  const codes = [...new Set([...regions, ...Object.keys(status ?? {})])].sort();
  if (codes.length === 0) return null;
  return (
    <ul className={s.votes} aria-label="Cities">
      {codes.map((code) => (
        <Vote key={code} code={code} answer={status?.[code]} />
      ))}
    </ul>
  );
}
