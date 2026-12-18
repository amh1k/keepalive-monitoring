import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api } from "../api/client";
import { keys } from "../api/queries";
import type { User } from "../api/types";
import { CredentialsForm } from "../auth/CredentialsForm";
import { appReturnTo, oauthMessage } from "../auth/oauth";
import { ProviderButtons } from "../auth/ProviderButtons";
import { safeNext } from "../auth/session";
import ex from "../landing/exhibit.module.css";
import styles from "./Auth.module.css";

export function Register() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get("next"));
  const oauthError = params.get("oauth_error");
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
            const { user } = await api<{ user: User }>("/api/v2/auth/register", { method: "POST", json: values });
            qc.setQueryData(keys.me, user);
            await navigate(next, { replace: true });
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
