import type { RoundRow, VerdictName } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import styles from "./components.module.css";
import { VERDICT } from "./VerdictBadge";
import { utcWhen } from "./when";

const CELL: Record<VerdictName, string> = { UP: ex.ok!, DEGRADED: ex.deg!, DOWN: ex.fail!, UNKNOWN: ex.none! };
const COUNT = ["zero", "one", "two", "three", "four", "five", "six"];

function closedBy(r: RoundRow): string {
  const n = r.expectedRegions.length;
  if (r.closeReason === "DEADLINE") return "Time ran out before every city answered";
  if (r.closeReason !== "ALL_REPORTED") return "";
  return n === 1 ? "The only city answered" : n === 2 ? "Both answered" : `All ${COUNT[n] ?? n} answered`;
}

/** The latest finished rounds, one compact row each. A phone leaves out what an ordinary round repeats. */
export function RoundsTable({ rounds }: { rounds: RoundRow[] }) {
  if (rounds.length === 0) return <p className={styles.empty}>No finished rounds yet. A round ends when every city has answered or time runs out.</p>;
  return (
    <table className={styles.rounds}>
      <thead>
        <tr>
          <th scope="col">Time (UTC)</th>
          <th scope="col">Verdict</th>
          <th scope="col">Answers</th>
          <th scope="col">Failed</th>
          <th scope="col">How it ended</th>
        </tr>
      </thead>
      <tbody>
        {rounds.map((r) => (
          <tr key={r.scheduledAt}>
            <td className={styles.rTime}>
              <time dateTime={r.scheduledAt}>{utcWhen(r.scheduledAt)}</time>
            </td>
            <td>
              <span className={styles.rVerdict} data-testid="round-verdict" data-verdict={r.verdict ?? "NONE"}>
                <i className={cx(ex.cell, r.verdict ? CELL[r.verdict] : ex.none)} aria-hidden="true" />
                {r.verdict ? VERDICT[r.verdict] : "No data"}
              </span>
            </td>
            <td>
              {r.reporting} of {r.expectedRegions.length} answered, {r.quorum === 1 ? "1 is enough" : `${r.quorum} must agree`}
            </td>
            <td className={styles.rFailed} data-some={r.failures > 0 || undefined}>
              {r.failures > 0 ? `${r.failures} failed` : "None"}
            </td>
            <td className={styles.rEnd} data-late={r.closeReason === "DEADLINE" || undefined}>
              {closedBy(r)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
