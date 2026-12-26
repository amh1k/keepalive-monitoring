import { useRef } from "react";
import { API_URL, type ApiError } from "../api/client";
import { useConnections, useRemoveConnection } from "../api/queries";
import type { Connection } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { Command } from "./Command";
import st from "./DeployTokens.module.css";
import { LoadError, Loading } from "./LoadState";
import { utcWhen } from "./when";

/**
 * Pasted into Claude Code. It holds no secret. `claude mcp login` refuses to run without a terminal, and the shell of
 * an assistant has none: script(1) gives it one. A running session doesn't load a new server (checked with 2.1.358).
 */
const PROMPT = `Connect Claude Code to Keepalive, my uptime monitor. It will be able to read my monitors, not to change them.

1. Run: claude mcp add --scope user --transport http keepalive ${API_URL}/mcp
   If keepalive already exists, go on.
2. Start the sign-in. It opens a page in my browser and waits until I press Allow there. Leave that to me. The command needs a terminal, so run it through script, with a timeout of 10 minutes:
   Linux: script -qec "claude mcp login keepalive" /dev/null
   macOS: script -q /dev/null claude mcp login keepalive
   On Windows, or if no page opens, ask me to run "claude mcp login keepalive" in a terminal of my own.
3. Then tell me to restart Claude Code with "claude --continue", because a running session doesn't load a new server.`;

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
      <section className={ex.ex} aria-labelledby="assistant-h">
        <div className={s.exHead}>
          <h2 id="assistant-h" className={st.heading}>
            Connect an assistant
          </h2>
          <span className={s.m}>it can read, not change</span>
        </div>
        <Command
          intro="Paste this into Claude Code. It adds Keepalive and opens a page here, where you press Allow."
          label="Setup prompt for Claude Code"
          code={PROMPT}
          copyLabel="Copy setup prompt"
          what="setup prompt"
          prompt
          note={`In another assistant that signs in through the browser, add a server or connector with the address ${API_URL}/mcp. What an assistant reads goes to the company that runs it.`}
        />
      </section>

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
