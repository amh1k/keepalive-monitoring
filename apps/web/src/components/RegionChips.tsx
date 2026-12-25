import type { RegionStatus } from "../api/types";
import styles from "./components.module.css";

/** One chip per region: pending until its first result, then up or down with the latency. */
export function RegionChips({ regions, status }: { regions: string[]; status: RegionStatus | undefined }) {
  const codes = [...new Set([...regions, ...Object.keys(status ?? {})])];
  if (codes.length === 0) return null;
  return (
    <ul className={styles.chips} aria-label="Regions">
      {codes.map((code) => {
        const s = status?.[code];
        const state = !s ? "pending" : s.ok ? "up" : "down";
        return (
          <li key={code} className={styles.chip} data-testid={`region-chip-${code}`} data-state={state}>
            <span className={styles.code}>{code}</span>
            <span>{!s ? "…" : s.ok ? (s.ms !== undefined ? `${s.ms} ms` : "up") : "down"}</span>
          </li>
        );
      })}
    </ul>
  );
}
