import { useEffect, useState } from "react";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { CheckPoint, LatencyPoint } from "../api/types";
import styles from "./components.module.css";

const COLORS = ["#1f6feb", "#d4731c", "#1a7f37", "#a33ea1", "#b42318", "#6e7781"];

type Props =
  | { view: "hour"; checks: CheckPoint[] }
  | { view: "day"; latency: LatencyPoint[] };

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

const fmt = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Last hour: one totalMs line per region. 24 h: p50 and p95 per region. */
export function LatencyChart(props: Props) {
  const phone = usePhone();
  const rows = new Map<number, Record<string, number>>();
  const series: { key: string; name: string; dashed?: boolean }[] = [];
  const seen = new Set<string>();
  const add = (key: string, name: string, dashed?: boolean) => {
    if (seen.has(key)) return;
    seen.add(key);
    series.push(dashed ? { key, name, dashed } : { key, name });
  };
  let points = 0;
  if (props.view === "hour") {
    for (const c of props.checks) {
      if (c.totalMs == null) continue;
      const t = Date.parse(c.scheduledAt);
      const row = rows.get(t) ?? { t };
      row[c.region] = c.totalMs;
      rows.set(t, row);
      add(c.region, c.region);
      points++;
    }
  } else {
    for (const p of props.latency) {
      const t = Date.parse(p.bucket);
      const row = rows.get(t) ?? { t };
      row[`${p.region}_p50`] = p.p50;
      row[`${p.region}_p95`] = p.p95;
      rows.set(t, row);
      add(`${p.region}_p50`, `${p.region} p50`);
      add(`${p.region}_p95`, `${p.region} p95`, true);
      points++;
    }
  }
  series.sort((a, b) => a.key.localeCompare(b.key));
  const data = [...rows.values()].sort((a, b) => a.t! - b.t!);
  const regionIndex = (key: string) => [...new Set(series.map((s) => s.key.split("_")[0]))].indexOf(key.split("_")[0]);

  return (
    <div className={styles.chart} data-testid="latency-chart" data-points={points} style={{ height: phone ? 220 : 280 }}>
      {points === 0 ? (
        <p className={styles.muted}>No timings in this window yet.</p>
      ) : (
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: phone ? -16 : 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="t" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={fmt} stroke="var(--muted)" />
            <YAxis unit=" ms" width={phone ? 56 : 64} stroke="var(--muted)" />
            <Tooltip labelFormatter={(t) => fmt(Number(t))} formatter={(v) => `${String(v)} ms`} />
            <Legend />
            {series.map((s) => (
              <Line
                key={s.key}
                dataKey={s.key}
                name={s.name}
                stroke={COLORS[regionIndex(s.key) % COLORS.length]}
                strokeDasharray={s.dashed ? "4 3" : undefined}
                dot={false}
                isAnimationActive={false}
                connectNulls
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}
