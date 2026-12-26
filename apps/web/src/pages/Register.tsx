import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api } from "../api/client";
import { keys } from "../api/queries";
import type { User } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { CONNECT_PATH, keptRequest } from "../auth/connectRequest";
import { CredentialsForm } from "../auth/CredentialsForm";
import { appReturnTo, oauthMessage } from "../auth/oauth";
import { ProviderButtons } from "../auth/ProviderButtons";
import { Recheck } from "../auth/Recheck";
import { ResendLink } from "../auth/ResendLink";
import { safeNext } from "../auth/session";
import ex from "../landing/exhibit.module.css";
import styles from "./Auth.module.css";

export function Register() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get("next"));
  const oauthError = params.get("oauth_error");
  const [sentTo, setSentTo] = useState<string | null>(null);
  usePageTitle(sentTo ? "Check your inbox" : "Create an account");
  if (sentTo) {
    const appWaits = next === CONNECT_PATH && keptRequest() !== "";
    return (
      <section className={styles.page}>
        <h1>Check your inbox</h1>
        <div className={`${ex.ex} ${styles.panel} ${styles.sent}`}>
          <p>
            We sent a link to <b>{sentTo}</b>. Open it within 24 hours to finish creating your account.
          </p>
          <p className={styles.quiet}>
            Until then you are using a guest account. Monitors you add now stay when you confirm.
          </p>
          {appWaits && (
            <>
              <p>
                An app is waiting for your answer. Confirm in this browser, and its request opens again. Did you confirm on another device? Then
                press the button here.
              </p>
              <Recheck onMember={() => void navigate(next)} />
            </>
          )}
          <ResendLink />
        </div>
        <p className={styles.alt}>
          <Link to={appWaits ? "/app" : next}>Continue as a guest</Link>
        </p>
      </section>
    );
  }
  return (
    <section className={styles.page}>
      <h1>Create an account</h1>
      {oauthError && (
        <p role="alert" className={styles.oauthErr}>
          {oauthMessage(oauthError, params.get("provider"))}
        </p>
      )}
      <div className={`${ex.ex} ${styles.panel}`}>
        <ProviderButtons returnTo={appReturnTo(params.get("next"))} />
        <CredentialsForm
          mode="new"
          submitLabel="Create account"
          onSubmit={async (values) => {
            // A guest with a pending email until the link is clicked (email verification design).
            const { user } = await api<{ user: User }>("/api/v2/auth/register", { method: "POST", json: values });
            qc.setQueryData(keys.me, user);
            setSentTo(user.pendingEmail ?? values.email);
          }}
        />
      </div>
      <p className={styles.alt}>
        Already have one? <Link to={`/login${params.size ? `?${params}` : ""}`}>Sign in</Link>
      </p>
    </section>
  );
}

export default Register;
