import { useEffect, useState } from "react";
import type { MonitorDetail } from "../api/types";
import styles from "../pages/MonitorPage.module.css";
import { utcWhen } from "./when";

const DAY_MS = 86_400_000;
const DEFAULT_WARN_DAYS = 14;

/** The time, read again every minute: the page can stay open for days. */
function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** Days are rounded up, as in the warning message (services/evaluator, certNotice). */
function expiry(notAfter: string, issuer: string | null, now: number): string {
  const left = Date.parse(notAfter) - now;
  const by = issuer ? `, issued by ${issuer}` : "";
  const when = `${utcWhen(notAfter, now)} UTC`;
  const today = new Date(notAfter).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10);
  if (left <= 0) return `expired ${today ? "today at" : "on"} ${when}${by}`;
  if (today) return `expires today at ${when}${by}`;
  const days = Math.ceil(left / DAY_MS);
  return `${days} ${days === 1 ? "day" : "days"} left${by}, expires ${when}`;
}

/** One line about the monitor's certificate. Nothing until a check has seen one. */
export function CertificateLine({ m }: { m: Pick<MonitorDetail, "tls" | "tlsWarnDays" | "followRedirects"> }) {
  const now = useMinute();
  if (!m.tls) return null;
  const { notAfter, issuer } = m.tls;
  const warn = Date.parse(notAfter) - now <= (m.tlsWarnDays ?? DEFAULT_WARN_DAYS) * DAY_MS;
  return (
    <span className={styles.since} style={warn ? { color: "var(--accent)" } : undefined} data-testid="certificate">
      {m.followRedirects ? "Certificate of the final address" : "Certificate"}: {expiry(notAfter, issuer, now)}
    </span>
  );
}
