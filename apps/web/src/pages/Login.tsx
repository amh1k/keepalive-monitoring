import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api, ApiError } from "../api/client";
import { keys } from "../api/queries";
import type { User } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { CONNECT_PATH, keptRequest } from "../auth/connectRequest";
import type { Credentials } from "../auth/credentials";
import { CredentialsForm } from "../auth/CredentialsForm";
import { appReturnTo, oauthMessage } from "../auth/oauth";
import { ProviderButtons } from "../auth/ProviderButtons";
import { ResendLink } from "../auth/ResendLink";
import { safeNext } from "../auth/session";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import styles from "./Auth.module.css";

export function Login() {
  usePageTitle("Sign in");
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // A sign-in with a provider that failed comes back without `next`, while an app may still wait for an answer.
  const asked = params.get("next") ?? (keptRequest() ? CONNECT_PATH : null);
  const next = safeNext(asked);
  const oauthError = params.get("oauth_error");
  /** Set when the password was right but the email was never confirmed: what the resend sends. */
  const [unconfirmed, setUnconfirmed] = useState<Credentials | null>(null);
  return (
    <section className={styles.page}>
      <h1>Sign in</h1>
      {oauthError && (
        <p role="alert" className={styles.oauthErr}>
          {oauthMessage(oauthError, params.get("provider"))}
        </p>
      )}
      <div className={`${ex.ex} ${styles.panel}`}>
        <ProviderButtons returnTo={appReturnTo(asked)} />
        <CredentialsForm
          mode="login"
          submitLabel="Sign in"
          onSubmit={async (values) => {
            setUnconfirmed(null);
            let user: User;
            try {
              ({ user } = await api<{ user: User }>("/api/v2/auth/login", { method: "POST", json: values }));
            } catch (e) {
              if (e instanceof ApiError && e.code === "EMAIL_NOT_CONFIRMED") setUnconfirmed(values);
              throw e;
            }
            qc.setQueryData(keys.me, user);
            // Guest monitors that didn't fit wait for a choice first (guest-to-account design).
            await navigate(user.pendingMerge ? "/app/keep-monitors" : next, { replace: true });
          }}
        />
        {unconfirmed && <ResendLink credentials={unconfirmed} />}
      </div>
      {features.passwordReset && (
        <p className={styles.alt}>
          <Link to="/forgot-password">Forgot your password?</Link>
        </p>
      )}
      <p className={styles.alt}>
        No account? <Link to={`/register${params.size ? `?${params}` : ""}`}>Create one</Link>
      </p>
    </section>
  );
}

export default Login;
