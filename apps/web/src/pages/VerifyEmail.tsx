import { useParams } from "react-router";
import { useVerifyEmail } from "../api/queries";
import s from "../components/app.module.css";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";

const FAILED: Record<string, string> = {
  LINK_EXPIRED: "This link has expired. Ask for a new one from the Alerts page.",
  LINK_INVALID: "This link isn't valid. Ask for a new one from the Alerts page.",
};

/** /verify-email/:token. Nothing is confirmed until the button is pressed (link prefetchers, D64). */
export function VerifyEmail() {
  const { token = "" } = useParams();
  const verify = useVerifyEmail(token);
  return (
    <div className={s.linkPage}>
      <span className={s.kicker}>Confirm address</span>
      <h1>Send Keepalive alerts to this inbox?</h1>
      <p>Alerts go to this address only after you confirm. Didn't ask for this? Close the page: nothing will be sent.</p>
      {verify.isSuccess ? (
        <span className={s.done} role="status">
          <i className={cx(ex.cell, ex.ok)} aria-hidden="true" />
          Address confirmed. Alerts will go to this inbox.
        </span>
      ) : (
        <div>
          <button type="button" className={cx(s.btn, s.primary)} disabled={verify.isPending} onClick={() => verify.mutate()}>
            Confirm address
          </button>
        </div>
      )}
      {verify.error && (
        <p role="alert" className={s.err}>
          {FAILED[verify.error.code] ?? verify.error.message}
        </p>
      )}
    </div>
  );
}

export default VerifyEmail;
