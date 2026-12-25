import { Link, useParams } from "react-router";
import { ApiError } from "../api/client";
import { useAckByLink, useAckLink } from "../api/queries";
import { usePageTitle } from "../app/usePageTitle";
import s from "../components/app.module.css";
import { LoadError, Loading } from "../components/LoadState";
import { StatusCell, utcTime } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";

/** /ack/:token. Opening the link changes nothing (chat apps prefetch links); the button does the work (D54). */
export function AckPage() {
  const { token = "" } = useParams();
  const link = useAckLink(token);
  const ack = useAckByLink(token);
  // The incident can resolve between opening the link and pressing the button.
  const status = ack.data?.status ?? link.data?.status;
  usePageTitle(link.data ? `${link.data.monitorName} ${status === "RESOLVED" ? "incident resolved" : "is down"}` : "Acknowledge an incident");

  if (link.isPending) {
    return (
      <div className={s.linkPage}>
        <Loading rows={2} />
      </div>
    );
  }
  if (link.isError) {
    const code = link.error instanceof ApiError ? link.error.code : "";
    if (code === "NOT_FOUND") {
      return (
        <div className={s.linkPage}>
          <h1>This incident no longer exists</h1>
          <p>An incident is deleted together with its monitor.</p>
          <div>
            <Link to="/app/incidents" className={cx(s.btn, s.line)}>
              Go to Incidents
            </Link>
          </div>
        </div>
      );
    }
    if (code !== "LINK_EXPIRED" && code !== "LINK_INVALID") {
      return (
        <div className={s.linkPage}>
          <LoadError what="The incident" onRetry={() => void link.refetch()} />
        </div>
      );
    }
    const expired = code === "LINK_EXPIRED";
    return (
      <div className={s.linkPage}>
        <StatusCell status="EXPIRED" label={expired ? "Link expired" : "Link not valid"} />
        <h1>{expired ? "This link has expired" : "This link isn't valid"}</h1>
        <p>{expired ? "Acknowledge links last 7 days." : "It may have been copied incompletely."} Sign in to see the incident.</p>
        <div>
          <Link to="/login" className={cx(s.btn, s.line)}>
            Sign in
          </Link>
        </div>
      </div>
    );
  }

  const inc = link.data;
  return (
    <div className={s.linkPage}>
      <StatusCell
        status={status ?? inc.status}
        label={status === "RESOLVED" ? "Resolved" : `${status === "OPEN" ? "Open" : "Acknowledged, open"} since ${utcTime(inc.openedAt).slice(0, 5)} UTC`}
      />
      <h1>{inc.monitorName}</h1>
      {inc.summary && <p>{inc.summary}</p>}
      {ack.isSuccess && status !== "RESOLVED" ? (
        <span className={s.done} role="status">
          <i className={cx(ex.cell, s.ack)} aria-hidden="true" />
          Acknowledged
        </span>
      ) : status === "OPEN" ? (
        <div>
          <button type="button" className={cx(s.btn, s.primary)} disabled={ack.isPending} onClick={() => ack.mutate()}>
            Acknowledge incident
          </button>
        </div>
      ) : (
        <p role={ack.isSuccess ? "status" : undefined}>{status === "RESOLVED" ? "This incident is already resolved." : "Someone has already acknowledged this incident."}</p>
      )}
      {ack.error && (
        <p role="alert" className={s.err}>
          {ack.error.code === "LINK_EXPIRED" ? "This link has expired. Sign in to acknowledge the incident." : ack.error.message}
        </p>
      )}
      {status !== "OPEN" && (
        <div>
          <Link to={`/app/incidents/${inc.id}`} className={cx(s.btn, s.line)}>
            Open the incident
          </Link>
        </div>
      )}
      <p style={{ fontSize: 13 }}>
        {status === "OPEN" ? 'Acknowledged from this link, the incident shows "from a link".' : "Sign in with the account that owns this monitor to open it."}
      </p>
    </div>
  );
}

export default AckPage;
