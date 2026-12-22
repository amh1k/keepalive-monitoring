import { Link } from "react-router";
import type { DemoState } from "../api/types";
import app from "../components/app.module.css";
import { formatDuration, StatusCell, utcTime } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./DemoFeed.module.css";

/** The guest's demo alerts as a log, newest first. The text is fixed server-side: never anything a guest typed. */
export function DemoFeed({ demo, offerAccount }: { demo: DemoState; offerAccount: boolean }) {
  const invite = import.meta.env.VITE_DEMO_DISCORD_INVITE;
  const rows = [...demo.feed].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const delivered = rows.some((f) => f.event === "DOWN" && f.status === "DELIVERED");
  return (
    <section className={cx(ex.ex, s.feed)} aria-label="Demo feed">
      <div className={app.exHead}>
        <span className={app.t}>Demo feed</span>
        <span className={app.m}>alerts for Demo target, newest first, in UTC</span>
      </div>
      <div className={s.rows}>
        {rows.length === 0 && (
          <span className={s.empty}>
            No alerts yet. Break the demo target to get one.
          </span>
        )}
        {rows.map((f) => (
          <div key={f.id} className={s.row} data-testid={`feed-row-${f.id}`}>
            <span>{utcTime(f.createdAt)}</span>
            <span className={f.event === "DOWN" ? s.down : s.up}>{f.event}</span>
            <span className={s.txt}>{f.summary}</span>
            {f.status === "DELIVERED" && f.deliveredAt ? (
              <span className={s.ok}>{`delivered in ${formatDuration(Date.parse(f.deliveredAt) - Date.parse(f.createdAt))}`}</span>
            ) : (
              <StatusCell status={f.status} />
            )}
          </div>
        ))}
      </div>
      {/* The guest has just seen an alert arrive: the moment to ask. */}
      {delivered && offerAccount && (
        <div className={s.offer}>
          <p>With an account, alerts like this go to your own Discord, Slack, email or webhook.</p>
          <Link to="/register" className={cx(app.btn, app.primary)}>
            Do this for your own site
          </Link>
        </div>
      )}
      {invite && (
        <div className={s.foot}>
          <span>The same alerts go to a public Discord channel, with fixed text.</span>
          <a href={invite} target="_blank" rel="noreferrer noopener">
            Open the public Discord channel
          </a>
        </div>
      )}
    </section>
  );
}
