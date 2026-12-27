import { cx } from "../landing/motion";
import ex from "../landing/exhibit.module.css";
import s from "./app.module.css";

/** "1 min 40 s", "20 s", "0.4 s", "12 min", "1 h 5 min". */
export function formatDuration(ms: number): string {
  if (ms >= 0 && ms < 50) return "less than 0.1 s";
  if (ms < 10_000) return `${Math.round(ms / 100) / 10} s`;
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
  if (m > 0) return sec > 0 ? `${m} min ${sec} s` : `${m} min`;
  return `${sec} s`;
}

/** hh:mm:ss in UTC, the time every ledger and log uses. */
export function utcTime(iso: string): string {
  return new Date(iso).toISOString().slice(11, 19);
}

/** "15 Dec 2026" in UTC. */
export function utcDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

type Tone = "open" | "ackd" | "res" | "mute";
const LOOK: Record<string, { tone: Tone; cell: string; word: string }> = {
  OPEN: { tone: "open", cell: ex.fail!, word: "Open" },
  ACKNOWLEDGED: { tone: "ackd", cell: s.ack!, word: "Acknowledged" },
  RESOLVED: { tone: "res", cell: ex.ok!, word: "Resolved" },
  DELIVERED: { tone: "res", cell: ex.ok!, word: "Delivered" },
  FAILED: { tone: "open", cell: ex.fail!, word: "Failed" },
  SKIPPED: { tone: "mute", cell: ex.none!, word: "Not sent" },
  PENDING: { tone: "mute", cell: ex.wait!, word: "Pending" },
  SENDING: { tone: "mute", cell: ex.wait!, word: "Sending" },
  UNVERIFIED: { tone: "ackd", cell: ex.none!, word: "Check your inbox" },
};

/** A status as a word plus a cell (never a coloured pill). `label` replaces the word. */
export function StatusCell({ status, label, testId }: { status: string; label?: string; testId?: string }) {
  const look = LOOK[status] ?? { tone: "mute" as Tone, cell: ex.none!, word: status };
  return (
    <span className={cx(s.st, s[look.tone])} data-status={status} data-testid={testId}>
      <i className={cx(ex.cell, look.cell)} aria-hidden="true" />
      {label ?? look.word}
    </span>
  );
}
