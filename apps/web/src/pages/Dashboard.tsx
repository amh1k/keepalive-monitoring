import { useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Link } from "react-router";
import { keys, useHistory, useMonitors, useRegions } from "../api/queries";
import type { HistoryRound, MonitorSummary, VerdictName } from "../api/types";
import { useUptimeList, type Availability } from "../api/uptime";
import { usePageTitle } from "../app/usePageTitle";
import { useMe } from "../auth/session";
import { UnseenChanges } from "../components/AppChanges";
import app from "../components/app.module.css";
import { CRON_REGION } from "../components/cron";
import { addLiveAnswers, type LiveByMonitor, type LiveRounds } from "../components/historyRounds";
import { isPortType } from "../components/hostPort";
import { HistoryWeave, ROUNDS } from "../components/HistoryWeave";
import { Loading, LoadError } from "../components/LoadState";
import { RegionChips, useChanges } from "../components/RegionChips";
import { joinCities, useCityName } from "../components/regions";
import { utcTime } from "../components/StatusCell";
import { UptimeCell } from "../components/Uptime";
import { VerdictAnnouncer } from "../components/VerdictAnnouncer";
import { usePreviousVerdict, VERDICT, VerdictBadge } from "../components/VerdictBadge";
import type { LiveUpdate } from "../gen/keepalive/v1/events_pb";
import { BreakIt } from "../demo/BreakIt";
import { DemoFeed } from "../demo/DemoFeed";
import { demoKey, useDemo } from "../demo/useDemo";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import { applyLiveToList } from "../live/merge";
import { useLive } from "../live/useLive";
import styles from "./Dashboard.module.css";

export const GUEST_LIMIT = 3;
export const MEMBER_LIMIT = 20;
/** Why a guest has no demo: all sessions in use, this address's daily demos used, or the 24 hours are over. */
const DEMO_NOTICES = new Set(["DEMO_BUSY", "DEMO_DAILY_LIMIT", "DEMO_ENDED"]);
/** A row that changes place slides there in this time. */
const SLIDE_MS = 500;
/** How long a row says what it was before; then it says for how long it has been so. */
const WAS_MS = 60 * 60_000;

const isCron = (m: MonitorSummary) => m.type === "HEARTBEAT";
const CRON_LANES = [CRON_REGION];

const hostOf = ({ type, target }: MonitorSummary) => {
  if (target === null) return "";
  if (isPortType(type)) return target; // host:port, not a URL
  try {
    return new URL(target).host;
  } catch {
    return target;
  }
};

/* ---------- the situation, in words ---------- */

const sinceMs = (m: MonitorSummary) => Date.parse(m.state?.verdictSince ?? "") || 0;

/** The verdict that counts now: none while paused, or before the first round has closed (then it has no time yet). */
function verdictNow(m: MonitorSummary): VerdictName | null {
  if (m.pausedAt || !m.state) return null;
  return m.state.verdict === "UNKNOWN" && sinceMs(m) === 0 ? null : m.state.verdict;
}

/** "for 45 min", "for 3 h 5 min", "for 12 days". */
export function forDuration(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "for less than a minute";
  if (min < 60) return `for ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `for ${h} h ${min % 60} min` : `for ${h} h`;
  return `for ${Math.floor(h / 24)} days`;
}

const failingCities = (m: MonitorSummary, city: (code: string) => string) =>
  Object.entries(m.state?.regionStatus ?? {})
    .filter(([, a]) => !a.ok)
    .map(([code]) => code)
    .sort()
    .map(city);

/** "Shop", "Shop and Blog", "Shop, Blog, Docs and 4 more". */
const names = (list: MonitorSummary[]) =>
  joinCities(list.length > 4 ? [...list.slice(0, 3).map((m) => m.name), `${list.length - 3} more`] : list.map((m) => m.name));

/** One sentence about the monitors that are checked and one about the cron jobs, leaving out the empty one. */
function perKind(list: MonitorSummary[], checked: (l: MonitorSummary[]) => string, crons: (l: MonitorSummary[]) => string): string {
  const [a, b] = [list.filter((m) => !isCron(m)), list.filter(isCron)];
  return [a.length > 0 && checked(a), b.length > 0 && crons(b)].filter(Boolean).join(" ");
}

/** `some` of `all` monitors are in a state: by name when it is one, as a count when it is more. */
function count(some: MonitorSummary[], all: number, state: string): string {
  if (some.length === 1) return `${some[0]!.name} is ${state}.`;
  if (some.length < all) return `${some.length} of ${all} are ${state}.`;
  return all === 2 ? `Both are ${state}.` : `All ${all} are ${state}.`;
}

function passed(up: MonitorSummary[]): string {
  const crons = up.filter(isCron).length;
  if (crons === 0) return "All of the latest checks passed.";
  if (crons < up.length) return "All of the latest checks and runs passed.";
  return crons === 1 ? "Its last run succeeded." : "All of the latest runs succeeded.";
}

function pausedLine(paused: MonitorSummary[]): string {
  const [one, crons] = [paused.length === 1, paused.filter(isCron).length];
  const what = crons === 0 ? "No checks are sent" : crons < paused.length ? "No checks are sent and no pings are judged" : `${one ? "Its" : "Their"} pings are not judged`;
  return `${what} while ${one ? "it is" : "they are"} paused.`;
}

/** The page's heading and the line under it. Paused monitors and those without a verdict are never "up". */
export function situation(monitors: MonitorSummary[], city: (code: string) => string): { title: string; line: string; down: boolean } {
  const active = monitors.filter((m) => !m.pausedAt);
  const paused = monitors.filter((m) => m.pausedAt);
  const all = active.length;
  if (all === 0) {
    return {
      title: count(paused, paused.length, "paused"),
      line: pausedLine(paused),
      down: false,
    };
  }
  const by = (v: VerdictName | null) => active.filter((m) => verdictNow(m) === v);
  const down = by("DOWN");
  const degraded = by("DEGRADED");
  const up = by("UP");
  const unknown = by("UNKNOWN");
  const waiting = by(null);

  const degradedNote = degraded.length > 0 && `${names(degraded)} ${degraded.length === 1 ? "is" : "are"} degraded.`;
  const unknownNote = perKind(
    unknown,
    (l) => `${names(l)} ${l.length === 1 ? "has" : "have"} no verdict, because too few cities answered.`,
    (l) => `${names(l)} ${l.length === 1 ? "has" : "have"} no verdict yet.`,
  );
  const waitingNote = perKind(
    waiting,
    (l) => `${names(l)} ${l.length === 1 ? "is waiting for its" : "are waiting for their"} first answers.`,
    (l) => `${names(l)} ${l.length === 1 ? "is waiting for its" : "are waiting for their"} first ping.`,
  );
  const pausedNote = paused.length > 0 && `${names(paused)} ${paused.length === 1 ? "is" : "are"} paused.`;
  const say = (title: string, ...line: (string | false)[]) => ({ title, line: line.filter(Boolean).join(" "), down: down.length > 0 });

  if (down.length > 0) {
    const cities = down.length === 1 ? failingCities(down[0]!, city) : [];
    const what =
      down.length > 1
        ? perKind(
            down,
            (l) => `${names(l)} ${l.length === 1 ? "fails its" : "fail their"} checks.`,
            (l) => `The last ${l.length === 1 ? "run" : "runs"} of ${names(l)} ${l.length === 1 ? "was" : "were"} missed or failed.`,
          )
        : isCron(down[0]!)
          ? "Its last run was missed or failed."
          : cities.length > 0
            ? `Its checks fail from ${joinCities(cities)}.`
            : "Its last round failed.";
    return say(count(down, all, "down"), what, degradedNote, unknownNote, waitingNote, pausedNote);
  }
  if (degraded.length > 0) {
    const cities = degraded.length === 1 ? failingCities(degraded[0]!, city) : [];
    const what =
      degraded.length > 1
        ? `${names(degraded)} fail from some cities, but from too few to call them down.`
        : cities.length > 0
          ? `Its checks fail from ${joinCities(cities)}. That is too few cities to call it down.`
          : "Its last round failed from too few cities to call it down.";
    return say(count(degraded, all, "degraded"), what, unknownNote, waitingNote, pausedNote);
  }
  if (up.length > 0) {
    // Each answer shows as it lands, so a city can have failed before the round closes with its verdict.
    const early = up.find((m) => failingCities(m, city).length > 0);
    const what = early
      ? `${early.name} just failed from ${joinCities(failingCities(early, city))}. The verdict is set when the round ends.`
      : up.length === all && passed(up);
    return say(count(up, all, "up"), what, unknownNote, waitingNote, pausedNote);
  }
  if (unknown.length > 0) {
    const title = all === 1 ? `${unknown[0]!.name} has no verdict.` : "No verdicts right now.";
    return say(title, waiting.length > 0 || unknown.some(isCron) ? unknownNote : "Too few cities answered in the last round to decide.", waitingNote, pausedNote);
  }
  const crons = waiting.filter(isCron).length;
  const first = crons === 0 ? "first answers" : crons < all ? "first results" : all === 1 ? "first ping" : "first pings";
  return say(
    all === 1 ? `${waiting[0]!.name} is waiting for its ${first}.` : `Waiting for the ${first}.`,
    crons < all && "Results appear here as each city answers.",
    crons > 0 && "A cron job has a verdict once it has called its ping URL.",
    pausedNote,
  );
}

/** Down first, then degraded; otherwise the API's order. */
function inOrder(list: MonitorSummary[]): MonitorSummary[] {
  const rank = (m: MonitorSummary) => ({ DOWN: 0, DEGRADED: 1 })[verdictNow(m) as string] ?? 2;
  return [...list].sort((a, b) => rank(a) - rank(b));
}

/* ---------- the rows ---------- */

/** The time, read again every 15 s. */
function useNow(): number {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, []);
  return Date.now();
}

/** Under the verdict: what it was until the change this page saw, or for how long it has been so. */
function Since({ verdict, since, cron }: { verdict: VerdictName | null; since: number; cron: boolean }) {
  const was = usePreviousVerdict(verdict);
  const now = useNow();
  if (!verdict) return cron ? "waiting for the first ping" : "waiting for the first round";
  if (verdict === "UNKNOWN") return cron ? "no run was judged yet" : "too few cities answered";
  if (was && was !== "UNKNOWN" && now - since < WAS_MS) return `was ${VERDICT[was]} until ${utcTime(new Date(since).toISOString())} UTC`;
  return forDuration(now - since);
}

/** The 30 days of a monitor; "failed" when they could not be loaded. */
type Uptime = Availability | "failed";
/** One made since the numbers were loaded. */
const NO_UPTIME: Availability = { availability: null, passed: 0, failed: 0, unknown: 0, covers: null };

type RowProps = {
  m: MonitorSummary;
  allRegions: string[];
  past: HistoryRound[] | undefined;
  live: LiveRounds | undefined;
  uptime: Uptime | undefined;
  fill: RefObject<boolean>;
};

/** One monitor. Memoized: a live update changes one monitor's data, so only its row renders again. */
const Row = memo(function Row({ m, allRegions, past, live, uptime, fill }: RowProps) {
  const verdict = verdictNow(m);
  const cron = isCron(m);
  const status = m.state?.regionStatus;
  // Before its first round has closed, a monitor does not say which cities check it.
  const closedOnce = m.state !== null && (m.state.verdict !== "UNKNOWN" || sinceMs(m) > 0);
  const cities = cron ? [] : [...new Set([...(closedOnce ? [] : allRegions), ...Object.keys(status ?? {})])].sort();
  const lanes = cron ? CRON_LANES : [...new Set([...allRegions, ...cities])].sort();
  const to = `/app/monitors/${m.id}`;
  return (
    <li className={styles.row} data-id={m.id} data-testid={`monitor-row-${m.id}`}>
      <div className={styles.title}>
        <Link to={to} className={styles.name}>
          {m.name}
        </Link>
        <span className={styles.host}>{cron ? "Cron job" : hostOf(m)}</span>
      </div>
      <div className={styles.votes}>
        <HistoryWeave to={to} past={past} live={live} lanes={lanes} current={cities} fill={fill} dim={m.pausedAt !== null} />
        {/* A paused monitor's last answers can be days old, so they are not shown as if they were current. */}
        {!m.pausedAt && <RegionChips codes={cities} lanes={lanes} status={status} />}
      </div>
      <div className={styles.uptime}>
        <UptimeCell a={uptime} cron={cron} />
      </div>
      <div className={styles.verdict}>
        {m.pausedAt ? <span className={styles.paused}>Paused</span> : <VerdictBadge verdict={verdict} />}
        <span className={styles.since}>{m.pausedAt ? (cron ? "pings are not judged" : "no checks are sent") : <Since verdict={verdict} since={sinceMs(m)} cron={cron} />}</span>
      </div>
    </li>
  );
});

const NO_ROUNDS: HistoryRound[] = [];
type WallProps = {
  rows: MonitorSummary[];
  allRegions: string[];
  history: Record<string, HistoryRound[]> | undefined;
  live: LiveByMonitor;
  uptime: Record<string, Availability> | "failed" | undefined;
  fill: RefObject<boolean>;
};

/** The rows in order. When that order changes, every row that moved slides from its old place to the new one. */
function Wall({ rows, allRegions, history, live, uptime, fill }: WallProps) {
  const { paused } = useMotion();
  const ref = useRef<HTMLUListElement>(null);
  const before = useRef<{ top: Map<string, number>; rows: MonitorSummary[] }>({ top: new Map(), rows: [] });

  useLayoutEffect(() => {
    const els = [...ref.current!.children] as HTMLElement[];
    const top = new Map(els.map((el) => [el.dataset.id!, el.offsetTop]));
    const old = before.current;
    before.current = { top, rows };
    const kept = (list: MonitorSummary[], other: Map<string, number>) => list.map((m) => m.id).filter((id) => other.has(id)).join();
    if (kept(rows, old.top) === kept(old.rows, top)) return;
    for (const el of els) {
      const id = el.dataset.id!;
      const from = old.top.get(id);
      // Moving a row in the page restarts its CSS animations: a change from minutes ago must not play again.
      if (rows.find((m) => m.id === id) === old.rows.find((m) => m.id === id)) {
        el.getAnimations?.({ subtree: true }).forEach((a) => a.finish());
      }
      if (paused || from === undefined || from === top.get(id) || typeof el.animate !== "function") continue;
      const dy = from - top.get(id)!;
      const zIndex = dy > 0 ? 2 : 1;
      el.animate([{ transform: `translateY(${dy}px)`, zIndex }, { transform: "none", zIndex }], {
        duration: SLIDE_MS,
        easing: "cubic-bezier(0.65, 0, 0.35, 1)",
      });
    }
  });

  return (
    <ul className={styles.wall} ref={ref}>
      {rows.map((m) => (
        <Row
          key={m.id}
          m={m}
          allRegions={allRegions}
          past={history && (history[m.id] ?? NO_ROUNDS)}
          live={live[m.id]}
          uptime={typeof uptime === "object" ? (uptime[m.id] ?? NO_UPTIME) : uptime}
          fill={fill}
        />
      ))}
    </ul>
  );
}

/* ---------- the page ---------- */

/** The page's heading. It comes up again only when the situation changes. */
function Situation({ title, line, down }: { title: string; line: string; down: boolean }) {
  const changes = useChanges(title);
  return (
    <div className={styles.situation}>
      <h1 className={cx(down && styles.down)}>
        <span key={changes} className={cx(changes > 0 && styles.said)}>
          {title}
        </span>
      </h1>
      {line && <p>{line}</p>}
    </div>
  );
}

const NO_MONITORS: MonitorSummary[] = [];

export function Dashboard() {
  const qc = useQueryClient();
  const me = useMe();
  const monitors = useMonitors();
  const history = useHistory(ROUNDS);
  const uptime = useUptimeList((monitors.data?.length ?? 0) > 0);
  // Answers from the live stream: they can come before the history does, and the history can lag behind them.
  const [live, setLive] = useState<LiveByMonitor>({});
  const regions = useRegions();
  const city = useCityName();
  const list = monitors.data ?? NO_MONITORS;
  const allRegions = useMemo(() => (regions.data ?? []).map((r) => r.code), [regions.data]);
  const isGuest = me.data?.isGuest ?? false;
  // Guests get the break-it demo (D66); members never ask for it.
  const demo = useDemo(isGuest);
  const chaos = demo.data?.monitors.chaos ?? null;

  useLive(
    chaos ? [...list.map((m) => m.id), chaos] : list.map((m) => m.id),
    {
      onUpdate: useCallback(
        (u: LiveUpdate) => {
          // A round for the demo target: the demo state (rounds, incident, feed) is the source of truth.
          if (u.monitorId === chaos) void qc.invalidateQueries({ queryKey: demoKey });
          setLive((old) => addLiveAnswers(old, u));
          qc.setQueryData<MonitorSummary[]>(keys.monitors, (old) => (old ? applyLiveToList(old, u) : old));
        },
        [qc, chaos],
      ),
      onReady: useCallback(() => {
        void qc.invalidateQueries({ queryKey: keys.monitors, exact: true });
        void qc.invalidateQueries({ queryKey: demoKey });
        // Rounds that closed while the stream was down. A call already on its way is left to finish.
        void qc.invalidateQueries({ queryKey: keys.history }, { cancelRefetch: false });
      }, [qc]),
    },
  );

  const limit = isGuest ? GUEST_LIMIT : MEMBER_LIMIT;
  // The API does not count demo monitors toward the limit, so neither does the button.
  const demoIds = new Set(demo.data ? Object.values(demo.data.monitors) : []);
  const atLimit = list.filter((m) => !demoIds.has(m.id)).length >= limit;

  const rows = useMemo(() => inOrder(list), [list]);
  const watched = useMemo(() => list.map((m) => ({ id: m.id, name: m.name, verdict: verdictNow(m) })), [list]);
  // The squares fill in once: with the first history of this visit, unless it was still here from the last one.
  const fill = useRef(history.data === undefined);
  const filled = history.data !== undefined && list.length > 0;
  useEffect(() => {
    if (filled) fill.current = false;
  }, [filled]);
  const empty = monitors.isSuccess && list.length === 0;
  // Until the list has loaded, or when loading it again failed, the page can't say how things are.
  const now = empty
    ? { title: "Add your first monitor", line: "Enter a URL and Keepalive checks it from several cities every minute. You can change the interval.", down: false }
    : monitors.isSuccess
      ? situation(list, city)
      : { title: "Your monitors", line: monitors.isError && list.length > 0 ? "Showing the last results that loaded." : "", down: false };
  usePageTitle(now.title.replace(/\.$/, ""));

  return (
    <section className={styles.page}>
      <VerdictAnnouncer monitors={watched} />
      <div className={cx(styles.head, empty && styles.ask)}>
        {/* A new key when loading ends: the first situation is not a change. */}
        <Situation key={String(monitors.isSuccess)} {...now} />
        {atLimit ? (
          <span className={styles.addWrap}>
            <button type="button" className={cx(app.btn, app.primary)} disabled aria-describedby="limit-note">
              Add monitor
            </button>
            <span id="limit-note" className={styles.note}>
              {isGuest
                ? `Guest accounts can have ${GUEST_LIMIT} monitors. Save your monitors to an account to add up to ${MEMBER_LIMIT}.`
                : `An account can have at most ${MEMBER_LIMIT} monitors.`}
            </span>
          </span>
        ) : (
          <Link to="/app/monitors/new" className={cx(app.btn, app.primary)}>
            Add monitor
          </Link>
        )}
      </div>

      <UnseenChanges member={me.data != null && !isGuest} />
      {demo.data && (
        <>
          <BreakIt demo={demo.data} />
          <DemoFeed demo={demo.data} offerAccount={!me.data?.pendingEmail} />
        </>
      )}
      {demo.error && DEMO_NOTICES.has(demo.error.code) && (
        <p className={styles.demoNote} role="status" aria-label="Demo">
          {demo.error.message}
        </p>
      )}

      {monitors.isPending && <Loading rows={3} label="Loading your monitors…" />}
      {monitors.isError && <LoadError what="Your monitors" onRetry={() => void monitors.refetch()} />}
      {rows.length > 0 && (
        <section className={ex.ex} aria-label="Monitors">
          <div className={styles.wallHead} aria-hidden="true">
            <span>Monitor</span>
            <span>Recent rounds, the newest on the right</span>
            <span>Availability, 30 days</span>
            <span>Verdict</span>
          </div>
          <Wall rows={rows} allRegions={allRegions} history={history.data} live={live} uptime={uptime.data ?? (uptime.isError ? "failed" : undefined)} fill={fill} />
          {history.isError && !history.data && (
            <p className={styles.noHistory}>
              Past rounds could not be loaded. New rounds will still appear here.{" "}
              <button type="button" className={app.linkbtn} onClick={() => void history.refetch()}>
                Try again
              </button>
            </p>
          )}
        </section>
      )}
    </section>
  );
}

export default Dashboard;
