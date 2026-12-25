import type { RoundRow } from "../api/types";
import { VerdictBadge } from "./VerdictBadge";
import styles from "./components.module.css";

/** The latest closed rounds. On a phone each row becomes a small card. */
export function RoundsTable({ rounds }: { rounds: RoundRow[] }) {
  if (rounds.length === 0) return <p className={styles.muted}>No closed rounds yet.</p>;
  return (
    <table className={styles.rounds}>
      <thead>
        <tr>
          <th>Time</th>
          <th>Verdict</th>
          <th>Reporting</th>
          <th>Failures</th>
          <th>Closed by</th>
        </tr>
      </thead>
      <tbody>
        {rounds.map((r) => (
          <tr key={r.scheduledAt}>
            <td data-label="Time">{new Date(r.scheduledAt).toLocaleTimeString()}</td>
            <td data-label="Verdict">
              <VerdictBadge verdict={r.verdict} testId="round-verdict" />
            </td>
            <td data-label="Reporting">
              {r.reporting}/{r.expectedRegions.length} (quorum {r.quorum})
            </td>
            <td data-label="Failures">{r.failures}</td>
            <td data-label="Closed by">{r.closeReason?.toLowerCase() ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
