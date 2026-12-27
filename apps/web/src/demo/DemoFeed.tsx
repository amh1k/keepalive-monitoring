import { Link } from "react-router";
import { skipped } from "../api/skipped";
import type { DemoFeedRow, DemoState } from "../api/types";
import app from "../components/app.module.css";
import { formatDuration, StatusCell, utcTime } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./DemoFeed.module.css";

const CHANNEL_OFF = "demo feed off";

function RowStatus({ row }: { row: DemoFeedRow }) {
  const skip = skipped(row);
  // The line below the list gives this reason once for all rows.
  if (skip) return <StatusCell status="SKIPPED" label={skip.why && skip.reason !== CHANNEL_OFF ? `Not sent, ${skip.why}` : undefined} />;
  if (row.status !== "DELIVERED" || !row.deliveredAt) return <StatusCell status={row.status} />;
  return <span className={s.ok}>{`delivered in ${formatDuration(Date.parse(row.deliveredAt) - Date.parse(row.createdAt))}`}</span>;
}

/** The guest's demo alerts as a log, newest first. The text is fixed server-side: never anything a guest typed. */
export function DemoFeed({ demo, offerAccount }: { demo: DemoState; offerAccount: boolean }) {
  const invite = import.meta.env.VITE_DEMO_DISCORD_INVITE;
  const rows = [...demo.feed].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const alerted = rows.some((f) => f.event === "DOWN" && (f.status === "DELIVERED" || f.status === "SKIPPED"));
  // As of the newest alert that is done: whether the demo's Discord channel is switched off.
  const newest = rows.find((f) => f.status === "DELIVERED" || f.status === "SKIPPED");
  const channelOff = newest != null && skipped(newest)?.reason === CHANNEL_OFF;
  return (
    <section className={cx(ex.ex, s.feed)} aria-label="Demo feed">
      <div className={s.intro}>
        <h2>Demo feed</h2>
        <p>Alerts for Demo target, newest first. Times are in UTC.</p>
      </div>
      <div className={s.rows}>
        {rows.length === 0 && (
          <span className={s.empty}>
            No alerts yet. Break the demo site to get one.
          </span>
        )}
        {rows.map((f) => (
          <div key={f.id} className={s.row} data-testid={`feed-row-${f.id}`}>
            <span>{utcTime(f.createdAt)}</span>
            <span className={f.event === "DOWN" ? s.down : s.up}>{f.event}</span>
            <span className={s.txt}>{f.summary}</span>
            <RowStatus row={f} />
          </div>
        ))}
      </div>
      {/* The guest has just seen an alert, sent or only listed: the moment to ask. */}
      {alerted && offerAccount && (
        <div className={s.offer}>
          <p>With an account, you can send alerts to your own Discord, Slack, email or webhook.</p>
          <Link to="/register" className={cx(app.btn, app.primary)}>
            Create an account
          </Link>
        </div>
      )}
      {channelOff && (
        <div className={s.foot}>
          <span>The demo's Discord channel is switched off, so alerts are only listed here.</span>
        </div>
      )}
      {invite && !channelOff && (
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
