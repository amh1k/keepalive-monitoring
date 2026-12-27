/** What an app changed, in the words of the monitor form. */
import { amount, every } from "./cron";
import { joinCities } from "./regions";

type City = (code: string) => string;
type Words = { label: string; say: (v: unknown, city: City) => string; none?: string };

const text = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : JSON.stringify(v));
const seconds = (say: (s: number) => string) => (v: unknown) => (typeof v === "number" ? say(v) : text(v));
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const ms = (v: unknown) => `${text(v)} ms`;
const statuses = (v: unknown) =>
  Array.isArray(v) ? v.map((r) => (Array.isArray(r) ? (r[0] === r[1] ? text(r[0]) : `${text(r[0])}-${text(r[1])}`) : text(r))).join(", ") : text(v);

const FIELDS: Record<string, Words> = {
  name: { label: "Name", say: text },
  target: { label: "Address", say: text },
  type: { label: "Type", say: text },
  keyword: { label: "Keyword", say: (v) => `"${text(v)}"` },
  keywordMode: { label: "The page must", say: (v) => (v === "NOT_CONTAINS" ? "not contain it" : "contain it") },
  intervalS: { label: "Interval", say: seconds((s) => capital(every(s))) },
  regions: { label: "Check from", say: (v, city) => (Array.isArray(v) ? joinCities(v.map((r) => city(text(r)))) : text(v)) },
  quorum: { label: "Cities that must agree", say: text, none: "Majority" },
  failureThreshold: { label: "Failed rounds in a row before an incident opens", say: text },
  recoveryThreshold: { label: "Passed rounds in a row before it ends", say: text },
  expectStatus: { label: "Expected status", say: statuses },
  timeoutMs: { label: "Timeout", say: ms },
  maxLatencyMs: { label: "Max latency", say: ms, none: "No limit" },
  tlsWarnDays: { label: "Warn me this many days before", say: text },
  periodS: { label: "How often it runs", say: seconds((s) => capital(every(s))) },
  cronExpr: { label: "Cron expression", say: text },
  timezone: { label: "Time zone", say: text },
  graceS: { label: "How long to wait before alerting", say: seconds((s) => (s === 0 ? "Don't wait" : amount(s))) },
};

export type Line = { field: string; label: string; from: string; to: string };

/** One line per setting, in the form's order. An unknown one keeps the API's name, so that nothing is left out. */
export function changeLines(changes: Record<string, { from: unknown; to: unknown }>, city: City): Line[] {
  const order = Object.keys(FIELDS);
  const rank = (f: string) => (order.includes(f) ? order.indexOf(f) : order.length);
  return Object.entries(changes)
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([field, { from, to }]) => {
      const words = Object.hasOwn(FIELDS, field) ? FIELDS[field]! : { label: field, say: text };
      const say = (v: unknown) => (v == null ? (words.none ?? "none") : words.say(v, city));
      return { field, label: words.label, from: say(from), to: say(to) };
    });
}
