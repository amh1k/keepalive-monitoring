import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { api, type ApiError } from "../api/client";
import { keys } from "../api/queries";
import type { User } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { adoptRequest, CONNECT_PATH } from "../auth/connectRequest";
import { useMe } from "../auth/session";
import s from "../components/app.module.css";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import a from "./Auth.module.css";

const FAILED: Record<string, string> = {
  LINK_EXPIRED:
    "This link has expired. Sign in with your email and password to get a new one.",
  LINK_INVALID:
    "This link isn't valid any more. A newer link may have been sent, or another sign-up confirmed this address first.",
  EMAIL_TAKEN:
    "Another account already uses this address. Sign in to that account instead.",
  ALREADY_CONFIRMED: "This address is already confirmed.",
};

/** /confirm-account/:token. Nothing happens until the button is pressed (link prefetchers, D64). */
export function ConfirmAccount() {
  usePageTitle("Finish creating your account");
  const { token = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const me = useMe();
  const confirm = useMutation<{ user: User }, ApiError>({
    mutationFn: () =>
      api<{ user: User }>("/api/v2/auth/confirm-email", {
        method: "POST",
        json: { token },
      }),
    onSuccess: async ({ user }) => {
      qc.setQueryData(keys.me, user);
      // An app may be waiting in the tab where the account was created. This is the tab that the user looks at now.
      const next = adoptRequest() ? CONNECT_PATH : "/app";
      await navigate(user.pendingMerge ? "/app/keep-monitors" : next, {
        replace: true,
      });
    },
  });
  const signedIn = me.data != null && !me.data.isGuest;
  return (
    <section className={a.page}>
      <h1>Finish creating your account</h1>
      <div className={cx(ex.ex, a.panel, a.sent)}>
        <p>
          Confirming makes this your account&apos;s email and signs you in. Your
          monitors stay as they are.
        </p>
        <div>
          <button
            type="button"
            className={cx(s.btn, s.primary)}
            disabled={confirm.isPending}
            onClick={() => confirm.mutate()}
          >
            Confirm my email
          </button>
        </div>
        {confirm.error && (
          <p role="alert" className={s.err}>
            {FAILED[confirm.error.code] ?? confirm.error.message}{" "}
            {confirm.error.code === "ALREADY_CONFIRMED" && signedIn ? (
              <Link to="/app">Open the dashboard</Link>
            ) : (
              confirm.error.code !== "LINK_INVALID" && (
                <Link to="/login">Sign in</Link>
              )
            )}
          </p>
        )}
      </div>
    </section>
  );
}

export default ConfirmAccount;
