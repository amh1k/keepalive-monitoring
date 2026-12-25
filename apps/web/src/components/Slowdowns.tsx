import { useId, type ReactNode } from "react";
import type { CheckPoint, Regression } from "../api/types";
import { features } from "../features";
import list from "./DeployMarkers.module.css";
import { joinCities, useCityName } from "./regions";
import { ms } from "./rounds";
import s from "./Slowdowns.module.css";
import { utcWhen } from "./when";

/** One lasting slowdown: what each of its cities measured. */
export type Slowdown = { id: string; since: number; foundAt: number; cities: Regression[]; deploy: Regression["deploy"] };

/** The rows of one group are one slowdown. It began where the first city's did. Newest first. */
export function groupSlowdowns(rows: Regression[]): Slowdown[] {
  const groups = new Map<string, Regression[]>();
  for (const r of rows) groups.set(r.group, [...(groups.get(r.group) ?? []), r]);
  return [...groups].map(([id, cities]) => ({
    id,
    since: Math.min(...cities.map((c) => Date.parse(c.changepointAt))),
    foundAt: Math.max(...cities.map((c) => Date.parse(c.detectedAt))),
    cities: [...cities].sort((a, b) => a.region.localeCompare(b.region)),
    deploy: features.deploys ? (cities.find((c) => c.deploy)?.deploy ?? null) : null,
  })).sort((a, b) => b.foundAt - a.foundAt);
}

/** "at 14:05" today, "on 13 December, 14:05" on another day. */
const atMinute = (at: string | number) => {
  const when = utcWhen(new Date(at).toISOString()).replace(/:\d\d$/, "");
  return `${when.includes(",") ? "on" : "at"} ${when}`;
};

/** "Became slower at 14:05 UTC: 180 → 420 ms in Frankfurt and Virginia." Not "since": it may be over by now. */
export function slowSentence(d: Slowdown, city: (code: string) => string): string {
  const levels = new Map<string, string[]>();
  for (const c of d.cities) {
    const level = `${c.beforeMs.toLocaleString("en-US")} → ${ms(c.afterMs)}`;
    levels.set(level, [...(levels.get(level) ?? []), city(c.region)]);
  }
  const what = [...levels].map(([level, cities]) => `${level} in ${joinCities(cities)}`).join(", ");
  const deploy = d.deploy ? ` ${d.deploy.service} ${d.deploy.version} was deployed ${atMinute(d.deploy.deployedAt)} UTC and may be related.` : "";
  return `Became slower ${atMinute(d.since)} UTC: ${what}.${deploy}`;
}

/* ---------- single checks ---------- */

export type CheckDot = { t: number; ms: number; region: string; cold: boolean; usual?: number | undefined };

/** So many normal checks of a city are enough to say what is usual there, and so many of the latest are compared. */
const ENOUGH = 10;
const LATEST = 50;

/**
 * The slow checks and the cold starts among the raw checks, oldest first. A cold start doesn't count as slow. The
 * usual value is the median of the city's latest normal checks before it: close to what the evaluator compared with.
 * Later checks don't count, because after a slowdown the new level is the normal one.
 */
export function dotsOf(checks: CheckPoint[]): CheckDot[] {
  const dots: CheckDot[] = [];
  const before = new Map<string, number[]>();
  const answered = checks.filter((c) => c.ok && c.totalMs !== null).map((c) => ({ ...c, t: Date.parse(c.scheduledAt) }));
  for (const c of answered.sort((a, b) => a.t - b.t)) {
    const normal = before.get(c.region) ?? [];
    if (c.isColdStart || c.isAnomaly) {
      const sorted = [...normal].sort((a, b) => a - b);
      dots.push({ t: c.t, ms: c.totalMs!, region: c.region, cold: c.isColdStart, usual: sorted.length >= ENOUGH ? sorted[sorted.length >> 1] : undefined });
    } else before.set(c.region, [...normal, c.totalMs!].slice(-LATEST));
  }
  return dots;
}

const labelOf = (d: CheckDot) => (d.cold ? "cold start" : ms(d.ms));

/** One character of the 12 px mono font, and the room between a dot and its label. */
const CHAR_PX = 7.2;
const PAD_PX = 8;
/** Labels closer than this in height can touch. A text is about 14 px high; the heights given are estimates. */
const TALL_PX = 24;
export type DotLabel = { text: string; side: "right" | "left" };

/**
 * The label of each dot, or null when there is no room: it never leaves the plot, nor touches another label or a
 * deploy's line. The slowest checks come first. Every dot is in the list below the chart, with or without a label.
 */
export function placeDotLabels(dots: { x: number; y: number; dot: CheckDot }[], deployXs: number[], width: number): (DotLabel | null)[] {
  const taken: { left: number; right: number; y: number | null }[] = deployXs.map((x) => ({ left: x - 2, right: x + 2, y: null }));
  const out = dots.map((): DotLabel | null => null);
  for (const { x, y, dot, i } of dots.map((d, i) => ({ ...d, i })).sort((a, b) => b.dot.ms - a.dot.ms)) {
    const text = labelOf(dot);
    const long = text.length * CHAR_PX + PAD_PX;
    for (const side of ["right", "left"] as const) {
      const box = side === "right" ? { left: x, right: x + long, y } : { left: x - long, right: x, y };
      if (box.left < 0 || box.right > width || taken.some((o) => box.left < o.right && box.right > o.left && (o.y === null || Math.abs(o.y - y) < TALL_PX))) continue;
      taken.push(box);
      out[i] = { text, side };
      break;
    }
  }
  return out;
}

/* ---------- drawing ---------- */

type AreaProps = { x?: number; y?: number; width?: number; height?: number };

/** From where a slowdown began until it was found. The hatch is a CSS background, so it needs an HTML box. */
export function BandShape({ x = 0, y = 0, width = 0, height = 0 }: AreaProps) {
  return (
    <foreignObject x={x} y={y} width={Math.max(3, width)} height={height} className={s.quiet} data-testid="slow-band" aria-hidden="true">
      <div className={s.band} />
    </foreignObject>
  );
}

/** A slow check is a filled dot, a cold start an open one. `top` is the upper edge of the plot: deploy labels are above it. */
export function DotShape({ cx = 0, cy = 0, top, dot, label }: { cx?: number; cy?: number; top: number; dot: CheckDot; label: DotLabel | null }) {
  return (
    <g className={s.quiet} data-testid={dot.cold ? "cold-dot" : "slow-dot"} aria-hidden="true">
      <circle cx={cx} cy={cy} r={4} className={dot.cold ? s.cold : s.slow} />
      {label && (
        <text x={cx + (label.side === "right" ? PAD_PX : -PAD_PX)} y={Math.max(cy + 4, top + 14)} textAnchor={label.side === "right" ? "start" : "end"} className={s.label}>
          {label.text}
        </text>
      )}
    </g>
  );
}

/* ---------- as text ---------- */

function TextList({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className={list.list}>
      <h3 id={id}>{title}</h3>
      <ul aria-labelledby={id}>{children}</ul>
    </div>
  );
}

/** Each slowdown as a sentence. Nothing without any. */
export function SlowdownList({ slowdowns }: { slowdowns: Slowdown[] }) {
  const city = useCityName();
  if (slowdowns.length === 0) return null;
  return (
    <TextList title={slowdowns.length === 1 ? "Slowdown in this view" : `${slowdowns.length} slowdowns in this view`}>
      {slowdowns.map((d) => (
        <li key={d.id}>
          <span className={list.what}>{slowSentence(d, city)}</span>
        </li>
      ))}
    </TextList>
  );
}

const FIRST = 5;

/** The dots of the chart as text, newest first. */
export function DotList({ dots }: { dots: CheckDot[] }) {
  const city = useCityName();
  if (dots.length === 0) return null;
  const sorted = [...dots].sort((a, b) => b.t - a.t);
  return (
    <TextList title="Recent slow checks and cold starts">
      {sorted.slice(0, FIRST).map((d) => (
        <li key={`${d.region}${d.t}`}>
          <time dateTime={new Date(d.t).toISOString()}>{utcWhen(new Date(d.t).toISOString())} UTC</time>
          <span className={list.what}>
            {city(d.region)} {ms(d.ms)}, {d.cold ? "cold start, not counted as slow" : d.usual === undefined ? "slower than usual" : `usually about ${ms(d.usual)}`}
          </span>
        </li>
      ))}
      {sorted.length > FIRST && <li>{sorted.length - FIRST} more on the chart</li>}
    </TextList>
  );
}
