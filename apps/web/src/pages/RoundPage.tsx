import { Link, useParams } from "react-router";
import { ApiError } from "../api/client";
import { useMonitor, useRound } from "../api/queries";
import { usePageTitle } from "../app/usePageTitle";
import app from "../components/app.module.css";
import { Loading, LoadError } from "../components/LoadState";
import { utcWhen } from "../components/when";
import { roundPath } from "../follow/address";
import { Follow, roundTitle } from "../follow/Follow";
import type { Subject } from "../follow/round";
import { usePlace } from "../follow/usePlace";
import s from "./RoundPage.module.css";

const is = (e: unknown, status: number) => e instanceof ApiError && e.status === status;

/** One stored round of the user's own monitor, in the same player as the public page. */
export function RoundPage() {
  const { id = "", at = "" } = useParams();
  const monitor = useMonitor(id);
  const detail = useRound(id, at);
  const { params, first, visit, onPlace } = usePlace();
  const m = monitor.data;
  const d = detail.data;
  usePageTitle(m && d ? `${m.name}, round of ${utcWhen(d.round.scheduledAt)} UTC` : "A round");

  if (is(monitor.error, 404)) {
    return (
      <p role="alert">
        This monitor does not exist. <Link to="/app">Back to the dashboard</Link>
      </p>
    );
  }
  if (is(detail.error, 404) || is(detail.error, 400)) {
    return (
      <p role="alert">
        This round is not stored. Rounds are kept for 30 days. <Link to={`/app/monitors/${id}`}>Back to the monitor</Link>
      </p>
    );
  }
  if (!m || !d) {
    const failed = monitor.isError ? monitor : detail.isError ? detail : null;
    return failed ? <LoadError what="This round" onRetry={() => void failed.refetch()} /> : <Loading rows={6} />;
  }

  const back = <Link to={`/app/monitors/${id}`}>Back to the monitor</Link>;
  if (m.type === "HEARTBEAT") {
    return <p>A cron job calls Keepalive when it has run. Keepalive sends it nothing, so there is no request to follow. {back}</p>;
  }
  // Nothing to replay yet. The query asks again until the round has closed.
  if (d.round.closedAt === null) return <p role="status">This round is not finished yet. It opens here as soon as it is. {back}</p>;

  const place = params.size > 0 ? `?${params}` : ""; // the next round opens at the same step and city
  const subject: Subject = { kind: "own", monitor: m, round: d.round };
  return (
    <article className={s.page}>
      <header className={s.head}>
        <div>
          <span className={app.kicker}>
            <Link to="/app">Dashboard</Link> / <Link to={`/app/monitors/${m.id}`}>{m.name}</Link> / Round
          </span>
          <h1>Follow one round</h1>
        </div>
        <nav aria-label="Other rounds">
          {d.previousAt ? <Link to={`${roundPath(m.id, d.previousAt)}${place}`}>Earlier round</Link> : <span>No earlier round</span>}
          {d.nextAt ? <Link to={`${roundPath(m.id, d.nextAt)}${place}`}>Later round</Link> : <span>No later round</span>}
        </nav>
      </header>
      <Follow
        key={`${d.round.scheduledAt} ${visit}`}
        subject={subject}
        step={first.step}
        region={first.region}
        onPlace={onPlace}
        title={roundTitle(subject)}
        meta="Stored round"
      />
      <p className={s.more}>
        To see what each kind of failure looks like, <Link to="/how-a-check-works">break the example round</Link>.
      </p>
    </article>
  );
}

export default RoundPage;
