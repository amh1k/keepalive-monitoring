import { useEffect, useRef, useState, type FormEvent } from "react";
import { API_URL, type ApiError } from "../api/client";
import { useCreateToken, useRevokeToken, useTokens } from "../api/queries";
import type { ApiToken } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import st from "./DeployTokens.module.css";
import { LoadError, Loading } from "./LoadState";
import { utcWhen } from "./when";

/** As the API has them. */
const MOST = 5;
const NAME_LENGTH = 100;

/** The line for a CI job. The token stays in the job's secrets, so it is a variable here. */
const COMMAND = `curl -fsS -X POST ${API_URL}/api/v2/deploys \\
  -H "Authorization: Bearer $KEEPALIVE_TOKEN" -H 'Content-Type: application/json' \\
  -d '{"service":"api","version":"1.4.2","commit":"a1b2c3d","url":"https://github.com/me/app/actions/runs/1"}'`;

function useCopy() {
  const [said, setSaid] = useState("");
  const copy = async (what: string, text: string, el: HTMLElement | null) => {
    try {
      await navigator.clipboard.writeText(text);
      setSaid(`Copied the ${what}.`);
    } catch {
      // No clipboard on a page without HTTPS, or the browser refused.
      if (el) getSelection()?.selectAllChildren(el);
      setSaid(`Copying isn't available here. The ${what} is selected: copy it by hand.`);
    }
  };
  return { said, copy };
}

/** The new token, in full. It takes the focus when it appears, because it can't be read again later. */
function Secret({ name, secret, onDone }: { name: string; secret: string; onDone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const code = useRef<HTMLElement>(null);
  const { said, copy } = useCopy();
  useEffect(() => box.current?.focus(), []);
  return (
    <div className={st.part}>
      <div ref={box} tabIndex={-1} className={cx(s.secret, st.secret)} role="group" aria-label="New API token">
        <span className={s.kicker} style={{ color: "var(--accent)" }}>
          {`Token "${name}", shown once`}
        </span>
        <code ref={code} data-testid="token-secret">
          {secret}
        </code>
        <p>Copy it now: it can't be shown again. Store it as a secret of your pipeline, for example as KEEPALIVE_TOKEN.</p>
        <div className={st.actions}>
          <button type="button" className={cx(s.btn, s.line, s.sm)} onClick={() => void copy("token", secret, code.current)}>
            Copy token
          </button>
          <button type="button" className={cx(s.btn, s.line, s.sm)} onClick={onDone}>
            Hide it
          </button>
          <span role="status" className={cx(s.muted, st.said)}>
            {said}
          </span>
        </div>
      </div>
    </div>
  );
}

function TokenRow({ t, revoking, error, onRevoke }: { t: ApiToken; revoking: boolean; error: ApiError | null; onRevoke: () => void }) {
  return (
    <li className={st.token} data-testid={`token-${t.id}`}>
      <span className={st.name}>
        <b>{t.name}</b>
        <span className={s.mono}>{t.tokenPrefix}…</span>
      </span>
      <span className={st.used}>
        <span>{t.lastUsedAt ? `last used ${utcWhen(t.lastUsedAt)} UTC` : "never used"}</span>
        <span>created {utcWhen(t.createdAt)} UTC</span>
      </span>
      <button type="button" className={cx(s.btn, s.line, s.sm)} disabled={revoking} onClick={onRevoke} aria-label={`Revoke ${t.name}`}>
        Revoke
      </button>
      {error && (
        <span role="alert" className={cx(s.err, st.wide)}>
          {error.status === 0 ? "No answer came, so the token may still work. Try again." : error.message}
        </span>
      )}
    </li>
  );
}

/** API tokens: they let a CI job record deploys, and nothing else. */
export function DeployTokens() {
  const tokens = useTokens();
  // The secret is here only: not in a cache, the storage or the address. It is gone when the page is left.
  const [made, setMade] = useState<{ token: ApiToken; secret: string } | null>(null);
  const create = useCreateToken((token, secret) => setMade({ token, secret }));
  // Here and not in the row: the row is gone once this has worked.
  const revoke = useRevokeToken();
  const onRevoke = (t: ApiToken) => {
    const ask = `Revoke the token "${t.name}"? Pipelines that use it can't record deploys any more. Deploys already recorded stay. This can't be undone.`;
    if (!window.confirm(ask)) return;
    revoke.mutate(t.id, {
      onSuccess: () => {
        setMade((m) => (m?.token.id === t.id ? null : m));
        heading.current?.focus();
      },
    });
  };
  const [name, setName] = useState("");
  const [missing, setMissing] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const command = useRef<HTMLElement>(null);
  const { said, copy } = useCopy();

  const list = tokens.data;
  const full = (list?.length ?? 0) >= MOST;
  const error = missing
    ? "Enter a name"
    : create.error && (create.error.status === 0
      ? "No answer came, so the token may have been created. If it is in the list, revoke it and create another."
      : (create.error.details?.[0]?.message ?? create.error.message));

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (create.isPending) return;
    const text = name.trim();
    setMissing(text === "");
    if (text === "") {
      input.current?.focus();
      return;
    }
    create.mutate(text, { onSuccess: () => setName(""), onError: () => input.current?.focus() });
  };

  return (
    <section className={ex.ex} aria-labelledby="tokens-h">
      <div className={s.exHead}>
        <h2 id="tokens-h" ref={heading} tabIndex={-1} className={st.heading}>
          API tokens
        </h2>
        <span className={s.m}>{`for deploys only, at most ${MOST}`}</span>
      </div>

      {made && (
        <Secret
          key={made.token.id}
          name={made.token.name}
          secret={made.secret}
          onDone={() => {
            setMade(null);
            heading.current?.focus();
          }}
        />
      )}

      {list ? (
        list.length > 0 ? (
          <ul className={st.tokens} aria-label="API tokens">
            {list.map((t) => (
              <TokenRow
                key={t.id}
                t={t}
                revoking={revoke.isPending}
                error={revoke.variables === t.id ? revoke.error : null}
                onRevoke={() => onRevoke(t)}
              />
            ))}
          </ul>
        ) : (
          <p className={cx(s.empty, st.none)}>No tokens yet.</p>
        )
      ) : (
        <div className={s.inEx}>
          {tokens.isError ? <LoadError what="Your API tokens" onRetry={() => void tokens.refetch()} /> : <Loading rows={2} />}
        </div>
      )}

      <form className={st.part} onSubmit={onSubmit} noValidate>
        {full ? (
          <p className={cx(s.muted, st.text)}>{`You have ${MOST} tokens, which is the most. Revoke one to create another.`}</p>
        ) : (
          <div className={s.field}>
            <label htmlFor="token-name">Name of a new token</label>
            <div className={st.create}>
              <input
                ref={input}
                id="token-name"
                className={s.input}
                placeholder="GitHub Actions"
                maxLength={NAME_LENGTH}
                autoComplete="off"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setMissing(false);
                }}
                {...(error && { "aria-invalid": true, "aria-describedby": "token-error" })}
              />
              <button type="submit" className={cx(s.btn, s.primary)} disabled={create.isPending}>
                {create.isPending ? "Creating…" : "Create token"}
              </button>
            </div>
          </div>
        )}
        {error && (
          <p id="token-error" role="alert" className={cx(s.err, st.text)}>
            {error}
          </p>
        )}
      </form>

      <div className={cx(st.part, st.how)}>
        <p className={st.text}>
          Run this at the end of a deployment. The deploy is then marked on the charts of every monitor that lists the service in its form.
        </p>
        <pre tabIndex={0} aria-label="Command that records a deploy">
          <code ref={command}>{COMMAND}</code>
        </pre>
        <p className={cx(s.muted, st.text)}>service and version are required, commit and url are optional. A token can record 60 deploys an hour.</p>
        <div className={st.actions}>
          <button type="button" className={cx(s.btn, s.line, s.sm)} onClick={() => void copy("command", COMMAND, command.current)}>
            Copy command
          </button>
          <span role="status" className={cx(s.muted, st.said)}>
            {said}
          </span>
        </div>
      </div>
    </section>
  );
}
