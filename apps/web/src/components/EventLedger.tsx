import type { IncidentAlert, TimelineEvent } from "../api/types";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { CAUSE, cronCause } from "./cron";
import { joinCities, useCityName } from "./regions";
import { utcTime } from "./StatusCell";
import { utcWhen } from "./when";

const ACTOR: Record<TimelineEvent["actor"], string> = { system: "system", user: "you", link: "from a link" };
const TONE: Record<string, string | undefined> = { OPENED: s.kOpened, ALERT_FAILED: s.kOpened, ACKNOWLEDGED: s.kAck, RESOLVED: s.kResolved, STATUS_UPDATE: s.kPublic };

const CHANNEL: Record<string, string> = { WEBHOOK: "Webhook", DISCORD: "Discord", SLACK: "Slack", EMAIL: "Email" };

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
/** "ALERT_QUEUED" to "Alert queued". */
const words = (v: string) => v.charAt(0).toUpperCase() + v.slice(1).toLowerCase().replaceAll("_", " ");

/** "the webhook (Incident bot)", or null when the event doesn't know its channel ("UNKNOWN": nothing was sent). */
function channelName(type: string | null, name: string | undefined): string | null {
  if (!type || type === "UNKNOWN") return name ?? null;
  const kind = type === "WEBHOOK" ? "the webhook" : type === "EMAIL" ? "email" : (CHANNEL[type] ?? words(type));
  return name ? `${kind} (${name})` : kind;
}

/**
 * One event as a sentence. The data is written in snake_case by the evaluator (OPENED, ALERT_QUEUED, RESOLVED),
 * the notifier (ALERT_DELIVERED, ALERT_FAILED) and the API (ACKNOWLEDGED). The channel's name comes from `alerts`.
 */
export function eventSentence(e: TimelineEvent, alerts: IncidentAlert[], city: (code: string) => string): string {
  const d = e.data;
  const event = text(d.event) ?? text(d.event_type);
  const message = event ? `${words(event)} message` : "message";
  const alert = alerts.find((a) => (d.outbox_id != null ? a.id === d.outbox_id : a.channelId === d.channel_id));
  const type = text(d.channel_type) ?? alert?.channelType ?? null;
  const channel = channelName(type, alert?.channelName);
  const how = [
    typeof d.attempts === "number" && d.attempts > 1 ? `, attempt ${d.attempts}` : "",
    d.http_status != null ? `, HTTP ${String(d.http_status)}` : "",
  ].join("");
  const why = text(d.error) ?? text(d.summary);
  const because = why ? `: ${why}` : "";

  switch (e.kind) {
    case "OPENED": {
      const codes = Array.isArray(d.failing_regions) ? d.failing_regions.map(String) : [];
      const cls = text(d.error_class);
      const cause = cronCause({ errorClass: cls, failingRegions: codes });
      if (cause) return `Incident opened${because || `: ${CAUSE[cause]}`}`;
      const cities = codes.map(city);
      if (cities.length === 0) return `Incident opened${cls ? ` with ${cls}` : ""}${because}`;
      return `Incident opened. ${joinCities(cities)} failed${cls ? ` with ${cls}` : ""}${because}`;
    }
    case "ALERT_QUEUED":
      return `${words(message)} queued${channel ? ` for ${channel}` : ""}${because}`;
    case "ALERT_DELIVERED": {
      // For email the receiver that answered is the mail service, not the inbox.
      if (type === "EMAIL") return `The email service accepted the ${message}${alert ? ` for ${alert.channelName}` : ""}${how}${because}`;
      const who = channel ?? "the channel";
      return `${who.charAt(0).toUpperCase()}${who.slice(1)} accepted the ${message}${how}${because}`;
    }
    case "ALERT_FAILED":
      return `The ${message}${channel ? ` to ${channel}` : ""} failed${how}${because}`;
    case "ACKNOWLEDGED":
      return `Incident acknowledged${because}`;
    case "RESOLVED":
      return `Incident resolved${because}`;
    // The owner's own words, as visitors of the status page read them.
    case "STATUS_UPDATE":
      return `Public update: ${text(d.body) ?? "no text"}`;
    case "DEPLOY_DETECTED": {
      const what = [text(d.service), text(d.version)].filter(Boolean).join(" ") || "A new version";
      const at = text(d.deployed_at);
      return `${what} was deployed${at && !Number.isNaN(Date.parse(at)) ? ` at ${utcWhen(at)} UTC` : ""} and may be related`;
    }
    // Kinds the database allows but nothing writes yet.
    default:
      return `${words(e.kind)}${channel ? `, ${channel}` : ""}${event ? `, ${message}` : ""}${how}${because}`;
  }
}

/** The incident's events, oldest first, with who did each. */
export function EventLedger({ events, alerts = [] }: { events: TimelineEvent[]; alerts?: IncidentAlert[] }) {
  const city = useCityName();
  const sorted = [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || Number(a.id) - Number(b.id));
  return (
    <table className={s.evl} aria-label="Events">
      <tbody>
        {sorted.map((e) => (
          <tr key={e.id} data-kind={e.kind}>
            <td className={cx(s.t, s.tnum)}>{utcTime(e.at)}</td>
            <td className={cx(s.k, TONE[e.kind])}>{eventSentence(e, alerts, city)}</td>
            <td className={s.w}>{ACTOR[e.actor]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
