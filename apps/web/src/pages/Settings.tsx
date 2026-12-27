import { Link, useSearchParams } from "react-router";
import { usePageTitle } from "../app/usePageTitle";
import { useMe } from "../auth/session";
import { useProviders, useSignInMethods, useUnlink } from "../api/queries";
import type { Provider, SignInMethods } from "../api/types";
import { oauthMessage, PROVIDER_NAME, useStartProvider } from "../auth/oauth";
import { ProviderIcon } from "../auth/ProviderButtons";
import s from "../components/app.module.css";
import { ConnectedApps } from "../components/ConnectedApps";
import { DeployTokens } from "../components/DeployTokens";
import { LoadError, Loading } from "../components/LoadState";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import st from "./Settings.module.css";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "18 Dec, 11:30 UTC" */
function whenUtc(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${d.toISOString().slice(11, 16)} UTC`;
}

function ProviderRow({ p, methods, onLink, linking }: {
  p: Provider; methods: SignInMethods; onLink: () => void; linking: boolean;
}) {
  const unlink = useUnlink();
  const ident = methods.identities.find((i) => i.provider === p);
  const count = (methods.hasPassword ? 1 : 0) + methods.identities.length;
  const last = ident != null && count === 1;
  const name = PROVIDER_NAME[p];
  return (
    <div className={cx(s.ch, st.row)} data-testid={`method-${p}`}>
      <span className={s.ty}>{name.toUpperCase()}</span>
      <span className={s.nm}>
        <b className={st.name}>
          <ProviderIcon p={p} />
          {name}
        </b>
        <span>{ident ? (ident.email ?? "Linked") : "Not linked"}</span>
      </span>
      <span className={s.resCol}>
        {ident && (
          <span className={s.muted}>{ident.lastUsedAt ? `last used ${whenUtc(ident.lastUsedAt)}` : `linked ${whenUtc(ident.createdAt)}`}</span>
        )}
        {last && <span className={s.muted}>This is your only way to sign in</span>}
        {unlink.error && (
          <span className={s.resultErr} role="alert">
            {unlink.error.message}
          </span>
        )}
      </span>
      <span className={s.acts}>
        {ident ? (
          <button
            type="button"
            className={cx(s.btn, s.line, s.sm)}
            disabled={last || unlink.isPending}
            onClick={() => unlink.mutate(p)}
          >
            {`Unlink ${name}`}
          </button>
        ) : (
          <button type="button" className={cx(s.btn, s.line, s.sm)} disabled={linking} onClick={onLink}>
            {`Link ${name}`}
          </button>
        )}
      </span>
    </div>
  );
}

/** Account settings: how you sign in (password, GitHub, Google), the connected apps and the API tokens. */
export function Settings() {
  const me = useMe();
  const [params] = useSearchParams();
  const member = me.data != null && !me.data.isGuest;
  const methods = useSignInMethods(member);
  const providers = useProviders();
  const { start, pending, error } = useStartProvider();
  const linked = params.get("linked");
  const oauthError = params.get("oauth_error");
  usePageTitle("Settings");

  if (me.data?.isGuest) {
    return (
      <section className={s.screen}>
        <div className={s.screenTitle}>
          <h1>Settings</h1>
        </div>
        <p className={s.muted}>
          <Link to="/register">Create an account</Link> to manage how you sign in.
        </p>
      </section>
    );
  }

  const m = methods.data;
  // Offer a provider when the API has its keys, or when it is already linked (so it can be unlinked).
  const shown = (["github", "google"] as const).filter(
    (p) => (providers.data ?? []).includes(p) || m?.identities.some((i) => i.provider === p),
  );
  return (
    <section className={s.screen}>
      <div className={s.screenTitle}>
        <h1>Settings</h1>
      </div>
      {linked && (linked === "github" || linked === "google") && (
        <p role="status" className={s.result}>{`${PROVIDER_NAME[linked]} linked.`}</p>
      )}
      {oauthError && (
        <p role="alert" className={s.resultErr}>
          {oauthMessage(oauthError, params.get("provider"))}
        </p>
      )}
      {error && (
        <p role="alert" className={s.resultErr}>
          {error}
        </p>
      )}
      <section className={cx(ex.ex, s.chl)} aria-label="Sign-in methods">
        <div className={s.exHead}>
          <span className={s.t}>Sign-in methods</span>
          <span className={s.m}>use any of them; keep at least one</span>
        </div>
        {methods.isPending && (
          <div className={s.inEx}>
            <Loading rows={2} />
          </div>
        )}
        {methods.isError && (
          <div className={s.inEx}>
            <LoadError what="Your sign-in methods" onRetry={() => void methods.refetch()} />
          </div>
        )}
        {m && (
          <>
            <div className={cx(s.ch, st.row)} data-testid="method-password">
              <span className={s.ty}>PASSWORD</span>
              <span className={s.nm}>
                <b>Email and password</b>
                <span>{m.hasPassword ? `Set${me.data?.email ? ` for ${me.data.email}` : ""}` : "Not set"}</span>
              </span>
              <span className={s.resCol} />
              <span className={s.acts} />
            </div>
            {shown.map((p) => (
              <ProviderRow
                key={p}
                p={p}
                methods={m}
                linking={pending != null}
                onLink={() => void start(p, { link: true, returnTo: "/app/settings" })}
              />
            ))}
          </>
        )}
      </section>
      {features.mcp && member && <ConnectedApps />}
      {(features.deploys || features.mcp) && member && <DeployTokens />}
    </section>
  );
}

export default Settings;
