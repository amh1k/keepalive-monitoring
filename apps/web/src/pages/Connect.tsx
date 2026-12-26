import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Link, useLocation } from "react-router";
import { api, ApiError } from "../api/client";
import { keys } from "../api/queries";
import type { ConnectAnswer, ConnectQuestion, ConnectReply } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { dropRequest, keptMinutes, keptRequest } from "../auth/connectRequest";
import { Recheck } from "../auth/Recheck";
import { browser } from "../auth/redirect";
import { useMe } from "../auth/session";
import s from "../components/app.module.css";
import { Loading } from "../components/LoadState";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import a from "./Auth.module.css";
import c from "./Connect.module.css";
import { NotFound } from "./NotFound";
import { ALL_READ, AccessChoice, useAccessChoice } from "./AccessChoice";

const TIMEOUT_MS = 20_000;
/** Codex CLI and Gemini CLI wait 5 minutes for the answer. The page can't see whether they still do. */
const WAIT_MINUTES = 4;

/** The API only gives http and https addresses. A script here would run as our page, so this looks once more. */
const isWeb = (url: string) => /^https?:\/\//.test(url);

function Panel({ title, children, ref }: { title: string; children: ReactNode; ref?: Ref<HTMLDivElement> }) {
  return (
    <section className={cx(a.page, c.page)}>
      <h1>{title}</h1>
      <div ref={ref} className={cx(ex.ex, a.panel, a.sent, c.panel)}>{children}</div>
    </section>
  );
}

/**
 * False for a second after the page appears or its window comes to the front. Another site could ask for a double click
 * and open this page under the pointer in between.
 */
function useSettled(): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      setSettled(false);
      clearTimeout(timer);
      timer = setTimeout(() => setSettled(true), 1000);
    };
    wait();
    window.addEventListener("focus", wait);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", wait);
    };
  }, []);
  return settled;
}

const BackLink = ({ host, url }: { host: string; url: string }) =>
  isWeb(url) ? (
    <p>
      <a href={url} rel="noreferrer">
        Go back to {host}
      </a>
    </p>
  ) : null;

/**
 * The question itself. The host is the first thing said, because the app chose its own name. An app without a proven
 * host has only the address its answer goes to, so that comes first then.
 */
function Ask({ q, email }: { q: ConnectQuestion; email: string }) {
  const qc = useQueryClient();
  const settled = useSettled();
  // Longer than a moment only when the user signed in or made an account first.
  const [minutes] = useState(keptMinutes);
  const [done, setDone] = useState<{ allow: boolean; url: string } | null>(null);
  const offered = features.mcpWrite ? q.choice : undefined;
  const choice = useAccessChoice();
  const [missing, setMissing] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const answer = useMutation<{ url: string }, ApiError, ConnectReply>({
    mutationFn: (reply) => api<{ url: string }>(`/api/v2/connect/${q.id}`, { method: "POST", json: reply, timeoutMs: TIMEOUT_MS }),
    onSuccess: ({ url }, { allow }) => {
      dropRequest();
      setDone({ allow, url });
      // After a no, another site only gets the browser when the user asks for it. A program on this computer waits
      // for the answer, so it gets that at once.
      if (isWeb(url) && (allow || q.returnTo.thisComputer)) browser.replace(url);
    },
    onError: (e) => {
      if (e.status === 401) qc.setQueryData(keys.me, null);
    },
  });

  const onAllow = () => {
    if (!offered) return answer.mutate({ allow: true });
    const none = choice.monitors !== "all" && choice.monitors.length === 0;
    setMissing(none);
    if (none) return panel.current?.querySelector<HTMLElement>('[name="monitor"]')?.focus();
    answer.mutate({ allow: true, access: choice.access, monitors: choice.monitors });
  };
  const app = q.app.host === null ? `The app that calls itself "${q.app.name}"` : q.app.name;
  const returnTo = (
    <div>
      <dt>The answer goes to</dt>
      <dd>
        <span className={cx(q.app.host === null ? c.first : c.plain)} data-testid="return-to">
          {q.returnTo.thisComputer ? `a program on this computer (${q.returnTo.host})` : q.returnTo.host}
        </span>
      </dd>
    </div>
  );

  if (done) {
    return (
      <Panel title={done.allow ? "Allowed" : "Not allowed"}>
        <p role="status">
          {done.allow
            ? `${app} can now ${offered ? choice.allowed : "read your account"}. You can remove it in Settings.`
            : `${app} can't read your account.`}{" "}
          {q.returnTo.thisComputer ? "You can close this tab." : done.allow && `Going back to ${q.returnTo.host}.`}
        </p>
        {/* Not after a yes: the address holds a code that works once, and a second visit would disconnect the app. */}
        {!done.allow && !q.returnTo.thisComputer && <BackLink host={q.returnTo.host} url={done.url} />}
      </Panel>
    );
  }
  return (
    <Panel title={offered ? "Allow this app to use your account?" : "Allow this app to read your account?"} ref={panel}>
      <dl className={c.facts}>
        {q.app.host === null && returnTo}
        <div>
          <dt>App</dt>
          <dd>
            {q.app.host === null ? (
              <span className={c.plain}>
                The app didn&apos;t prove who it is. It calls itself <bdi data-testid="app-name">{q.app.name}</bdi>.
              </span>
            ) : (
              <>
                <b data-testid="app-host">{q.app.host}</b>
                <span>
                  calls itself <bdi data-testid="app-name">{q.app.name}</bdi>
                </span>
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>Your account</dt>
          <dd>{email}</dd>
        </div>
        {!offered && (
          <div>
            <dt>It can read</dt>
            <dd>{ALL_READ}</dd>
          </div>
        )}
        {q.app.host !== null && returnTo}
      </dl>
      {offered && (
        <AccessChoice
          offered={offered}
          choice={choice}
          missing={missing && choice.monitors !== "all" && choice.monitors.length === 0}
        />
      )}
      {q.returnTo.thisComputer && (
        <p className={c.warn}>
          {q.app.host !== null && `Any program on this computer can ask in the name of ${q.app.host}. `}Continue only if you just started this
          yourself.
        </p>
      )}
      {minutes >= WAIT_MINUTES && (
        <p className={c.warn} data-testid="late">
          The app asked {minutes} minutes ago and may have stopped waiting. If your browser shows an error after you press Allow, ask your assistant
          to connect again. You won&apos;t need to create the account again.
        </p>
      )}
      <p className={a.quiet}>What the app reads goes to the company that runs it. You can remove the app in Settings at any time.</p>
      <div className={c.actions}>
        <button type="button" className={cx(s.btn, s.primary)} disabled={!settled || answer.isPending} onClick={onAllow}>
          {offered ? choice.button : "Allow"}
        </button>
        <button type="button" className={cx(s.btn, s.line)} disabled={answer.isPending} onClick={() => answer.mutate({ allow: false })}>
          Deny
        </button>
      </div>
      {answer.error && (
        <p role="alert" className={s.err}>
          {answer.error.status === 0 ? "No answer came. Try again, or start again from your assistant." : answer.error.message}
        </p>
      )}
    </Panel>
  );
}

/** /app/connect: an app sent the user here to ask for access. The API checks the page's query; this page only shows it. */
export function Connect() {
  usePageTitle("Allow an app");
  const me = useMe();
  const qc = useQueryClient();
  const { search } = useLocation();
  // Read once: answering drops it, and the page still shows the answer then.
  const [kept] = useState(keptRequest);
  const query = (search || kept).replace(/^\?/, "");
  const member = me.data != null && !me.data.isGuest;
  // Every load is a new request on the server, so nothing here loads it again by itself.
  const asked = useQuery<ConnectAnswer, ApiError>({
    queryKey: ["connect", query],
    queryFn: () => api<ConnectAnswer>("/api/v2/connect", { method: "POST", json: { query }, timeoutMs: TIMEOUT_MS }),
    enabled: features.mcp && member && query !== "",
    retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const signedOut = asked.error?.status === 401;
  useEffect(() => {
    if (signedOut) qc.setQueryData(keys.me, null);
  }, [signedOut, qc]);

  if (!features.mcp) return <NotFound />;
  if (query === "") {
    return (
      <Panel title="Nothing to allow">
        <p>An app opens this page when it wants to read your account. Start from your assistant.</p>
      </Panel>
    );
  }
  if (!member) {
    // The request waits in this tab (RequireUser), and is shown as soon as there is an account.
    if (me.data?.pendingEmail) {
      return (
        <Panel title="Confirm your email first">
          <p>
            We sent a link to <b>{me.data.pendingEmail}</b>. Open it in this browser, and the app&apos;s request opens again. Did you confirm on another
            device? Then press the button here.
          </p>
          <Recheck />
        </Panel>
      );
    }
    return (
      <Panel title="Create an account first">
        <p>
          An app can&apos;t read a guest account. <Link to="/register?next=/app/connect">Create an account</Link> or{" "}
          <Link to="/login?next=/app/connect">sign in</Link>, and the app&apos;s request opens again.
        </p>
      </Panel>
    );
  }
  if (asked.isPending) return <Loading />;
  if (asked.isError) {
    // The app's own mistakes don't go away by asking again.
    const later = ["APP_UNREADABLE", "APP_LIMIT"].includes(asked.error.code) || ![400, 403].includes(asked.error.status);
    return (
      <Panel title="This app can't be connected">
        <p role="alert">{asked.error.status === 0 ? "Keepalive didn't answer." : `${asked.error.message}.`}</p>
        {later && (
          <div>
            <button type="button" className={cx(s.btn, s.line)} onClick={() => void asked.refetch()}>
              Try again
            </button>
          </div>
        )}
      </Panel>
    );
  }
  if ("refusal" in asked.data) {
    const { message, returnTo } = asked.data.refusal;
    return (
      <Panel title="This app can't be connected">
        <p role="alert">{message}.</p>
        <BackLink {...returnTo} />
      </Panel>
    );
  }
  // A key per request: what was chosen for one isn't there for the next.
  return <Ask key={asked.data.question.id} q={asked.data.question} email={me.data?.email ?? ""} />;
}

export default Connect;
