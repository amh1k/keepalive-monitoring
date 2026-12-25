import { memo, useLayoutEffect, useMemo, useRef, type CSSProperties, type RefObject } from "react";
import { Link } from "react-router";
import type { HistoryRound } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import s from "./HistoryWeave.module.css";
import { CRON_REGION } from "./cron";
import { columnsOf, mergeHistory, summarize, type Column, type LiveRounds } from "./historyRounds";
import { useCityName } from "./regions";
import { utcWhen } from "./when";

/** The rounds a row shows. One more is drawn: it is the one that slides out on the left. */
export const ROUNDS = 40;

const SLIDE = { duration: 520, easing: "cubic-bezier(0.65, 0, 0.35, 1)" };
const LAND = { duration: 420, easing: "cubic-bezier(0.3, 1.5, 0.6, 1)" };
const FILL = { duration: 320, easing: "cubic-bezier(0.16, 1, 0.3, 1)", fill: "backwards" as const };
/** Columns fill in one after the other, this far apart. */
const FILL_STEP_MS = 9;
/** After a longer gap (a tab that was asleep) the row is simply up to date. */
const MAX_SLIDE = 3;

const LOOK: Record<string, string> = {
  p: cx(ex.cell, s.passed),
  f: cx(ex.cell, ex.fail),
  s: cx(ex.cell, ex.none),
  w: cx(ex.cell, s.waiting),
  _: cx(ex.cell, s.unasked),
};
const SAYS: Record<string, string> = { p: "passed", f: "failed", s: "did not answer", w: "no answer yet" };
const RUN_SAYS: Record<string, string> = { p: "the run succeeded", f: "the run was missed or failed", s: "the run was not judged" };

/**
 * One round. Its props are plain values, so a message draws only the round it is about. A closed round
 * that every city passed, which is nearly all of them, is one element that the stylesheet paints. Any
 * other has an element per square, because they differ, or move when an answer lands.
 */
const Round = memo(function Round({ at, cells, closed, lanes, city }: Column & { lanes: string; city: (code: string) => string }) {
  const codes = lanes.split(",");
  const answers = [...cells].flatMap((c, i) => {
    if (codes[i] === CRON_REGION) return RUN_SAYS[c] ?? [];
    return SAYS[c] ? [`${city(codes[i]!)} ${SAYS[c]}`] : [];
  });
  const title = `${utcWhen(new Date(at).toISOString())} UTC: ${answers.join(", ")}`;
  const plain = closed && /^p+$/.test(cells);
  return (
    <span className={cx(s.col, plain && s.plain)} data-at={at} data-cells={cells} title={title}>
      {!plain && [...cells].map((c, i) => <i key={i} className={LOOK[c]} />)}
    </span>
  );
});

const onScreen = (el: HTMLElement) => {
  const r = el.getBoundingClientRect();
  return r.bottom >= 0 && r.top <= innerHeight;
};

type Shown = { columns: Column[]; live: LiveRounds | undefined; loaded: boolean };

/**
 * Moves the row when something arrived: a live answer drops into its square, a new round slides the
 * row along by one column, and the first history fills in from the left.
 */
function useArrivals(ref: RefObject<HTMLElement | null>, now: Shown, lanes: string[], fill: RefObject<boolean>) {
  const { paused } = useMotion();
  const shown = useRef<Shown | null>(null);

  useLayoutEffect(() => {
    const row = ref.current!;
    const was = shown.current;
    shown.current = now;
    if (was?.columns === now.columns || paused || document.hidden || typeof row.animate !== "function") return;
    const fills = now.loaded && !was?.loaded && fill.current;
    if ((!was && !fills) || !onScreen(row)) return;

    const before = new Map(was?.columns.map((c) => [c.at, c.cells]));
    const { columns } = now;
    if (fills) {
      columns.forEach(({ at }, i) => {
        if (before.has(at)) return;
        row.children[i]!.animate([{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], {
          ...FILL,
          delay: i * FILL_STEP_MS,
        });
      });
    } else {
      const newest = was?.columns.at(-1)?.at ?? Infinity;
      const steps = columns.filter((c) => c.at > newest).length;
      if (steps > 0 && steps <= MAX_SLIDE) {
        const [a, b] = [...row.children].slice(-2).map((el) => el.getBoundingClientRect().left);
        row.animate([{ transform: `translateX(${steps * (b! - a!)}px)` }, { transform: "none" }], SLIDE);
      }
    }

    for (const [at, answers] of now.live ?? []) {
      if (was?.live?.get(at) === answers) continue;
      const col = columns.findIndex((c) => c.at === at);
      if (col < 0) continue;
      lanes.forEach((code, i) => {
        if (!(code in answers) || /[pf]/.test(before.get(at)?.[i] ?? "")) return;
        // A closed round that this answer completes is one element: nothing in it to move.
        row.children[col]!.children[i]?.animate(
          [{ transform: "translateY(-9px) scale(0.6)", opacity: 0 }, { transform: "none" }],
          LAND,
        );
      });
    }
  });
}

type Props = {
  /** Where a press on the squares goes: the same place as the rest of the row. */
  to: string;
  /** Closed rounds from the history call; undefined until it has answered. */
  past: HistoryRound[] | undefined;
  live: LiveRounds | undefined;
  /** Every city there is, a lane each, in the order of the labels. A cron job has one lane, its runs. */
  lanes: string[];
  /** The cities this monitor is checked from. */
  current: string[];
  /** True while the first history of this visit has not been shown yet. */
  fill: RefObject<boolean>;
  dim: boolean;
};

/** A monitor's recent rounds as squares. The squares are decoration; the sentence beside them says the same. */
export function HistoryWeave({ to, past, live, lanes, current, fill, dim }: Props) {
  const city = useCityName();
  const ref = useRef<HTMLSpanElement>(null);
  const laneKey = lanes.join();
  const currentKey = current.join();
  const columns = useMemo(
    () => columnsOf(mergeHistory(past, live, ROUNDS + 1), laneKey.split(","), currentKey.split(",")),
    [past, live, laneKey, currentKey],
  );
  const loaded = past !== undefined;
  useArrivals(ref, { columns, live, loaded }, lanes, fill);

  return (
    <>
      <Link to={to} className={cx(s.weave, dim && s.dim)} aria-hidden="true" tabIndex={-1}
        style={{ "--lanes": lanes.length || 3, "--rounds": ROUNDS } as CSSProperties}>
        <span className={s.in} ref={ref}>
          {columns.map((c) => (
            <Round key={c.at} {...c} lanes={laneKey} city={city} />
          ))}
        </span>
      </Link>
      {(loaded || columns.length > 0) && <span className={ex.vh}>{summarize(columns, ROUNDS, lanes[0] === CRON_REGION)}</span>}
    </>
  );
}
