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

export function Login() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get("next"));
  const oauthError = params.get("oauth_error");
  return (
    <section className={styles.page}>
      <h1>Sign in</h1>
      {oauthError && (
        <p role="alert" className={styles.oauthErr}>
          {oauthMessage(oauthError, params.get("provider"))}
        </p>
      )}
      <div className={`${ex.ex} ${styles.panel}`}>
        <ProviderButtons returnTo={appReturnTo(params.get("next"))} />
        <CredentialsForm
          mode="login"
          submitLabel="Sign in"
          onSubmit={async (values) => {
            const { user } = await api<{ user: User }>("/api/v2/auth/login", { method: "POST", json: values });
            qc.setQueryData(keys.me, user);
            await navigate(next, { replace: true });
          }}
        />
      </div>
      <p className={styles.alt}>
        No account? <Link to={`/register${params.size ? `?${params}` : ""}`}>Create one</Link>
      </p>
    </section>
  );
}

export default Login;
