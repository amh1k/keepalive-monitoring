import { useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { usePostUpdate, useStatusPages } from "../api/queries";
import type { IncidentDetail, StatusPage } from "../api/types";
import { useUnsavedChanges } from "../app/useUnsavedChanges";
import { useMe } from "../auth/session";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { LoadError } from "./LoadState";
import st from "./PublicUpdate.module.css";
import { statusPageMessage } from "./statusPage";

const MAX_LENGTH = 1000;
const MAX_UPDATES = 20;
/** Public pages list an incident for 30 days after it ended. */
const LISTED_MS = 30 * 86_400_000;

const FOREVER = "It can't be edited or deleted. To correct it, post another update.";

const and = (names: string[]) => names.join(" and ");

function UpdateForm({ incident, pages }: { incident: IncidentDetail; pages: StatusPage[] }) {
  const post = usePostUpdate(incident.id);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [posted, setPosted] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useUnsavedChanges(message.trim() !== "", "Leave this page? Your public update isn't posted and will be lost.");

  const live = pages.filter((p) => p.published);
  const hidden = pages.filter((p) => !p.published);
  const hiddenText = hidden.length > 0 && `${and(hidden.map((p) => p.title))} ${hidden.length > 1 ? "aren't" : "isn't"} published. The update appears there once you publish ${hidden.length > 1 ? "them" : "it"}.`;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (post.isPending) return;
    const text = message.trim();
    if (!text || text.length > MAX_LENGTH) {
      setProblem(text ? `Use at most ${MAX_LENGTH} characters.` : "Enter the text of the update.");
      field.current?.focus();
      return;
    }
    const where = live.length > 0 ? `Everyone with the address of ${and(live.map((p) => `"${p.title}"`))} can read it.` : hiddenText;
    if (!window.confirm(`Post this update? ${where} ${FOREVER}`)) return;
    setPosted(false);
    post.mutate(text, {
      onSuccess: () => {
        setMessage("");
        setPosted(true);
      },
    });
  };

  const invalid = post.error?.code === "VALIDATION_FAILED" ? `Use 1 to ${MAX_LENGTH} characters, without control characters.` : null;
  const error = problem ?? invalid;
  return (
    <form className={s.exBody} onSubmit={onSubmit} noValidate>
      <p className={st.text}>
        {live.length > 0 && "Everyone with the page's address can read it. "}
        {FOREVER} {hiddenText}
      </p>
      <div className={s.field}>
        <label htmlFor="public-update">Message</label>
        <textarea
          id="public-update"
          ref={field}
          rows={3}
          className={cx(s.input, st.message)}
          value={message}
          readOnly={post.isPending}
          onChange={(e) => {
            setMessage(e.target.value);
            setProblem(null);
            setPosted(false);
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "public-update-err public-update-count" : "public-update-count"}
        />
        {error && (
          <span id="public-update-err" className={s.err}>
            {error}
          </span>
        )}
        <span id="public-update-count" className={s.dur}>
          {message.trim().length} of {MAX_LENGTH} characters
        </span>
      </div>
      <div className={s.ackbar}>
        <button type="submit" className={cx(s.btn, s.line)} disabled={post.isPending}>
          {post.isPending ? "Posting…" : "Post update"}
        </button>
        <span role="status" className={st.none}>
          {posted && (live.length > 0 ? "Posted. The public page can take two minutes to show it." : "Posted. Nobody sees it until you publish the page.")}
        </span>
      </div>
      {post.error && !invalid && (
        <p role="alert" className={s.err} style={{ margin: 0 }}>
          {statusPageMessage(
            post.error,
            "it isn't known whether the update was posted. Once the connection is back, look for it under Events before you post it again.",
          )}
        </p>
      )}
    </form>
  );
}

/** "Post a public update", for members whose monitor is on a status page. */
export function PublicUpdate({ incident }: { incident: IncidentDetail }) {
  const me = useMe();
  const member = me.data != null && !me.data.isGuest;
  const pages = useStatusPages(member);
  if (!member || (!pages.data && !pages.isError)) return null;
  if (!pages.data) return <LoadError what="Your status pages" onRetry={() => void pages.refetch()} />;

  const on = pages.data.flatMap((p) => {
    const m = p.monitors.find((x) => x.monitorId === incident.monitorId);
    return m ? [{ page: p, name: m.displayName }] : [];
  });
  if (on.length === 0) {
    return (
      <p className={st.none}>
        {incident.monitorName} is on none of your status pages, so there is no public update to post.{" "}
        <Link to="/app/status-pages">Status pages</Link>
      </p>
    );
  }
  const count = incident.timeline.filter((e) => e.kind === "STATUS_UPDATE").length;
  const unlisted = incident.resolvedAt !== null && Date.now() - Date.parse(incident.resolvedAt) > LISTED_MS;
  return (
    <section className={ex.ex} aria-label="Post a public update">
      <div className={s.exHead}>
        <span className={s.t}>Post a public update</span>
        <span className={s.m}>{on.map(({ page, name }) => `on ${page.title}, as ${name}`).join("; ")}</span>
      </div>
      {unlisted ? (
        <p className={s.empty} style={{ margin: 0 }}>
          This incident ended more than 30 days ago, so status pages no longer show it.
        </p>
      ) : count >= MAX_UPDATES ? (
        <p className={s.empty} style={{ margin: 0 }}>
          This incident already has {MAX_UPDATES} public updates. It can't have more.
        </p>
      ) : (
        <UpdateForm incident={incident} pages={on.map((o) => o.page)} />
      )}
    </section>
  );
}
