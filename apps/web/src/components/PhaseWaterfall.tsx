import type { LatestResult } from "../api/types";
import styles from "./components.module.css";

const PHASES = [
  ["dns", "dnsMs"],
  ["connect", "connectMs"],
  ["tls", "tlsMs"],
  ["ttfb", "ttfbMs"],
] as const;

type Segment = { phase: string; ms: number };

function segments(r: LatestResult): Segment[] {
  const out: Segment[] = [];
  for (const [phase, key] of PHASES) {
    const ms = r[key];
    if (ms != null) out.push({ phase, ms });
  }
  const used = out.reduce((s, x) => s + x.ms, 0);
  if (r.totalMs != null && r.totalMs > used) out.push({ phase: "rest", ms: r.totalMs - used });
  return out;
}

/** The latest result's phases per region, scaled to the largest total. A missing phase has no segment. */
export function PhaseWaterfall({ latest }: { latest: LatestResult[] }) {
  if (latest.length === 0) return <p className={styles.muted}>No results yet.</p>;
  const rows = latest.map((r) => ({ r, segs: segments(r) }));
  const max = Math.max(1, ...rows.map(({ r, segs }) => r.totalMs ?? segs.reduce((s, x) => s + x.ms, 0)));
  return (
    <div className={styles.waterfall}>
      <ul className={styles.legend} aria-hidden="true">
        {[...PHASES.map(([p]) => p), "rest"].map((p) => (
          <li key={p}>
            <span className={styles.swatch} data-phase={p} /> {p === "rest" ? "transfer" : p}
          </li>
        ))}
      </ul>
      {rows.map(({ r, segs }) => (
        <div key={r.region} className={styles.wfRow} data-testid={`waterfall-${r.region}`}>
          <span className={styles.wfLabel}>
            <span className={styles.code}>{r.region}</span>{" "}
            {r.ok ? (r.totalMs != null ? `${r.totalMs} ms` : "ok") : (r.errorClass ?? "failed")}
          </span>
          <span className={styles.wfBar}>
            {segs.map((s) => (
              <span
                key={s.phase}
                className={styles.seg}
                data-phase={s.phase}
                style={{ width: `${(s.ms / max) * 100}%` }}
                title={`${s.phase} ${s.ms} ms`}
              />
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}
