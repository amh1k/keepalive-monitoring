import { utcTime } from "./StatusCell";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "12:00:10" today, "13 December, 09:30:00" on another day (with the year when it differs). Always UTC. */
export function utcWhen(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const today = new Date(now);
  if (d.toISOString().slice(0, 10) === today.toISOString().slice(0, 10)) return utcTime(iso);
  const year = d.getUTCFullYear() === today.getUTCFullYear() ? "" : ` ${d.getUTCFullYear()}`;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year}, ${utcTime(iso)}`;
}
