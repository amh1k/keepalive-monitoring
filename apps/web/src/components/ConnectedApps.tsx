import { useRef } from "react";
import type { ApiError } from "../api/client";
import { useConnections, useRemoveConnection } from "../api/queries";
import type { Connection } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { ConnectAssistant } from "./ConnectAssistant";
import st from "./DeployTokens.module.css";
import { LoadError, Loading } from "./LoadState";
import { utcWhen } from "./when";

function AppRow({ c, removing, error, onRemove }: { c: Connection; removing: boolean; error: ApiError | null; onRemove: () => void }) {
  return (
    <li className={st.token} data-testid={`app-${c.id}`}>
      {/* The host first: the name is what the app calls itself. */}
      <span className={st.name}>
        <b>{c.host}</b>
        <span>{`calls itself "${c.name}"`}</span>
      </span>
      <span className={st.used}>
        <span>{c.lastUsedAt ? `last used ${utcWhen(c.lastUsedAt)} UTC` : "never used"}</span>
        <span>allowed {utcWhen(c.createdAt)} UTC</span>
      </span>
      <button type="button" className={cx(s.btn, s.line, s.sm)} disabled={removing} onClick={onRemove} aria-label={`Remove ${c.name}, ${c.host}`}>
        Remove
      </button>
      {error && (
        <span role="alert" className={cx(s.err, st.wide)}>
          {error.status === 0 ? "No answer came, so the app may still be connected. Try again." : error.message}
        </span>
      )}
    </li>
  );
}

/** How to connect an assistant, and the apps that were allowed to read. */
export function ConnectedApps() {
  const apps = useConnections();
  const remove = useRemoveConnection();
  const heading = useRef<HTMLHeadingElement>(null);
  const onRemove = (c: Connection) => {
    if (!window.confirm(`Remove ${c.host} ("${c.name}")? It can't read your monitors any more, until you allow it again.`)) return;
    remove.mutate(c.id, { onSuccess: () => heading.current?.focus() });
  };
  return (
    <>
      <ConnectAssistant />

      <section className={ex.ex} aria-labelledby="apps-h">
        <div className={s.exHead}>
          <h2 id="apps-h" ref={heading} tabIndex={-1} className={st.heading}>
            Connected apps
          </h2>
          <span className={s.m}>a password reset removes them all</span>
        </div>
        {apps.data ? (
          apps.data.length > 0 ? (
            <ul className={st.tokens} aria-label="Connected apps">
              {apps.data.map((c) => (
                <AppRow
                  key={c.id}
                  c={c}
                  removing={remove.isPending}
                  error={remove.variables === c.id ? remove.error : null}
                  onRemove={() => onRemove(c)}
                />
              ))}
            </ul>
          ) : (
            <p className={cx(s.empty, st.none)}>No connected apps yet.</p>
          )
        ) : (
          <div className={s.inEx}>
            {apps.isError ? <LoadError what="Your connected apps" onRetry={() => void apps.refetch()} /> : <Loading rows={2} />}
          </div>
        )}
      </section>
    </>
  );
}
