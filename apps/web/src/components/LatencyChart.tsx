import { useEffect, useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { LatencyPoint } from "../api/types";
import styles from "./components.module.css";
import { useCityName } from "./regions";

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

const TICK = { fill: "var(--muted)", fontSize: 12, fontFamily: "var(--mono)" };

/** The last 24 hours, minute by minute: p50 (thick) and p95 (thin) per city. */
export function LatencyChart({ latency }: { latency: LatencyPoint[] }) {
  const phone = usePhone();
  const city = useCityName();
  const { rows, regions, step } = useMemo(() => shape(latency), [latency]);
  const place = (code: string) => (ORDER.includes(code) ? ORDER.indexOf(code) : ORDER.length + regions.filter((r) => !ORDER.includes(r)).indexOf(code));
  const look = (code: string) => ({ stroke: COLORS[place(code) % COLORS.length]!, dash: DASHES[place(code) % DASHES.length] });

  const from = (rows[0]?.t ?? 0) - step / 2;
  const to = (rows.at(-1)?.t ?? 0) + step / 2;
  const highest = Math.max(0, ...rows.flatMap((r) => Object.values(r.ms)));
  const digits = Math.round(highest * 1.25).toString().length;
  const lines = regions.flatMap((code) => [
    { key: `${code}_p50`, code, thin: false },
    { key: `${code}_p95`, code, thin: true },
  ]);

  return (
    <div data-testid="latency-chart" data-points={latency.length}>
      {latency.length === 0 ? (
        <p className={styles.empty}>No answered checks in the last 24 hours.</p>
      ) : (
        <>
          <div className={styles.chart} style={{ height: phone ? 220 : 280 }}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={rows} margin={{ top: 8, right: 14, bottom: 0, left: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--line)" />
                <XAxis
                  dataKey="t" type="number" scale="time" domain={[from, to]} ticks={timeTicks(from, to, phone ? 4 : 8)}
                  tickFormatter={clock} tick={TICK} stroke="var(--line-2)" minTickGap={16}
                />
                <YAxis
                  unit=" ms" width={(digits + 3) * 7.3 + 14} domain={[0, "auto"]} tickCount={phone ? 4 : 5}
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
