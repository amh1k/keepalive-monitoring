import { useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { useCreateStatusPage, useStatusPages } from "../api/queries";
import type { StatusPage } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { useMe } from "../auth/session";
import s from "../components/app.module.css";
import { LoadError, Loading } from "../components/LoadState";
import { fieldIssue, MAX_PAGES, PublishedState, StatusPagesForGuests, statusPageMessage, TITLE_RULE } from "../components/statusPage";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import st from "./StatusPages.module.css";

function PageRow({ page }: { page: StatusPage }) {
  const n = page.monitors.length;
  return (
    <div className={st.page}>
      <PublishedState published={page.published} />
      <span className={s.who}>
        <Link to={`/app/status-pages/${page.id}`}>{page.title}</Link>
        <span>
          {page.url ?? `Address: ${page.slug}`}, {n === 0 ? "no monitors" : n === 1 ? "1 monitor" : `${n} monitors`}
        </span>
      </span>
      {page.published && page.url && (
        <a href={page.url} target="_blank" rel="noopener noreferrer" aria-label={`View page: ${page.title}`}>
          View page
        </a>
      )}
    </div>
  );
}

function NewPage() {
  const create = useCreateStatusPage();
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [blank, setBlank] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);

  const err = create.error;
  const titleError = blank || fieldIssue(err, "title") ? TITLE_RULE : null;
  const taken = err?.code === "SLUG_TAKEN";
  const text = err && statusPageMessage(err, "the page may have been created. Look at the list above before you try again.");
  const slugError = taken ? text : fieldIssue(err, "slug");

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (create.isPending) return;
    if (!title.trim()) {
      setBlank(true);
      titleRef.current?.focus();
      return;
    }
    create.mutate({ title: title.trim(), slug: slug.trim() }, { onSuccess: (p) => navigate(`/app/status-pages/${p.id}`) });
  };

  return (
    <form className={cx(s.exBody, st.form)} onSubmit={onSubmit} noValidate>
      <p className={st.text}>Nothing is public until you publish the page. First you choose its monitors and the names visitors see.</p>
      <div className={s.field}>
        <label htmlFor="sp-title">Title</label>
        <input
          id="sp-title"
          ref={titleRef}
          className={s.input}
          value={title}
          maxLength={100}
          autoComplete="off"
          onChange={(e) => {
            setTitle(e.target.value);
            setBlank(false);
          }}
          aria-invalid={titleError ? true : undefined}
          aria-describedby={titleError ? "sp-title-err" : undefined}
        />
        {titleError && (
          <span id="sp-title-err" className={s.err}>
            {titleError}
          </span>
        )}
      </div>
      <div className={s.field}>
        <label htmlFor="sp-slug">Address</label>
        <input
          id="sp-slug"
          className={s.input}
          value={slug}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setSlug(e.target.value)}
          aria-invalid={slugError ? true : undefined}
          aria-describedby={slugError ? "sp-slug-err sp-slug-help" : "sp-slug-help"}
        />
        {slugError && (
          <span id="sp-slug-err" className={s.err}>
            {slugError}
          </span>
        )}
        <span id="sp-slug-help" className={st.small}>
          The last part of the page's address, for example acme. 3 to 40 lowercase letters, digits and hyphens.
        </span>
      </div>
      <div>
        <button type="submit" className={cx(s.btn, s.primary)} disabled={create.isPending}>
          {create.isPending ? "Creating…" : "Create page"}
        </button>
      </div>
      {text && !titleError && !slugError && (
        <p role="alert" className={s.err} style={{ margin: 0 }}>
          {text}
        </p>
      )}
    </form>
  );
}

/** /app/status-pages: the account's pages, and the form for a new one. */
export function StatusPages() {
  const me = useMe();
  const isGuest = me.data?.isGuest ?? true;
  const pages = useStatusPages(!isGuest);
  usePageTitle("Status pages");

  const list = pages.data ?? [];
  return (
    <section className={s.screen}>
      <div className={s.screenTitle}>
        <h1>Status pages</h1>
        {pages.data && (
          <span className={cx(s.mono, s.muted)} style={{ fontSize: 13 }}>
            {list.length} of {MAX_PAGES}
          </span>
        )}
      </div>
      {isGuest ? (
        <StatusPagesForGuests />
      ) : (
        <>
          <p className={cx(s.muted, st.text)}>
            A page that shows your customers which services work. Anyone with its address can read it, without signing in.
          </p>
          <section className={ex.ex} aria-label="Your status pages">
            {pages.data ? (
              list.length > 0 ? (
                list.map((p) => <PageRow key={p.id} page={p} />)
              ) : (
                <p className={s.empty} style={{ margin: 0 }}>
                  No status pages yet.
                </p>
              )
            ) : (
              <div className={s.inEx}>
                {pages.isError ? <LoadError what="Your status pages" onRetry={() => void pages.refetch()} /> : <Loading rows={2} />}
              </div>
            )}
          </section>
          {pages.data && (
            <section className={ex.ex} aria-label="New status page">
              <div className={s.exHead}>
                <span className={s.t}>New status page</span>
              </div>
              {list.length >= MAX_PAGES ? (
                <p className={s.empty} style={{ margin: 0 }}>
                  An account can have at most {MAX_PAGES} status pages. Delete one to make another.
                </p>
              ) : (
                <NewPage />
              )}
            </section>
          )}
        </>
      )}
    </section>
  );
}

export default StatusPages;
