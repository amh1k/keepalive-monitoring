import type { TimelineEvent } from "../api/types";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { utcTime } from "./StatusCell";

const ACTOR: Record<TimelineEvent["actor"], string> = { system: "system", user: "you", link: "from a link" };
const TONE: Record<string, string | undefined> = { OPENED: s.kOpened, ACKNOWLEDGED: s.kAck, RESOLVED: s.kResolved };

function detail(e: TimelineEvent): string {
  const d = e.data;
  const parts = [d.channelName, d.event, d.httpStatus, d.error ?? d.summary].filter((v) => v != null && v !== "");
  return parts.map(String).join(" · ");
}

/** The incident's events, oldest first, with who did each. */
export function EventLedger({ events }: { events: TimelineEvent[] }) {
  const sorted = [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || Number(a.id) - Number(b.id));
  return (
    <table className={s.evl} aria-label="Ledger">
      <tbody>
        {sorted.map((e) => (
          <tr key={e.id}>
            <td className={cx(s.t, s.tnum)}>{utcTime(e.at)}</td>
            <td className={cx(s.k, TONE[e.kind])}>{e.kind}</td>
            <td>{detail(e)}</td>
            <td className={s.w}>{ACTOR[e.actor]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
