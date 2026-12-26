import { useEffect, useRef, useState, type RefObject } from "react";
import { Link, useLocation } from "react-router";
import { useAppChanges, useChangesSeen, useUndoChange, useUnseenChanges } from "../api/queries";
import type { AppChange, AppChangeKind } from "../api/types";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import st from "./AppChanges.module.css";
import { changeLines } from "./changeWords";
import t from "./DeployTokens.module.css";
import { LoadError, Loading } from "./LoadState";
import { useCityName } from "./regions";
import { utcWhen } from "./when";

const ID = "app-changes";
const DID: Record<AppChangeKind, string> = {
  CREATED: "Created", UPDATED: "Changed", PAUSED: "Paused", RESUMED: "Resumed", ACKNOWLEDGED: "Acknowledged an incident of",
};

/** What Undo does, where "Undo" alone could be read as more. */
const UNDO_NOTE: Partial<Record<AppChangeKind, string>> = { CREATED: "Undo pauses it.", PAUSED: "Undo resumes it.", RESUMED: "Undo pauses it." };

function ChangeRow({ c }: { c: AppChange }) {
  const city = useCityName();
  const undo = useUndoChange(c.id);
  const state = useRef<HTMLSpanElement>(null);
  // Pausing says it all. A new monitor's empty settings say nothing.
  const lines = c.kind === "PAUSED" || c.kind === "RESUMED" ? [] : changeLines(c.changes, city);
  const shown = c.kind === "CREATED" ? lines.filter((l) => l.field !== "name" && c.changes[l.field]!.to != null) : lines;
  const said = {
    possible: UNDO_NOTE[c.kind] ?? "",
    done: c.undoneAt ? `Undone ${utcWhen(c.undoneAt)} UTC` : "Undone",
    never: "Can't be undone",
    changed: "Can't be undone: it was changed again since",
  }[c.undo];
  return (
    <li className={st.change} data-testid={`change-${c.id}`}>
      <div className={st.when}>
        <time dateTime={c.at}>{utcWhen(c.at)} UTC</time>
        <span>{c.app.host ?? "unverified app"}</span>
        <span>
          calls itself &quot;<bdi>{c.app.name}</bdi>&quot;
        </span>
      </div>
      <div className={st.what}>
        <p>
          {DID[c.kind]}{" "}
          {c.monitor.deleted ? (
            <>
              <b>{c.monitor.name}</b> (deleted)
            </>
          ) : (
            <Link to={`/app/monitors/${c.monitor.id}`}>{c.monitor.name}</Link>
          )}
          {c.incidentId && (
            <>
              {" "}
              (<Link to={`/app/incidents/${c.incidentId}`}>open the incident</Link>)
            </>
          )}
        </p>
        {c.risky && (
          <p className={st.risky}>
            <i aria-hidden="true" />
            Can hide an outage
          </p>
        )}
        {shown.length > 0 && (
          <dl>
            {shown.map((l) => (
              <div key={l.field}>
                <dt>{l.label}</dt>
                <dd>
                  {c.kind !== "CREATED" && (
                    <>
                      <span className={st.from}>{l.from}</span>
                      <span aria-hidden="true"> → </span>
                      <span className={ex.vh}> changed to </span>
                    </>
                  )}
                  <span>{l.to}</span>
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      <div className={st.undo}>
        {c.undo === "possible" && (
          <button
            type="button"
            className={cx(s.btn, s.line, s.sm)}
            disabled={undo.isPending}
            aria-label={`Undo: ${DID[c.kind]} ${c.monitor.name}, ${utcWhen(c.at)} UTC`}
            // The button is gone after it: the focus goes to what took its place.
            onClick={() => undo.mutate(undefined, { onSuccess: () => state.current?.focus() })}
          >
            {undo.isPending ? "Undoing…" : "Undo"}
          </button>
        )}
        <span ref={state} tabIndex={-1} className={st.state}>
          {said}
        </span>
      </div>
      {undo.error && (
        <p role="alert" className={cx(s.err, st.wide)}>
          {undo.error.status === 0 ? "No answer came, so it may have been undone. The list shows it once it loads again." : undo.error.message}
        </p>
      )}
    </li>
  );
}

/** Whether an element is on the screen now. Always, for a browser that can't tell. */
function useOnScreen(ref: RefObject<HTMLElement | null>, there: boolean): boolean {
  const [on, setOn] = useState(typeof IntersectionObserver !== "function");
  useEffect(() => {
    const el = ref.current;
    if (!there || !el || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((entries) => setOn(entries.some((e) => e.isIntersecting)));
    io.observe(el);
    return () => io.disconnect();
  }, [ref, there]);
  return on;
}

/** Everything connected apps changed, newest first. */
export function AppChanges() {
  const list = useAppChanges();
  const seen = useChangesSeen();
  const { hash } = useLocation();
  const box = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pages = list.data?.pages;
  const changes = pages?.flatMap((p) => p.changes) ?? [];
  const some = changes.length > 0;
  const shown = features.mcpWrite || some;

  // Settings is long: only a list that was on the screen counts as seen.
  const onScreen = useOnScreen(box, some);
  const unseen = pages?.[0]?.unseenRisky ?? 0;
  const newest = changes[0]?.id;
  // The unseen ones are the newest. While some of them are on a page that wasn't loaded, the notice stays.
  const loadedRisky = changes.filter((c) => c.risky && !c.undoneAt).length;
  const { mutate: markSeen } = seen;
  useEffect(() => {
    if (onScreen && newest && unseen > 0 && loadedRisky >= unseen) markSeen(newest);
  }, [onScreen, newest, unseen, loadedRisky, markSeen]);

  // The dashboard's link. The browser looked for the place before the list was there.
  const loaded = pages !== undefined;
  useEffect(() => {
    if (!loaded || hash !== `#${ID}`) return;
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView?.();
  }, [loaded, hash]);

  if (!shown) return null;
  return (
    <section className={ex.ex} aria-labelledby={ID}>
      <div className={s.exHead}>
        <h2 id={ID} ref={heading} tabIndex={-1} className={t.heading}>
          Changes by apps
        </h2>
        <span className={s.m}>kept for 90 days</span>
      </div>
      {pages ? (
        some ? (
          <ul ref={box} className={st.changes} aria-label="Changes by apps">
            {changes.map((c) => (
              <ChangeRow key={c.id} c={c} />
            ))}
          </ul>
        ) : (
          <p className={cx(s.empty, st.none)}>No app has changed anything.</p>
        )
      ) : (
        <div className={s.inEx}>
          {list.isError ? <LoadError what="The changes by apps" onRetry={() => void list.refetch()} /> : <Loading rows={2} />}
        </div>
      )}
      {list.hasNextPage && (
        <div className={st.more}>
          <button type="button" className={cx(s.btn, s.line, s.sm)} disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
            {list.isFetchingNextPage ? "Loading…" : "Show older"}
          </button>
          {list.isFetchNextPageError && (
            <span role="alert" className={s.err}>
              Older changes could not be loaded. Try again.
            </span>
          )}
        </div>
      )}
    </section>
  );
}

/** On the dashboard, until the list was looked at. */
export function UnseenChanges({ member }: { member: boolean }) {
  const n = useUnseenChanges(features.mcp && member);
  if (n === 0) return null;
  return (
    <p className={st.notice} role="status" aria-label="Changes by apps">
      <span>{n === 1 ? "An app changed a setting that can hide an outage." : `Apps changed ${n} settings that can hide an outage.`}</span>{" "}
      <Link to={`/app/settings#${ID}`}>See the changes</Link>
    </p>
  );
}
