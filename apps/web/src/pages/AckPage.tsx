import { Link, useParams } from "react-router";
import { ApiError } from "../api/client";
import { useAckByLink, useAckLink } from "../api/queries";
import s from "../components/app.module.css";
import { StatusCell, utcTime } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";

/** /ack/:token. Opening the link changes nothing (chat apps prefetch links); the button does the work (D54). */
export function AckPage() {
  const { token = "" } = useParams();
  const link = useAckLink(token);
  const ack = useAckByLink(token);

  if (link.isPending) {
    return (
      <div className={s.linkPage}>
        <p role="status">Loading…</p>
      </div>
    );
  }
  if (link.isError) {
    const expired = link.error instanceof ApiError && link.error.code === "LINK_EXPIRED";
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
        status={inc.status}
        label={inc.status === "RESOLVED" ? "Resolved" : `${inc.status === "OPEN" ? "Open" : "Acknowledged"} · since ${utcTime(inc.openedAt).slice(0, 5)} UTC`}
      />
      <h1>{inc.monitorName}</h1>
      {inc.summary && <p>{inc.summary}</p>}
      {ack.isSuccess ? (
        <span className={s.done} role="status">
          <i className={cx(ex.cell, s.ack)} aria-hidden="true" />
          Acknowledged
        </span>
      ) : inc.status === "OPEN" ? (
        <div>
          <button type="button" className={cx(s.btn, s.primary)} disabled={ack.isPending} onClick={() => ack.mutate()}>
            Acknowledge incident
          </button>
        </div>
      ) : (
        <p>{inc.status === "RESOLVED" ? "This incident is already resolved." : "Someone has already acknowledged this incident."}</p>
      )}
      {ack.error && (
        <p role="alert" className={s.err}>
          {ack.error.code === "LINK_EXPIRED" ? "This link has expired. Sign in to acknowledge the incident." : ack.error.message}
        </p>
      )}
      <p style={{ fontSize: 13 }}>Acknowledged from this link, the incident shows "from a link".</p>
    </div>
  );
}

export default AckPage;
