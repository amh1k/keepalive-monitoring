import { useEffect, useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceArea, ReferenceDot, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { CheckPoint, Deploy, LatencyPoint } from "../api/types";
import styles from "./components.module.css";
import { DeployList, layoutMarkers, MarkerShape, ROW_PX, useWidth } from "./DeployMarkers";
import { useCityName } from "./regions";
import { BandShape, DotList, dotsOf, DotShape, placeDotLabels, SlowdownList, type Slowdown } from "./Slowdowns";

/**
 * Three hues checked against --panel (contrast, colour blindness), and a dash pattern per city, so no line
 * depends on colour. A city keeps its look on every monitor.
 */
const COLORS = ["#bd8a2b", "#8d7df2", "#1ba39c"];
const DASHES = [undefined, "7 3", "2 3", "10 3 2 3", "4 4", "12 4"];
const ORDER = ["fra", "iad", "sin"];
const MINUTE = 60_000;

/** One time on the axis: `ms` per line (null leaves a gap). */
type Row = { t: number; ms: Record<string, number>; filler?: boolean };

function shape(latency: LatencyPoint[]) {
  const byTime = new Map<number, Row>();
  const seen = new Set<string>();
  for (const p of latency) {
    const t = Date.parse(p.bucket);
    const row = byTime.get(t) ?? { t, ms: {} };
    byTime.set(t, row);
    seen.add(p.region);
    row.ms[`${p.region}_p50`] = p.p50;
    row.ms[`${p.region}_p95`] = p.p95;
  }
  const sorted = [...byTime.values()].sort((a, b) => a.t - b.t);
  const gaps = sorted.slice(1).map((r, i) => r.t - sorted[i]!.t).sort((a, b) => a - b);
  const step = gaps[Math.floor(gaps.length / 2)] ?? MINUTE;
  // Nothing was measured for a while (a pause or an outage): break the line there.
  const rows = sorted.flatMap((r, i): Row[] => {
    const before = sorted[i - 1];
    return before && r.t - before.t > step * 2.5 ? [{ t: (before.t + r.t) / 2, ms: {}, filler: true }, r] : [r];
  });
  const place = (code: string) => (ORDER.includes(code) ? ORDER.indexOf(code) : ORDER.length);
  const regions = [...seen].sort((a, b) => place(a) - place(b) || a.localeCompare(b));
  return { rows, regions, step };
}

function usePhone(): boolean {
  const query = "(max-width: 600px)";
  const get = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [phone, setPhone] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(query);
    const on = () => setPhone(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}

const clock = (t: number) => new Date(t).toISOString().slice(11, 16);

/** Round times on the clock (12:10, 12:20), as many as fit. */
function timeTicks(from: number, to: number, most: number): number[] | undefined {
  const step = [1, 2, 5, 10, 15, 20, 30, 60, 120, 240, 360, 720].map((m) => m * MINUTE).find((s) => (to - from) / s <= most);
  if (!step) return undefined;
  const out: number[] = [];
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) out.push(t);
  return out.length > 0 ? out : undefined;
}

/** Room to the right of the last point. */
const RIGHT = 14;
const NONE: Deploy[] = [];
const STEADY: Slowdown[] = [];
const UNKNOWN: CheckPoint[] = [];
const TICK = { fill: "var(--muted)", fontSize: 12, fontFamily: "var(--mono)" };

type Props = { latency: LatencyPoint[]; deploys?: Deploy[] | undefined; slowdowns?: Slowdown[] | undefined; checks?: CheckPoint[] | undefined;
  /** A new monitor: its first checks reach this chart, which is summed up once a minute, a little later. */
  young?: boolean;
};

/**
 * The last 24 hours, minute by minute: p50 (thick) and p95 (thin) per city. Deploys are lines across it, slowdowns
 * bands. The slow checks and cold starts among `checks`, which reach less far back, are dots.
 */
export function LatencyChart({ latency, deploys = NONE, slowdowns = STEADY, checks = UNKNOWN, young = false }: Props) {
  const phone = usePhone();
  const city = useCityName();
  const { rows, regions, step } = useMemo(() => shape(latency), [latency]);
  const place = (code: string) => (ORDER.includes(code) ? ORDER.indexOf(code) : ORDER.length + regions.filter((r) => !ORDER.includes(r)).indexOf(code));
  const look = (code: string) => ({ stroke: COLORS[place(code) % COLORS.length]!, dash: DASHES[place(code) % DASHES.length] });

  const from = (rows[0]?.t ?? 0) - step / 2;
  const shown = deploys.filter((d) => Date.parse(d.deployedAt) >= from);
  const slow = slowdowns.filter((d) => d.foundAt >= from);
  const dots = useMemo(() => dotsOf(checks), [checks]).filter((d) => d.t >= from);
  // A deploy of the last seconds is newer than the last point: the axis goes on to it.
  const to = Math.max((rows.at(-1)?.t ?? 0) + step / 2, ...shown.map((d) => Date.parse(d.deployedAt)), ...slow.map((d) => d.foundAt), ...dots.map((d) => d.t));
  const highest = Math.max(0, ...rows.flatMap((r) => Object.values(r.ms)), ...slow.flatMap((d) => d.cities.map((c) => c.afterMs)), ...dots.map((d) => d.ms));
  const digits = Math.round(highest * 1.25).toString().length;
  const axis = (digits + 3) * 7.3 + 14;
  const [box, width] = useWidth();
  const plot = Math.max(1, width - axis - RIGHT);
  const { rows: labelRows, groups } = layoutMarkers(shown.map((deploy) => ({ deploy, x: ((Date.parse(deploy.deployedAt) - from) / (to - from)) * plot })), plot);
  const above = labelRows * ROW_PX;
  const tall = phone ? 220 : 280;
  const dotLabels = placeDotLabels(dots.map((dot) => ({ dot, x: ((dot.t - from) / (to - from)) * plot, y: (1 - dot.ms / highest) * (tall - 40) })), groups.flatMap((g) => g.xs), plot);
  // Each city's new level, until its next slowdown.
  const levels = slow.flatMap((d) =>
    d.cities.map((c) => {
      const start = Math.max(from, Date.parse(c.detectedAt));
      const next = slow.flatMap((o) => o.cities).filter((o) => o.region === c.region).map((o) => Date.parse(o.detectedAt)).filter((t) => t > start);
      return { id: c.id, ms: c.afterMs, start, end: Math.min(to, ...next) };
    }),
  );
  const lines = regions.flatMap((code) => [
    { key: `${code}_p50`, code, thin: false },
    { key: `${code}_p95`, code, thin: true },
  ]);

  return (
    <div data-testid="latency-chart" data-points={latency.length}>
      {latency.length === 0 ? (
        <p className={styles.empty}>{young ? "A new monitor's first checks appear here after about 2 minutes." : "No answered checks in the last 24 hours."}</p>
      ) : (
        <>
          <div className={styles.chart} ref={box} style={{ height: tall + above }}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={rows} margin={{ top: 8 + above, right: RIGHT, bottom: 0, left: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--line)" />
                <XAxis
                  dataKey="t" type="number" scale="time" domain={[from, to]} ticks={timeTicks(from, to, phone ? 4 : 8)}
                  tickFormatter={clock} tick={TICK} stroke="var(--line-2)" minTickGap={16}
                />
                <YAxis
                  unit=" ms" width={axis} domain={[0, "auto"]} tickCount={phone ? 4 : 5}
                  tick={TICK} stroke="var(--line-2)" tickLine={false}
                />
                <Tooltip
                  isAnimationActive={false}
                  filterNull={false}
                  cursor={{ stroke: "var(--accent)", strokeWidth: 1 }}
                  content={({ active, label }) => {
                    const row = active ? rows.find((r) => r.t === Number(label)) : undefined;
                    if (!row || row.filler) return null;
                    return (
                      <div className={styles.tip}>
                        <b>{clock(row.t)} UTC</b>
                        {regions.map((code) => {
                          const mid = row.ms[`${code}_p50`];
                          const high = row.ms[`${code}_p95`];
                          return (
                            <span key={code}>
                              <Sample {...look(code)} />
                              <span>{city(code)}</span>
                              <span>{mid == null || high == null ? "no result" : `${Math.round(mid)} ms, p95 ${Math.round(high)} ms`}</span>
                            </span>
                          );
                        })}
                      </div>
                    );
                  }}
                />
                {slow.map((d) => (
                  <ReferenceArea key={`slow-${d.id}`} x1={Math.max(from, d.since)} x2={d.foundAt} shape={BandShape} />
                ))}
                {lines.map(({ key, code, thin }) => {
                  const { stroke, dash } = look(code);
                  const value = (r: Row | undefined) => r?.ms[key] ?? null;
                  return (
                    <Line
                      key={key}
                      dataKey={value}
                      stroke={stroke}
                      strokeWidth={thin ? 1 : 2}
                      strokeDasharray={dash}
                      isAnimationActive={false}
                      activeDot={{ r: 4, fill: stroke, stroke: "var(--panel)", strokeWidth: 2 }}
                      // A check with a gap on both sides has no line to sit on, so it gets a dot.
                      dot={({ cx, cy, index }: { cx?: number; cy?: number; index?: number }) => {
                        const i = index ?? 0;
                        const alone = value(rows[i]) != null && value(rows[i - 1]) == null && value(rows[i + 1]) == null;
                        return alone && cy != null ? <circle key={i} cx={cx} cy={cy} r={2.5} fill={stroke} stroke="none" /> : <g key={i} />;
                      }}
                    />
                  );
                })}
                {groups.flatMap((g) =>
                  g.xs.map((x) => <ReferenceLine key={`deploy-${x}`} x={Math.min(to, from + (x / plot) * (to - from))} shape={<MarkerShape group={g} at={x} />} />),
                )}
                {levels.map((l) => (
                  <ReferenceLine
                    key={`level-${l.id}`} segment={[{ x: l.start, y: l.ms }, { x: l.end, y: l.ms }]} ifOverflow="extendDomain"
                    stroke="var(--alert)" strokeWidth={1.5} className="slow-level"
                  />
                ))}
                {dots.map((d, i) => (
                  <ReferenceDot
                    key={`dot-${d.region}-${d.t}`} x={d.t} y={d.ms} r={4} ifOverflow="extendDomain"
                    shape={(p: { cx?: number | undefined; cy?: number | undefined }) => <DotShape cx={p.cx ?? 0} cy={p.cy ?? 0} top={8 + above} dot={d} label={dotLabels[i] ?? null} />}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
          <ul className={styles.legend} aria-label="Cities in the chart">
            {regions.map((code) => (
              <li key={code}>
                <Sample {...look(code)} />
                {city(code)}
              </li>
            ))}
          </ul>
          <p className={styles.note}>
            Thick line: half of the checks were faster (p50). Thin line: 95 of 100 were faster (p95). Failed checks are left out.
          </p>
          {slow.length > 0 && (
            <p className={styles.note}>Hatched band: from the start of a slowdown until it was found. The line after it is the new level.</p>
          )}
          <SlowdownList slowdowns={slow} />
          <DotList dots={dots} />
          <DeployList deploys={shown} />
        </>
      )}
    </div>
  );
}

/** A short piece of the city's line. */
function Sample({ stroke, dash }: { stroke: string; dash: string | undefined }) {
  return (
    <svg width="26" height="10" aria-hidden="true">
      <line x1="0" y1="5" x2="26" y2="5" stroke={stroke} strokeWidth="2" strokeDasharray={dash} />
    </svg>
  );
}
