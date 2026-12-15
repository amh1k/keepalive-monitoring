import type { VerdictName } from "../api/types";
import styles from "./components.module.css";

const LABEL: Record<VerdictName, string> = { UP: "Up", DEGRADED: "Degraded", DOWN: "Down", UNKNOWN: "Unknown" };

/** The monitor's verdict, or "No data" before its first closed round. */
export function VerdictBadge({ verdict, testId = "verdict-badge" }: { verdict: VerdictName | null | undefined; testId?: string }) {
  const v = verdict ?? null;
  return (
    <span className={styles.badge} data-testid={testId} data-verdict={v ?? "NONE"}>
      {v ? LABEL[v] : "No data"}
    </span>
  );
}
