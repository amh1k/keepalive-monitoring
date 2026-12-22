import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiError } from "../api/client";
import { useDeleteStatusPage, useMonitors, useSavePageMonitors, useStatusPage, useUpdateStatusPage } from "../api/queries";
import type { MonitorSummary, StatusPage, StatusPageMonitor } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { useUnsavedChanges } from "../app/useUnsavedChanges";
import { useMe } from "../auth/session";
import s from "../components/app.module.css";
import { LoadError, Loading } from "../components/LoadState";
import {
  fieldIssue, MAX_PAGE_MONITORS, PublishedState, StatusPagesForGuests, statusPageMessage, TITLE_RULE, TWO_MINUTES,
} from "../components/statusPage";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import st from "./StatusPages.module.css";

/** Only what was changed: a field that wasn't touched follows the server. */
type Meta = { title?: string; slug?: string };
type Item = StatusPageMonitor;

const NOT_SAVED = "it isn't known whether this was saved. Your changes are still here: save them again.";

const sameList = (a: Item[], b: Item[]) =>
  a.length === b.length && a.every((m, i) => m.monitorId === b[i]!.monitorId && m.displayName === b[i]!.displayName);

/** The first neutral name that is free. The monitor's own name may be private, so it is never suggested. */
function freeName(items: Item[]): string {
  const used = new Set(items.map((m) => m.displayName.trim()));
  let n = 1;
  while (used.has(`Service ${n}`)) n++;
  return `Service ${n}`;
}

function Panel({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <section className={ex.ex} aria-label={title}>
      <div className={s.exHead}>
        <span className={s.t}>{title}</span>
        {meta && <span className={s.m}>{meta}</span>}
      </div>
      {children}
    </section>
  );
}

/** Your names beside the public ones, to read before they are public. It takes the focus when it appears. */
function PublicCheck({ title, names, monitors, confirm, pending, onConfirm, onCancel, children }: {
  title: string; names: Item[]; monitors: MonitorSummary[]; confirm: string; pending: boolean;
  onConfirm(): void; onCancel(): void; children?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div ref={box} tabIndex={-1} role="group" aria-label={title} className={st.check}>
      <h2>{title}</h2>
      {children}
      {names.length > 0 && (
        <table className={st.names}>
          <thead>
            <tr>
              <th scope="col">Your name for it</th>
              <th scope="col">Visitors read</th>
            </tr>
          </thead>
          <tbody>
            {names.map((m) => {
              const own = monitors.find((x) => x.id === m.monitorId)?.name;
              const shown = m.displayName.trim();
              return (
                <tr key={m.monitorId}>
                  <td>{own ?? "Unknown monitor"}</td>
                  <td>
                    {shown}
                    {own?.trim().toLowerCase() === shown.toLowerCase() && <small> (the same as your own name)</small>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className={s.ackbar}>
        <button type="button" className={cx(s.btn, s.primary)} disabled={pending} onClick={onConfirm}>
          {confirm}
        </button>
        <button type="button" className={cx(s.btn, s.line)} disabled={pending} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function TitleAndAddress({ page, draft, setDraft, dirty }: {
  page: StatusPage; draft: Meta; setDraft(next: (cur: Meta) => Meta): void; dirty: boolean;
}) {
  const save = useUpdateStatusPage(page.id);
  const [blank, setBlank] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const title = draft.title ?? page.title;
  const slug = draft.slug ?? page.slug;
  const moves = slug.trim() !== page.slug;

  // Once the server has exactly these values there is nothing left to complain about, whatever was answered.
  const err = dirty ? save.error : null;
  const titleError = blank || fieldIssue(err, "title") ? TITLE_RULE : null;
  const text = err && statusPageMessage(err, NOT_SAVED);
  const slugError = err?.code === "SLUG_TAKEN" ? text : fieldIssue(err, "slug");

  const edit = (change: Meta) => {
    setBlank(false);
    if (!save.isPending) save.reset();
    setDraft((cur) => ({ ...cur, ...change }));
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (save.isPending || !dirty) return;
    if (!title.trim()) {
      setBlank(true);
      titleRef.current?.focus();
      return;
    }
    const patch = { ...(title !== page.title && { title: title.trim() }), ...(moves && { slug: slug.trim() }) };
    // What was typed while it was being saved stays.
    save.mutate(patch, { onSuccess: () => setDraft((cur) => (cur === draft ? {} : cur)) });
  };

  return (
    <Panel title="Title and address" meta="visitors see both">
      <form className={cx(s.exBody, st.form)} onSubmit={onSubmit} noValidate>
        <div className={s.field}>
          <label htmlFor="sp-title">Title</label>
          <input
            id="sp-title"
            ref={titleRef}
            className={s.input}
            value={title}
            maxLength={100}
            autoComplete="off"
            onChange={(e) => edit({ title: e.target.value })}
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
            onChange={(e) => edit({ slug: e.target.value })}
            aria-invalid={slugError ? true : undefined}
            aria-describedby={slugError ? "sp-slug-err sp-slug-help" : "sp-slug-help"}
          />
          {slugError && (
            <span id="sp-slug-err" className={s.err}>
              {slugError}
            </span>
          )}
          <span id="sp-slug-help" className={st.small}>
            {page.url ? `The last part of the page's address, now ${page.url}.` : "The last part of the page's address."} 3 to 40 lowercase
            letters, digits and hyphens.
          </span>
          {moves && (
            <span className={st.small}>
              Links to the old address, {page.slug}, stop working when you save.{page.published && ` ${TWO_MINUTES}.`} It stays reserved for you
              for 30 days. After that another account can take it, and old links would open their page.
            </span>
          )}
        </div>
        <div className={s.ackbar}>
          <button type="submit" className={cx(s.btn, s.line)} disabled={!dirty || save.isPending}>
            {save.isPending ? "Saving…" : "Save title and address"}
          </button>
          <span role="status" className={st.small}>
            {dirty ? "Not saved yet." : save.isSuccess || save.isError ? "Saved." : ""}
          </span>
        </div>
        {text && !titleError && !slugError && (
          <p role="alert" className={s.err} style={{ margin: 0 }}>
            {text}
          </p>
        )}
      </form>
    </Panel>
  );
}

type Focus = { id: string; on: "up" | "down" | "remove" | "name" } | { on: "add" };

function MonitorList({ page, monitors, items, setDraft, dirty }: {
  page: StatusPage; monitors: MonitorSummary[]; items: Item[]; setDraft(next: (cur: Item[] | null) => Item[] | null): void; dirty: boolean;
}) {
  const save = useSavePageMonitors(page.id);
  const [picked, setPicked] = useState("");
  const [said, setSaid] = useState("");
  const [showBlank, setShowBlank] = useState(false);
  const [asking, setAsking] = useState(false);
  /** The order that was sent: the API names a wrong field by its place in it. */
  const [sent, setSent] = useState<string[]>([]);
  const list = useRef<HTMLDivElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const savedRef = useRef<HTMLSpanElement>(null);
  const focus = useRef<Focus | null>(null);
  // Closed for good: it must not come back by itself after the next edit.
  if (asking && !dirty) setAsking(false);

  // A moved row is another element in the page, or its button is off now, so the browser drops the focus.
  useLayoutEffect(() => {
    const f = focus.current;
    focus.current = null;
    if (!f || !list.current) return;
    const find = (id: string, on: string) => list.current!.querySelector<HTMLButtonElement | HTMLInputElement>(`[data-key="${id} ${on}"]`);
    if (f.on === "add") return document.getElementById("sp-add")?.focus();
    let el = find(f.id, f.on);
    if (el?.disabled) el = find(f.id, f.on === "up" ? "down" : "up");
    el?.focus();
    if (f.on === "name") (el as HTMLInputElement | null)?.select();
  });

  const ownName = (id: string) => monitors.find((m) => m.id === id)?.name ?? "Unknown monitor";
  const free = monitors.filter((m) => !items.some((i) => i.monitorId === m.id));
  const blanks = items.filter((m) => !m.displayName.trim());
  const before = new Map(page.monitors.map((m) => [m.monitorId, m.displayName]));
  /** What visitors can't read today. */
  const news = page.published ? items.filter((m) => before.get(m.monitorId) !== m.displayName.trim()) : [];

  const err = dirty ? save.error : null;
  const nameError = (id: string) => {
    if (showBlank && blanks.some((m) => m.monitorId === id)) return "Enter the name visitors see.";
    return fieldIssue(err, `monitors.${sent.indexOf(id)}.displayName`) ? "Use 1 to 100 characters in one line." : null;
  };
  const text =
    err?.code === "NOT_FOUND"
      ? "A monitor in this list, or the page itself, no longer exists. Remove the monitors marked as deleted and save again."
      : err && !items.some((m) => nameError(m.monitorId))
        ? statusPageMessage(err, NOT_SAVED)
        : null;

  const change = (next: Item[]) => {
    if (!save.isPending) save.reset();
    setAsking(false);
    setDraft(() => next);
  };
  const move = (i: number, by: -1 | 1) => {
    const next = [...items];
    const [m] = next.splice(i, 1);
    next.splice(i + by, 0, m!);
    focus.current = { id: m!.monitorId, on: by < 0 ? "up" : "down" };
    setSaid(`${ownName(m!.monitorId)} is now ${i + by + 1} of ${items.length}.`);
    change(next);
  };
  const remove = (i: number) => {
    const next = items.filter((_, j) => j !== i);
    const near = next[Math.min(i, next.length - 1)];
    focus.current = near ? { id: near.monitorId, on: "remove" } : { on: "add" };
    setSaid(`${ownName(items[i]!.monitorId)} was removed from the list.`);
    change(next);
  };
  const add = () => {
    const m = free.find((x) => x.id === picked);
    if (!m) return;
    focus.current = { id: m.id, on: "name" };
    setSaid(`${m.name} was added as ${items.length + 1} of ${items.length + 1}.`);
    setPicked("");
    change([...items, { monitorId: m.id, displayName: freeName(items) }]);
  };

  const send = () => {
    if (save.isPending) return;
    setSent(items.map((m) => m.monitorId));
    // The name is always sent: left out, the API would choose one the owner hasn't seen.
    save.mutate(items.map((m) => ({ monitorId: m.monitorId, displayName: m.displayName.trim() })), {
      onSuccess: () => setDraft((cur) => (cur === items ? null : cur)),
      onSettled: () => {
        // The buttons of the question are gone, and the save button is off.
        if (asking) savedRef.current?.focus();
        setAsking(false);
      },
    });
  };
  const onSave = () => {
    if (save.isPending || !dirty) return;
    if (blanks[0]) {
      setShowBlank(true);
      document.getElementById(`sp-name-${blanks[0].monitorId}`)?.focus();
      return;
    }
    if (news.length > 0) setAsking(true);
    else send();
  };

  return (
    <>
      <div ref={list}>
        {items.length === 0 && (
          <p className={s.empty} style={{ margin: 0, borderBottom: "1px solid var(--line)" }}>
            No monitors on this page yet.
          </p>
        )}
        {items.map((m, i) => {
          const own = monitors.find((x) => x.id === m.monitorId);
          const name = ownName(m.monitorId);
          const error = nameError(m.monitorId);
          const field = `sp-name-${m.monitorId}`;
          return (
            <div key={m.monitorId} className={st.row} data-testid="page-monitor">
              <span className={st.place}>{i + 1}</span>
              <span className={st.own}>
                {name}
                <small>{own ? "Only you see this name." : "This monitor was deleted. Remove it from the list."}</small>
              </span>
              <span className={st.public}>
                <label htmlFor={field} className={st.small}>
                  Public name <span className={ex.vh}>for {name}</span>
                </label>
                <input
                  id={field}
                  data-key={`${m.monitorId} name`}
                  className={s.input}
                  value={m.displayName}
                  maxLength={100}
                  autoComplete="off"
                  onChange={(e) => change(items.map((x, j) => (j === i ? { ...x, displayName: e.target.value } : x)))}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? `${field}-err` : undefined}
                />
                {error && (
                  <span id={`${field}-err`} className={s.err}>
                    {error}
                  </span>
                )}
              </span>
              <span className={st.moves}>
                <button
                  type="button"
                  className={cx(s.btn, s.line, s.sm)}
                  data-key={`${m.monitorId} up`}
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                >
                  Move up<span className={ex.vh}>: {name}</span>
                </button>
                <button
                  type="button"
                  className={cx(s.btn, s.line, s.sm)}
                  data-key={`${m.monitorId} down`}
                  disabled={i === items.length - 1}
                  onClick={() => move(i, 1)}
                >
                  Move down<span className={ex.vh}>: {name}</span>
                </button>
                <button type="button" className={s.linkbtn} data-key={`${m.monitorId} remove`} onClick={() => remove(i)}>
                  Remove<span className={ex.vh}>: {name}</span>
                </button>
              </span>
            </div>
          );
        })}
      </div>
      <p role="status" className={ex.vh}>
        {said}
      </p>
      <div className={s.exBody}>
        {items.length >= MAX_PAGE_MONITORS ? (
          <p className={st.small}>A page can have at most {MAX_PAGE_MONITORS} monitors. Remove one to add another.</p>
        ) : free.length > 0 ? (
          <div className={st.add}>
            <div className={s.field}>
              <label htmlFor="sp-add">Add a monitor</label>
              <select id="sp-add" className={s.input} value={picked} onChange={(e) => setPicked(e.target.value)}>
                <option value="">Choose a monitor</option>
                {free.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" className={cx(s.btn, s.line)} disabled={!picked} onClick={add}>
              Add
            </button>
          </div>
        ) : (
          <p className={st.small}>
            {monitors.length === 0 ? "You have no monitors yet." : "All your monitors are on this page."}{" "}
            <Link to="/app/monitors/new">Add a monitor</Link>
          </p>
        )}
        <p className={st.small}>Visitors see the monitors in this order. A new one starts as "Service 1", "Service 2" and so on, never with your own name.</p>
        {asking && (
          <PublicCheck
            title="These names become public when you save"
            names={news}
            monitors={monitors}
            confirm={save.isPending ? "Saving…" : "Save and make public"}
            pending={save.isPending}
            onConfirm={send}
            onCancel={() => {
              setAsking(false);
              saveRef.current?.focus();
            }}
          >
            <p className={st.small}>
              The page is published. With each added monitor, its availability of the last 90 days, its incidents of the last 30 days and the
              public updates you posted about them become public too.
            </p>
          </PublicCheck>
        )}
        <div className={s.ackbar}>
          <button ref={saveRef} type="button" className={cx(s.btn, s.line)} disabled={!dirty || save.isPending} onClick={onSave}>
            {save.isPending ? "Saving…" : "Save the list"}
          </button>
          <span ref={savedRef} tabIndex={-1} role="status" className={st.small}>
            {dirty ? "Not saved yet." : save.isSuccess || save.isError ? "Saved." : ""}
          </span>
        </div>
        {text && (
          <p role="alert" className={s.err} style={{ margin: 0 }}>
            {text}
          </p>
        )}
      </div>
    </>
  );
}

function Publishing({ page, monitors, dirty, reread }: {
  page: StatusPage; monitors: MonitorSummary[] | undefined; dirty: boolean; reread(): Promise<{ isError: boolean; data: StatusPage | undefined }>;
}) {
  const update = useUpdateStatusPage(page.id);
  const [asking, setAsking] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const state = useRef<HTMLParagraphElement>(null);
  const publishRef = useRef<HTMLButtonElement>(null);

  const wanted = update.variables?.published;
  // When the page is in the wanted state after all, the lost answer no longer matters.
  const err = wanted === page.published ? null : update.error;
  const open = asking && monitors !== undefined;
  // Closed for good: it must not come back by itself after an edit or a change elsewhere.
  if (asking && (dirty || page.published)) setAsking(false);

  const set = (published: boolean) => {
    if (update.isPending) return;
    update.mutate({ published }, {
      onSuccess: () => {
        setAsking(false);
        state.current?.focus();
      },
    });
  };
  /** Reads the page again first, so the names shown are the ones that will be public. */
  const ask = async () => {
    update.reset();
    setCheckFailed(false);
    setChecking(true);
    const fresh = await reread();
    setChecking(false);
    if (fresh.isError || !fresh.data) setCheckFailed(true);
    else setAsking(!fresh.data.published);
  };
  const unpublish = () => {
    if (window.confirm(`Unpublish "${page.title}"? ${TWO_MINUTES}. Until then, people with the address can still read it.`)) set(false);
  };

  return (
    <Panel title="Publishing" meta={<PublishedState published={page.published} />}>
      <div className={s.exBody}>
        <p ref={state} tabIndex={-1} role="status" className={st.text}>
          {page.published
            ? page.url
              ? "The page is published. Everyone with its address can read it."
              : "The page is published, but this server has no public address for status pages, so nobody can open it."
            : wanted === false && !update.isPending
              ? `Unpublished. ${TWO_MINUTES}.`
              : page.url
                ? "Only you see this page."
                : "Only you see this page. This server has no public address for status pages yet, so it can't be published. You can prepare it here."}
        </p>
        {page.published ? (
          <>
            <p className={st.small}>
              After you change or unpublish the page, a stored copy with the old content can still be shown for up to two minutes.
            </p>
            <div>
              <button type="button" className={cx(s.btn, s.line)} disabled={update.isPending} onClick={unpublish}>
                {update.isPending ? "Unpublishing…" : "Unpublish"}
              </button>
            </div>
          </>
        ) : (
          page.url && (
            <div className={s.ackbar}>
              <button
                ref={publishRef}
                type="button"
                className={cx(s.btn, s.primary)}
                disabled={dirty || checking || update.isPending || monitors === undefined}
                aria-expanded={open}
                onClick={() => void ask()}
              >
                {checking ? "Reading the page…" : "Publish"}
              </button>
              {dirty ? (
                <span className={st.small}>Save your changes first. Only what is saved can be published.</span>
              ) : (
                monitors === undefined && <span className={st.small}>Your monitors have to load first, so you can compare the names.</span>
              )}
            </div>
          )
        )}
        {open && (
          <PublicCheck
            title="This becomes public"
            names={page.monitors}
            monitors={monitors}
            confirm={update.isPending ? "Publishing…" : "Publish the page"}
            pending={update.isPending}
            onConfirm={() => set(true)}
            onCancel={() => {
              setAsking(false);
              publishRef.current?.focus();
            }}
          >
            <p className={st.small}>
              Everyone with the address {page.url} can read the title "{page.title}" and{" "}
              {page.monitors.length > 0 ? "the names on the right." : "that the page has no monitors yet."}
            </p>
            {page.monitors.length > 0 && (
              <p className={st.small}>
                For each name they also see whether it works, its availability of the last 90 days, its incidents of the last 30 days and the
                public updates you posted about them. They don't see your own names, the checked addresses or error messages.
              </p>
            )}
          </PublicCheck>
        )}
        {(err || checkFailed) && (
          <p role="alert" className={s.err} style={{ margin: 0 }}>
            {checkFailed
              ? "The page could not be read from the server, so nothing was published. Try again in a moment."
              : statusPageMessage(
                  err,
                  wanted
                    ? "it isn't known whether the page was published. It may be public. Try again to be sure."
                    : "it isn't known whether the page was unpublished. It may still be public. Try again to be sure.",
                )}
          </p>
        )}
      </div>
    </Panel>
  );
}

function DeletePage({ page, leave }: { page: StatusPage; leave(): void }) {
  const del = useDeleteStatusPage(page.id);
  const onDelete = () => {
    const ask = `Delete "${page.title}"? ${page.published ? `${TWO_MINUTES}. ` : ""}Its address, ${page.slug}, stays reserved for you for 30 days. After that another account can take it, and old links would open their page.`;
    if (window.confirm(ask)) del.mutate(undefined, { onSuccess: leave });
  };
  // Deleted already, for example in another tab or by a request whose answer got lost.
  const gone = del.error?.code === "NOT_FOUND";
  return (
    <div className={s.ackbar}>
      <button type="button" className={cx(s.btn, s.line)} disabled={del.isPending} onClick={onDelete}>
        {del.isPending ? "Deleting…" : "Delete this page"}
      </button>
      <span className={st.small}>Your monitors and their history stay.</span>
      {del.error && (
        <p role="alert" className={s.err} style={{ margin: 0 }}>
          {gone ? "This page was already deleted." : statusPageMessage(del.error, "it isn't known whether the page was deleted. Try again to be sure.")}
        </p>
      )}
    </div>
  );
}

function Editor({ page, stale, reread }: {
  page: StatusPage; stale: boolean; reread(): Promise<{ isError: boolean; data: StatusPage | undefined }>;
}) {
  const monitors = useMonitors();
  const navigate = useNavigate();
  const [meta, setMeta] = useState<Meta>({});
  const [list, setList] = useState<Item[] | null>(null);

  const metaDirty = (meta.title ?? page.title) !== page.title || (meta.slug ?? page.slug) !== page.slug;
  const items = list ?? page.monitors;
  const listDirty = !sameList(items, page.monitors);
  const dirty = metaDirty || listDirty;
  const leaving = useUnsavedChanges(dirty, "Leave this page? Your changes aren't saved and will be lost.");

  return (
    <section className={s.screen}>
      <div style={{ display: "grid", gap: 12 }}>
        <span className={s.kicker}>
          <Link to="/app/status-pages">Status pages</Link> / {page.title}
        </span>
        <div className={s.screenTitle}>
          <h1 style={{ overflowWrap: "anywhere", minWidth: 0 }}>{page.title}</h1>
          {page.published && page.url && (
            <a href={page.url} target="_blank" rel="noopener noreferrer">
              View page
            </a>
          )}
        </div>
        {stale && (
          <p role="alert" className={s.err} style={{ margin: 0 }}>
            This page no longer exists. It was deleted, maybe in another tab.
          </p>
        )}
      </div>
      <TitleAndAddress page={page} draft={meta} setDraft={setMeta} dirty={metaDirty} />
      <Panel title="Monitors on this page" meta={`${items.length} of ${MAX_PAGE_MONITORS}`}>
        {monitors.data ? (
          <MonitorList page={page} monitors={monitors.data} items={items} setDraft={setList} dirty={listDirty} />
        ) : (
          <div className={s.inEx}>
            {monitors.isError ? <LoadError what="Your monitors" onRetry={() => void monitors.refetch()} /> : <Loading rows={2} />}
          </div>
        )}
      </Panel>
      <Publishing page={page} monitors={monitors.data} dirty={dirty} reread={reread} />
      <DeletePage
        page={page}
        leave={() => {
          leaving();
          void navigate("/app/status-pages");
        }}
      />
    </section>
  );
}

function LoadedPage({ id }: { id: string }) {
  const page = useStatusPage(id);
  usePageTitle(page.data?.title ?? "Status page");
  const missing = page.error instanceof ApiError && page.error.status === 404;
  // Data first: a failed background refresh must not take away half-made changes.
  if (page.data) return <Editor page={page.data} stale={missing} reread={() => page.refetch()} />;
  if (page.isPending) return <Loading rows={4} />;
  if (missing) {
    return (
      <p role="alert">
        This status page does not exist. <Link to="/app/status-pages">Back to status pages</Link>
      </p>
    );
  }
  return <LoadError what="The status page" onRetry={() => void page.refetch()} />;
}

/** /app/status-pages/:id: title, address, monitors with their public names, and publishing. */
export function StatusPageEditor() {
  const { id = "" } = useParams();
  const me = useMe();
  if (me.data?.isGuest ?? true) {
    return (
      <section className={s.screen}>
        <div className={s.screenTitle}>
          <h1>Status pages</h1>
        </div>
        <StatusPagesForGuests />
      </section>
    );
  }
  return <LoadedPage key={id} id={id} />;
}

export default StatusPageEditor;
