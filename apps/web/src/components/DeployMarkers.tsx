import { useCallback, useId, useRef, useState } from "react";
import type { Deploy } from "../api/types";
import { cx } from "../landing/motion";
import app from "./app.module.css";
import s from "./DeployMarkers.module.css";
import { utcWhen } from "./when";

/* ---------- where the labels go ---------- */

/** The height of one row of labels. */
export const ROW_PX = 18;
const MAX_ROWS = 3;
/** Lines closer than this are one marker. */
const NEAR_PX = 14;
/** One character of the 12 px mono font. */
const CHAR_PX = 7.2;
/** Between a line and its label, and between two labels. */
const PAD_PX = 4;
const LONGEST = 12;

type Point = { deploy: Deploy; x: number };
/** One label, and the lines it stands for: every deploy keeps a line at its own time. */
export type MarkerGroup = { xs: number[]; deploys: Deploy[]; label: string; row: number; left: number; right: number; side: "right" | "left" };
export type MarkerLayout = { rows: number; groups: MarkerGroup[] };

const cut = (version: string, most: number) => {
  const chars = [...version];
  return chars.length > most ? `${chars.slice(0, most - 1).join("")}…` : version;
};

/**
 * Gives each group a row, from the chart upwards. Two labels never touch, and no line runs through another
 * group's label. Null when they don't fit.
 */
function place(groups: Point[][], width: number, fromRight: boolean): MarkerLayout | null {
  // Half the width at most, so that every label fits on one side of its line.
  const most = Math.min(LONGEST, Math.max(4, Math.floor((width / 2 - PAD_PX) / CHAR_PX)));
  const done: MarkerGroup[] = [];
  for (const points of fromRight ? [...groups].reverse() : groups) {
    const xs = [...new Set(points.map((p) => p.x))];
    const first = xs[0]!;
    const last = xs.at(-1)!;
    const label = cut(points.length === 1 ? points[0]!.deploy.version : `${points.length} deploys`, most);
    const long = [...label].length * CHAR_PX + PAD_PX;
    const options = Array.from({ length: MAX_ROWS }, (_, row) => [
      { row, side: "right" as const, left: first, right: Math.max(last, first + long) },
      { row, side: "left" as const, left: Math.min(first, last - long), right: last },
    ]).flat();
    const free = options.find((o) => {
      const crosses = (lines: number[], box: { left: number; right: number }) => lines.some((x) => x > box.left - 2 && x < box.right + 2);
      return (
        o.left >= 0 && o.right <= width &&
        done.every((d) =>
          d.row === o.row ? o.left > d.right + PAD_PX || o.right < d.left - PAD_PX : d.row < o.row ? !crosses(xs, d) : !crosses(d.xs, o),
        )
      );
    });
    if (!free) return null;
    done.push({ xs, deploys: points.map((p) => p.deploy), label, ...free });
  }
  return { rows: Math.max(0, ...done.map((d) => d.row + 1)), groups: done.sort((a, b) => a.xs[0]! - b.xs[0]!) };
}

/** Markers for deploys at `x` px on a line of `width` px. Close ones share a label with their number. */
export function layoutMarkers(points: Point[], width: number): MarkerLayout {
  const groups: Point[][] = [];
  const sorted = points.map((p) => ({ ...p, x: Math.min(width, Math.max(0, Math.round(p.x))) })).sort((a, b) => a.x - b.x);
  for (const p of sorted) {
    const before = groups.at(-1);
    if (before && p.x - before.at(-1)!.x < NEAR_PX) before.push(p);
    else groups.push([p]);
  }
  while (groups.length > 0) {
    const fits = [place(groups, width, true), place(groups, width, false)].filter((l) => l !== null).sort((a, b) => a.rows - b.rows)[0];
    if (fits) return fits;
    if (groups.length === 1) break;
    // Too many labels: the two groups that are closest share one.
    let at = 1;
    const gap = (i: number) => groups[i]![0]!.x - groups[i - 1]!.at(-1)!.x;
    for (let i = 2; i < groups.length; i++) if (gap(i) < gap(at)) at = i;
    groups.splice(at - 1, 2, [...groups[at - 1]!, ...groups[at]!]);
  }
  return { rows: 0, groups: [] };
}

/**
 * Where a time is on the line of rounds, in places from its first one. Rounds are drawn evenly, so a deploy sits in
 * proportion between the two around it. Null when it is not in the range that is shown. `whole`: no round ran before
 * the first one here, so a deploy just before it belongs to it.
 */
export function placeOnRounds(rounds: number[], at: number, intervalMs: number, live: boolean, whole = false): number | null {
  const last = rounds.length - 1;
  if (last < 0) return null;
  const early = rounds[0]! - at;
  if (early > 0) return whole && early <= intervalMs ? 0.5 - Math.min(0.5, early / intervalMs) : null;
  const since = at - rounds[last]!;
  if (since >= 0) {
    // The next round hasn't come yet. When the line stopped long before (a pause), the deploy is not part of it.
    return since <= intervalMs * (live ? 2 : 1) ? last + 0.5 + Math.min(0.5, since / intervalMs) : null;
  }
  const next = rounds.findIndex((t) => t > at);
  const before = rounds[next - 1]!;
  return next - 0.5 + (at - before) / (rounds[next]! - before);
}

/** An element's width, and again when it changes. */
export function useWidth(): [(el: HTMLElement | null) => void, number] {
  const [width, setWidth] = useState(600);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    if (!el) return;
    const measure = () => {
      if (el.clientWidth === 0) return;
      const { paddingLeft, paddingRight } = getComputedStyle(el);
      setWidth(el.clientWidth - (parseFloat(paddingLeft) || 0) - (parseFloat(paddingRight) || 0));
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    observer.current = new ResizeObserver(measure);
    observer.current.observe(el);
  }, []);
  return [ref, width];
}

/* ---------- drawing ---------- */

const isAnchor = (g: MarkerGroup, x: number) => x === (g.side === "right" ? g.xs[0] : g.xs.at(-1));

type ShapeProps = { group: MarkerGroup; at: number; x1?: number; y1?: number; y2?: number };

/** One line on the latency chart. Recharts gives its place; the label's line also carries the label. */
export function MarkerShape({ group: g, at, x1 = 0, y1 = 0, y2 = 0 }: ShapeProps) {
  const top = Math.min(y1, y2) - g.row * ROW_PX;
  const anchor = isAnchor(g, at);
  const right = g.side === "right";
  const across = (right ? 1 : -1) * (g.xs.at(-1)! - g.xs[0]!);
  return (
    <g className={s.svg} data-testid="deploy-line" data-x={at} aria-hidden="true">
      <line x1={x1} x2={x1} y1={Math.max(y1, y2)} y2={anchor ? top - ROW_PX + 3 : top} />
      {anchor && across !== 0 && <line x1={x1} x2={x1 + across} y1={top} y2={top} />}
      {anchor && (
        <text x={x1 + (right ? PAD_PX : -PAD_PX)} y={top - 5} textAnchor={right ? "start" : "end"} data-testid="deploy-marker">
          {g.label}
        </text>
      )}
    </g>
  );
}

/** The same markers over the line of rounds. The layer is as wide as the line and moves with it. */
export function TrackMarkers({ rows, groups, width }: MarkerLayout & { width: number }) {
  if (groups.length === 0) return null;
  const left = (x: number) => `${(x / width) * 100}%`;
  return (
    <div className={s.layer} data-line>
      {groups.map((g) => {
        const top = (rows - g.row) * ROW_PX;
        const first = g.xs[0]!;
        const last = g.xs.at(-1)!;
        return (
          <div key={first}>
            {g.xs.map((x) => (
              <i key={x} className={s.line} data-testid="deploy-line" data-x={x} style={{ left: left(x), top: isAnchor(g, x) ? top - ROW_PX + 3 : top }} />
            ))}
            {last > first && <i className={s.across} style={{ left: left(first), width: left(last - first), top }} />}
            <span
              className={cx(s.label, g.side === "left" && s.flipped)}
              style={{ left: left(g.side === "right" ? first : last), top: top - ROW_PX }}
              data-testid="deploy-marker"
            >
              {g.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/* ---------- the list ---------- */

/** The link of a deploy, when it is one that may be opened. It comes from the user's CI. */
export function deployLink(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

/** So many are listed at first. */
const FIRST = 5;

/** The deploys that are drawn, as text, newest first. Nothing without any. */
export function DeployList({ deploys }: { deploys: Deploy[] }) {
  const id = useId();
  const [all, setAll] = useState(false);
  if (deploys.length === 0) return null;
  const sorted = [...deploys].sort((a, b) => Date.parse(b.deployedAt) - Date.parse(a.deployedAt));
  return (
    <div className={s.list}>
      <h3 id={id}>{deploys.length === 1 ? "Deploy in this view" : `${deploys.length} deploys in this view`}</h3>
      <ul aria-labelledby={id}>
        {(all ? sorted : sorted.slice(0, FIRST)).map((d) => {
          const href = deployLink(d.url);
          return (
            <li key={d.id}>
              <time dateTime={d.deployedAt}>{utcWhen(d.deployedAt)} UTC</time>
              <span className={s.what}>
                {d.service} <b>{d.version}</b>
                {d.commit && <span className={s.commit}> commit {d.commit.slice(0, 7)}</span>}
              </span>
              {href && (
                <a href={href} target="_blank" rel="noopener noreferrer nofollow" aria-label={`Details of ${d.service} ${d.version}, opens in a new tab`}>
                  Details
                </a>
              )}
            </li>
          );
        })}
      </ul>
      {sorted.length > FIRST && (
        <button type="button" className={app.linkbtn} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? `Show only the newest ${FIRST}` : `Show all ${sorted.length}`}
        </button>
      )}
    </div>
  );
}
