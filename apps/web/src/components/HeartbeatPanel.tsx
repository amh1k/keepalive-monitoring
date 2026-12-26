import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router";
import { dropPingUrl, heldPingUrl } from "../api/pingUrl";
import { keys, useChecks, useReplacePingUrl, useRounds } from "../api/queries";
import type { Heartbeat, MonitorDetail, RoundRow } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import app from "./app.module.css";
import parts from "./components.module.css";
import { CRON_REGION, pingCommand, roughly, runOf, scheduleText, zonedWhen } from "./cron";
import s from "./HeartbeatPanel.module.css";
import { Loading, LoadError } from "./LoadState";
import { formatDuration } from "./StatusCell";
import { useMinute } from "./useMinute";
import { utcWhen } from "./when";

/** A daily job has one run a day, so the history is counted in runs, not hours. */
const RUNS = 30;
/** The most the API gives. A run's duration is known this far back. */
export const CRON_CHECK_MINUTES = 180;
/** A deadline is judged within seconds. An expected time this long past it is out of date. */
const STALE_MS = 60_000;
/** The scheduler reads a changed or resumed job within seconds, then writes when its next ping is expected. */
const SETTLE_MS = 4000;
/** How often the page asks for the scheduler's answer to an expression: often at first, then every fifth time. */
const ASK_MS = 2000;
const LATE_MS = 30_000;

const LOOK = { ok: ex.ok, fail: ex.fail, none: ex.none };

/**
 * The full ping URL, while it can be shown: right after the job was created or its URL replaced. It lives in this
 * component's state only, so it is gone when the page is left or reloaded.
 */
function usePingUrl(monitorId: string) {
  const [url, setUrl] = useState(() => heldPingUrl(monitorId));
  useEffect(dropPingUrl, []);
  return [url, setUrl] as const;
}

/** Reads the job and its runs again after a live result: the message has neither the closed round nor the next deadline. */
function useFreshRuns(m: MonitorDetail) {
  const qc = useQueryClient();
  const newest = m.latest.reduce((t, l) => Math.max(t, Date.parse(l.scheduledAt)), 0);
  const seen = useRef(newest);
  useEffect(() => {
    const arrived = newest !== seen.current;
    seen.current = newest;
    if (!arrived && Date.now() - Date.parse(m.updatedAt) > 30_000) return;
    // Twice after a result, in case the first read came before everything was stored.
    const timers = (arrived ? [200, SETTLE_MS] : [SETTLE_MS]).map((after) =>
      setTimeout(() => {
        void qc.invalidateQueries({ queryKey: keys.monitor(m.id), exact: true });
        void qc.invalidateQueries({ queryKey: keys.rounds(m.id) });
      }, after),
    );
    return () => timers.forEach(clearTimeout);
  }, [qc, m.id, m.updatedAt, newest]);
}

/**
 * Waits for the scheduler to read a cron expression: it answers with the next run or an error. "late" after 30 s.
 * A paused monitor gets no answer until it is resumed.
 */
function useScheduleCheck(m: MonitorDetail, h: Heartbeat): "waiting" | "late" | null {
  const qc = useQueryClient();
  const unanswered = h.cronExpr !== null && h.nextDueAt === null && h.scheduleError === null;
  const waiting = unanswered && m.pausedAt === null;
  const [late, setLate] = useState(false);
  // A live ping takes the next run away until the page is read again. The schedule itself was read before.
  const schedule = `${h.cronExpr} ${h.timezone} ${h.graceS} ${m.updatedAt}`;
  const answered = useRef("");
  useEffect(() => {
    if (!unanswered) answered.current = schedule;
  }, [unanswered, schedule]);

  useEffect(() => {
    if (!waiting) return;
    const began = Date.now();
    let turn = 0;
    const timer = setInterval(() => {
      const isLate = Date.now() - began >= LATE_MS;
      setLate(isLate);
      if ((isLate && ++turn % 5 !== 0) || document.visibilityState === "hidden") return;
      // A read that is still on its way is left to finish.
      void qc.invalidateQueries({ queryKey: keys.monitor(m.id), exact: true }, { cancelRefetch: false });
    }, ASK_MS);
    return () => {
      clearInterval(timer);
      setLate(false);
    };
  }, [qc, m.id, waiting, schedule]);

  if (!waiting) return null;
  if (late) return "late";
  return answered.current === schedule ? null : "waiting";
}

function selectText(el: HTMLElement | null) {
  const selection = getSelection();
  if (el && selection) selection.selectAllChildren(el);
}

/** The URL and the line to paste, one of these per URL. It takes the focus when it appears, because it can't be read again later. */
function PingUrl({ url, h }: { url: string; h: Heartbeat }) {
  const box = useRef<HTMLDivElement>(null);
  const urlRef = useRef<HTMLElement>(null);
  const commandRef = useRef<HTMLElement>(null);
  const [said, setSaid] = useState("");
  useEffect(() => box.current?.focus(), []);

  const command = pingCommand(h, url);
  const copy = async (what: "URL" | "command", text: string, el: HTMLElement | null) => {
    try {
      await navigator.clipboard.writeText(text);
      setSaid(`Copied the ${what}.`);
    } catch {
      // No clipboard on a page without HTTPS, or the browser refused.
      selectText(el);
      setSaid(`Copying isn't available here. The ${what} is selected: copy it by hand.`);
    }
  };
  const button = cx(app.btn, app.line, app.sm);
  return (
    <div className={s.wrap}>
      <div ref={box} tabIndex={-1} className={cx(app.secret, s.secret)} role="group" aria-label="Ping URL">
        <span className={app.kicker} style={{ color: "var(--accent)" }}>
          Ping URL, shown once
        </span>
        <code ref={urlRef} data-testid="ping-url">
          {url}
        </code>
        <p>Copy it now: it can't be shown again, only replaced. The job calls it at the end of every run, for example from a crontab:</p>
        <code ref={commandRef} className={s.command} data-testid="ping-command">
          {command}
        </code>
        <p>
          /opt/backup.sh stands for your own command. To measure the duration, call the URL with /start added when the run begins. To report a
          failure, call it with /fail added instead of the plain URL.
        </p>
        <p>Every request to the URL counts as a ping. Pasted into a chat, the link preview can send one.</p>
        <div className={s.copy}>
          <button type="button" className={button} onClick={() => void copy("URL", url, urlRef.current)}>
            Copy URL
          </button>
          <button type="button" className={button} onClick={() => void copy("command", command, commandRef.current)}>
            Copy command
          </button>
          <span role="status" className={app.muted} style={{ fontSize: 13 }}>
            {said}
          </span>
        </div>
      </div>
    </div>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** When the next ping is expected. Nothing while that isn't known: paused, before the first ping, or out of date. */
function NextPing({ m, h }: { m: MonitorDetail; h: Heartbeat }) {
  const now = useMinute();
  if (m.pausedAt || h.lastPingAt === null || h.nextDueAt === null) return null;
  const due = Date.parse(h.nextDueAt);
  const deadline = due + h.graceS * 1000;
  if (now > deadline + STALE_MS) return null;
  const when = `${utcWhen(h.nextDueAt, now)} UTC`;
  return (
    <Fact name="Next ping">
      {now <= due ? `expected by ${when}, in ${roughly(due - now)}` : `was expected by ${when}, ${roughly(now - due)} ago`}
      {h.graceS > 0 && <span className={s.sub}>Without a ping by {utcWhen(new Date(deadline).toISOString(), now)} UTC, the run counts as missed.</span>}
    </Fact>
  );
}

/**
 * The next run of an expression, in its own zone and in UTC. It is known before the first ping, but it is a
 * deadline only after it.
 */
function NextRun({ m, h }: { m: MonitorDetail; h: Heartbeat }) {
  const now = useMinute();
  if (m.pausedAt || h.nextDueAt === null || h.scheduleError !== null) return null;
  const due = Date.parse(h.nextDueAt);
  const deadline = due + h.graceS * 1000;
  if (now > (h.lastPingAt === null ? due : deadline) + STALE_MS) return null;
  const utc = `${utcWhen(h.nextDueAt, now)} UTC`;
  const local = h.timezone === "UTC" ? null : zonedWhen(h.nextDueAt, h.timezone, now);
  const when = local ? `${local} in ${h.timezone}` : utc;
  return (
    <Fact name="Next run">
      {now <= due ? `${when}, in ${roughly(due - now)}` : `was due ${when}, ${roughly(now - due)} ago`}
      {local && <span className={s.sub}>{utc}</span>}
      {h.lastPingAt !== null && <span className={s.sub}>Without a ping by {utcWhen(new Date(deadline).toISOString(), now)} UTC, the run counts as missed.</span>}
    </Fact>
  );
}

/** What became of an expression after saving: being read, read later, or refused. */
function ScheduleAnswer({ m, h }: { m: MonitorDetail; h: Heartbeat }) {
  const check = useScheduleCheck(m, h);
  return (
    <>
      <span role="status" className={s.sub}>
        {check === "waiting" && "Checking the schedule"}
        {check === "late" && "Checking the schedule takes longer than usual. The next run appears here once the schedule was read."}
        {m.pausedAt && h.nextDueAt === null && h.scheduleError === null && "The schedule is checked after the monitor is resumed."}
        {h.scheduleError && <span className={s.alert}>{h.scheduleError}</span>}
      </span>
      {h.scheduleError && (
        <span className={s.sub}>
          No missed-run alerts are sent until this is fixed. Pings are still recorded. <Link to={`/app/monitors/${m.id}/edit`}>Change the schedule</Link>
        </span>
      )}
    </>
  );
}

/** A cron job's schedule, its last and next ping, and its ping URL: in full once, afterwards only how it starts. */
export function HeartbeatPanel({ m, h }: { m: MonitorDetail; h: Heartbeat }) {
  const [url, setUrl] = usePingUrl(m.id);
  const replace = useReplacePingUrl(m.id, setUrl);
  useFreshRuns(m);

  const onReplace = () => {
    const ask = `Replace the ping URL of "${m.name}"? The current URL stops working at once. Until the job calls the new one, its runs count as missed.`;
    if (window.confirm(ask)) replace.mutate();
  };
  return (
    <section className={ex.ex} aria-labelledby="cron-h">
      <div className={parts.head}>
        <h2 id="cron-h">Cron job</h2>
        <span className={parts.meta}>Times in UTC</span>
      </div>
      {url && <PingUrl key={url} url={url} h={h} />}
      {h.lastPingAt === null && (
        <p className={parts.empty}>
          Waiting for the first ping.{" "}
          {m.pausedAt ? "The monitor is paused." : h.scheduleError === null && "Nothing is judged and no alert is sent until the job calls its ping URL."}
        </p>
      )}
      <dl className={s.facts} data-testid="cron-facts">
        <Fact name="Schedule">
          {scheduleText(h)}
          {h.cronExpr !== null && <ScheduleAnswer m={m} h={h} />}
        </Fact>
        {h.lastPingAt !== null && (
          <Fact name="Last ping">
            {utcWhen(h.lastPingAt)} UTC, {h.lastPingOk === false ? "the job reported a failure" : "the run succeeded"}
          </Fact>
        )}
        {h.startedAt !== null && <Fact name="Current run">started {utcWhen(h.startedAt)} UTC, not finished</Fact>}
        {h.lastRunMs !== null && <Fact name="Duration">{formatDuration(h.lastRunMs)}</Fact>}
        {h.cronExpr !== null ? <NextRun m={m} h={h} /> : <NextPing m={m} h={h} />}
        <Fact name="Ping URL">
          <span className={s.replace}>
            <span>
              its last part starts with <span className={app.mono}>{h.tokenPrefix}…</span>
            </span>
            <button type="button" className={cx(app.btn, app.line, app.sm)} disabled={replace.isPending} onClick={onReplace}>
              Replace this URL
            </button>
          </span>
          {replace.error && (
            <span role="alert" className={cx(s.sub, s.alert)}>
              {replace.error.status === 0 ? "No answer came, so the old URL may already have stopped. Replace it again to get a new one." : replace.error.message}
            </span>
          )}
        </Fact>
      </dl>
    </section>
  );
}

function RunsTable({ m, rounds }: { m: MonitorDetail; rounds: RoundRow[] }) {
  const checks = useChecks(m.id, CRON_CHECK_MINUTES);
  const results = new Map([...(checks.data ?? []), ...m.latest].filter((c) => c.region === CRON_REGION).map((c) => [Date.parse(c.scheduledAt), c]));
  const runs = rounds.map((r) => {
    const result = results.get(Date.parse(r.scheduledAt));
    return { at: r.scheduledAt, ms: result?.totalMs ?? null, ...runOf(r, r.errorClass ?? result?.errorClass) };
  });
  return (
    <>
      <div className={s.runs} style={{ "--runs": RUNS } as CSSProperties} aria-hidden="true">
        {[...runs].reverse().map((r) => (
          <i key={r.at} className={cx(ex.cell, LOOK[r.look])} data-testid="run-cell" title={`${utcWhen(r.at)} UTC: ${r.word}`} />
        ))}
      </div>
      <table className={parts.rounds}>
        <thead>
          <tr>
            <th scope="col">Time (UTC)</th>
            <th scope="col">Run</th>
            <th scope="col">Duration</th>
            <th scope="col">What happened</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.at}>
              <td className={parts.rTime}>
                <time dateTime={r.at}>{utcWhen(r.at)}</time>
              </td>
              <td>
                <span className={parts.rVerdict} data-verdict={{ ok: "UP", fail: "DOWN", none: "UNKNOWN" }[r.look]}>
                  <i className={cx(ex.cell, LOOK[r.look])} aria-hidden="true" />
                  {r.word}
                </span>
              </td>
              <td>{r.ms !== null && formatDuration(r.ms)}</td>
              <td className={parts.rEnd} data-late={r.text !== "" || undefined}>
                {r.text}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** The last runs, one square and one row each. */
export function Runs({ m }: { m: MonitorDetail }) {
  const rounds = useRounds(m.id, RUNS);
  return (
    <section className={ex.ex} aria-labelledby="runs-h">
      <div className={parts.head}>
        <h2 id="runs-h">Recent runs</h2>
        <span className={parts.meta}>The last {RUNS}, times in UTC</span>
      </div>
      {rounds.data ? (
        rounds.data.length > 0 ? (
          <RunsTable m={m} rounds={rounds.data} />
        ) : (
          <p className={parts.empty}>No runs yet. Each ping adds one{m.heartbeat?.scheduleError ? "" : ", and so does each time a ping is missing"}.</p>
        )
      ) : rounds.isError ? (
        <div className={parts.failed}>
          <LoadError what="The recent runs" onRetry={() => void rounds.refetch()} />
        </div>
      ) : (
        <div className={parts.loading}>
          <Loading rows={4} />
        </div>
      )}
    </section>
  );
}
