import type { TimelineEvent } from "../api/types";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { utcTime } from "./StatusCell";

const ACTOR: Record<TimelineEvent["actor"], string> = { system: "system", user: "you", link: "from a link" };
const TONE: Record<string, string | undefined> = { OPENED: s.kOpened, ACKNOWLEDGED: s.kAck, RESOLVED: s.kResolved };

const CHANNEL: Record<string, string> = { WEBHOOK: "Webhook", DISCORD: "Discord", SLACK: "Slack", EMAIL: "Email" };

/** One line from the event's data, which the evaluator and notifier write in snake_case. */
function detail(e: TimelineEvent): string {
  const d = e.data;
  const type = typeof d.channel_type === "string" ? (CHANNEL[d.channel_type] ?? d.channel_type) : null;
  const parts = [
    type,
    d.event ?? d.event_type,
    d.http_status != null ? `HTTP ${String(d.http_status)}` : null,
    typeof d.attempts === "number" && d.attempts > 1 ? `attempt ${d.attempts}` : null,
    d.error ?? d.summary,
  ].filter((v) => v != null && v !== "");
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
