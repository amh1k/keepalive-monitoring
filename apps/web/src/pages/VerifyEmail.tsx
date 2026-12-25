import { Link, useParams } from "react-router";
import { useVerifyEmail } from "../api/queries";
import { usePageTitle } from "../app/usePageTitle";
import s from "../components/app.module.css";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";

const FAILED: Record<string, string> = {
  LINK_EXPIRED: "This link has expired.",
  LINK_INVALID: "This link isn't valid.",
  NOT_FOUND: "This channel no longer exists.",
};

/** /verify-email/:token. Nothing is confirmed until the button is pressed (link prefetchers, D64). */
export function VerifyEmail() {
  const { token = "" } = useParams();
  const verify = useVerifyEmail(token);
  const failed = verify.error ? FAILED[verify.error.code] : undefined;
  usePageTitle("Confirm an alert address");
  return (
    <div className={s.linkPage}>
      <span className={s.kicker}>Confirm address</span>
      <h1>Send Keepalive alerts to this inbox?</h1>
      <p>Alerts go to this address only after you confirm. Didn't ask for this? Close the page: nothing will be sent.</p>
      {verify.isSuccess ? (
        <>
          <span className={s.done} role="status">
            <i className={cx(ex.cell, ex.ok)} aria-hidden="true" />
            Address confirmed. This inbox can get alerts now.
          </span>
          <p>Next, send it a test from Alerts. Then pick it on the page of each monitor that should use it.</p>
          <div>
            <Link to="/app/channels" className={cx(s.btn, s.line)}>
              Go to Alerts
            </Link>
          </div>
        </>
      ) : failed ? null : (
        <div>
          <button type="button" className={cx(s.btn, s.primary)} disabled={verify.isPending} onClick={() => verify.mutate()}>
            Confirm address
          </button>
        </div>
      )}
      {verify.error && (
        <p role="alert" className={s.err}>
          {failed ? (
            <>
              {/* The API mails a link only when an address is added, so this is what gives a new one. */}
              {failed}{" "}
              {verify.error.code === "NOT_FOUND" ? "To use this address, open " : "To get a new one, open "}
              <Link to="/app/channels">Alerts</Link>
              {verify.error.code === "NOT_FOUND" ? " and add it again." : ", delete the channel and add the address again."}
            </>
          ) : (
            verify.error.message
          )}
        </p>
      )}
    </div>
  );
}

export default VerifyEmail;
