import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { useDeployInDemo } from "../api/queries";
import type { DemoRound, DemoState } from "../api/types";
import { AlertPath } from "../components/AlertPath";
import app from "../components/app.module.css";
import { utcTime } from "../components/StatusCell";
import { VERDICT as WORD } from "../components/VerdictBadge";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import s from "./BreakIt.module.css";
import { demoPath, type SeenRounds } from "./demoPath";
import { beforeSlowdown, CITY, DEPLOY_MODE, observe, PANEL_MODES, type PanelMode } from "./scenarios";
import { useSetMode } from "./useDemo";

const REGIONS = ["fra", "iad", "sin"] as const;
const MAX_COLS = 8;

type Switch = { name: string; mode: PanelMode | "region"; does: string; expect: string; deploy?: true };
const SWITCHES: Switch[] = [
  { name: "Fail in one city", mode: "region", does: "Only one city gets an error.", expect: "Expect one failed check and a Degraded verdict, with no incident or alert." },
  { name: "Fail everywhere", mode: "down_all", does: "Every city gets an error.", expect: "Expect two failed rounds, then an incident and an alert in the feed." },
  { name: "Slow it down", mode: "slow:1500", does: "Answers take 1.5 s longer.", expect: "Expect slower answers. The verdict stays Up, because this monitor has no latency limit." },
  { name: "Make it flaky", mode: "flaky:30", does: "Now and then a city gets an error.", expect: "Expect an occasional failed check and no incident." },
  { name: "Expire its certificate", mode: "tls_expired", does: "The site serves an expired certificate.", expect: "Expect an incident that names the certificate as the reason." },
  { name: "Restore", mode: "healthy", does: "Everything works again.", expect: "Expect every city to pass. An open incident is resolved after two good rounds." },
];

const DEPLOY: Switch = {
  name: "Deploy a slow version",
  mode: DEPLOY_MODE,
  deploy: true,
  does: "A demo deploy is recorded, and answers take 1.5 s longer.",
  expect: "Expect a line with the version on the charts of Demo target, and slower answers after it. The verdict stays Up.",
};
/** With detection running and an API that doesn't count the normal checks yet. */
const DETECTED = " When at least 5 normal checks ran before the deploy, the slowdown is detected after about 5 slow ones.";

/** The strip explains these itself, from the demo's limits. */
const OWN_LIMITS = new Set(["CHAOS_TOO_FAST", "CHAOS_HOURLY_LIMIT"]);

/** The demo deploy stands next to the switch it resembles. */
const switches = (): Switch[] => (features.deploys ? SWITCHES.flatMap((w) => (w.mode === DEPLOY_MODE ? [w, DEPLOY] : [w])) : SWITCHES);

/** The switch that made the current mode. Both slow ones set the same mode; only one records a deploy. */
const chosenOf = (demo: DemoState, mode: PanelMode): Switch =>
  switches().find((w) =>
    w.mode === "region" ? mode.startsWith("down_region:") : w.mode === mode && (mode !== DEPLOY_MODE || !features.deploys || !!w.deploy === !!demo.deploy),
  )!;

const asMode = (m: string): PanelMode => ((PANEL_MODES as readonly string[]).includes(m) ? (m as PanelMode) : "healthy");

/** Re-renders every second while `until` is in the future. */
function useNow(until: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until == null || until <= Date.now()) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= until) clearInterval(t);
    }, 250);
    return () => clearInterval(t);
  }, [until]);
  return until == null ? Date.now() : Math.max(now, Date.now());
}

const LOOK: Record<string, string | undefined> = { DOWN: ex.fail, DEGRADED: ex.deg, UP: ex.ok };

function Column({ round, next, demo, newest, drop }: { round: DemoRound; next: DemoRound | undefined; demo: DemoState; newest: boolean; drop: boolean }) {
  const at = Date.parse(round.scheduledAt);
  const until = next ? Date.parse(next.scheduledAt) : Infinity;
  const inc = demo.incident;
  // A round "owns" what happened between its start and the next round's: the incident is open from the
  // round whose results opened it, and clear from the round whose results resolved it.
  const open = inc != null && Date.parse(inc.openedAt) < until && (inc.resolvedAt == null || Date.parse(inc.resolvedAt) >= until);
  const alert = demo.feed.find((f) => {
    const t = Date.parse(f.createdAt);
    return f.status === "DELIVERED" && t >= at && t < until;
  });
  return (
    <div
      className={cx(s.col, drop && s.drop, newest && s.newest)}
      data-testid="tape-col"
      data-newest={newest ? "true" : undefined}
      title={utcTime(round.scheduledAt)}
    >
      {REGIONS.map((r) => {
        const c = round.regions[r];
        return <i key={r} data-testid={`tape-${r}`} className={cx(ex.cell, c == null ? ex.none : c.ok ? ex.ok : ex.fail)} />;
      })}
      <i data-testid="tape-verdict" className={cx(ex.cell, s.sepCell, (round.verdict && LOOK[round.verdict]) || ex.none)} />
      <i data-testid="tape-incident" className={cx(ex.cell, open ? s.ack : ex.none)} />
      <i data-testid="tape-alert" className={cx(ex.cell, alert ? s.acc : ex.none)} />
      {newest && <span className={s.ph}>{utcTime(round.scheduledAt)}</span>}
    </div>
  );
}

/** The tape: one column per round, oldest left, newest right under the playhead. New rounds drop in unless motion is paused. */
function Tape({ demo }: { demo: DemoState }) {
  const { paused } = useMotion();
  const cols = [...demo.rounds].sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt)).slice(-MAX_COLS);
  const seen = useRef<Set<string> | null>(null);
  const fresh = new Set<string>();
  if (seen.current == null) {
    seen.current = new Set(cols.map((c) => c.scheduledAt)); // the first frame is a still frame
  } else {
    for (const c of cols) if (!seen.current.has(c.scheduledAt)) fresh.add(c.scheduledAt);
  }
  useEffect(() => {
    for (const c of cols) seen.current!.add(c.scheduledAt);
  });

  return (
    <div className={s.tape}>
      <div className={s.labs} aria-hidden="true">
        {REGIONS.map((r) => (
          <span key={r} className={s.lab}>
            {CITY[r]}
          </span>
        ))}
        <span className={cx(s.lab, s.sep)}>Verdict</span>
        <span className={s.lab}>Incident</span>
        <span className={s.lab}>Alert</span>
      </div>
      <div className={s.cols}>
        {cols.length === 0 && <span className={s.empty}>The next round finishes within 20 s.</span>}
        {cols.map((r, i) => (
          <Column
            key={r.scheduledAt}
            round={r}
            next={cols[i + 1]}
            demo={demo}
            newest={i === cols.length - 1}
            drop={!paused && fresh.has(r.scheduledAt)}
          />
        ))}
      </div>
    </div>
  );
}

/** The path the alert takes, live: the demo's rounds, its incident and the message in the demo feed. */
function Path({ demo }: { demo: DemoState }) {
  const seen = useRef<SeenRounds>({});
  const path = useMemo(() => demoPath(demo, seen.current), [demo]);
  return (
    <div className={s.path} role="group" aria-label="Alert progress">
      <AlertPath {...path} />
    </div>
  );
}

function Expected({ demo, mode }: { demo: DemoState; mode: PanelMode }) {
  const { detection, ...rest } = features.deploys ? demo : { ...demo, deploy: null };
  const seen: DemoState = features.detection && detection ? { ...rest, detection } : rest;
  return (
    <div className={s.expected}>
      <h3 className={s.cap}>
        <span>Expected</span>
        <span>{chosenOf(demo, mode).name}</span>
      </h3>
      <ul className={s.steps} aria-label="Expected">
        {observe(mode, seen, Date.now()).map((st) => (
          <li key={st.id} data-done={st.done ? "true" : "false"}>
            <span className={s.box} aria-hidden="true" />
            <span>{st.label}</span>
            <span className={s.ts}>{st.at ? utcTime(st.at) : "open"}</span>
            {st.note && <span className={s.sub}>{st.note}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What every city answered in each round since the press, for whoever wants the detail. */
function Observed({ demo }: { demo: DemoState }) {
  const since = Date.parse(demo.modeSince);
  const rounds = demo.rounds
    .filter((r) => Date.parse(r.scheduledAt) >= since)
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
  return (
    <details className={s.observed}>
      <summary>
        <span>Results since your last change</span>
        <span>{rounds.length === 1 ? "1 round" : `${rounds.length} rounds`}</span>
      </summary>
      <div className={s.obs}>
        {rounds.length === 0 && <span>Waiting for the first round after your change.</span>}
        {rounds.map((r) => (
          <div key={r.scheduledAt} className={s.obsLine}>
            <span>{utcTime(r.scheduledAt)}</span>
            <span>
              {REGIONS.map((code, i) => {
                const c = r.regions[code];
                return (
                  <span key={code}>
                    {i > 0 && ", "}
                    <span className={c && !c.ok ? s.a : undefined}>
                      {CITY[code]} {c == null ? "no answer yet" : c.ok ? (c.totalMs != null ? `${c.totalMs} ms` : "passed") : (c.errorClass ?? "failed")}
                    </span>
                  </span>
                );
              })}
              . <b className={r.verdict === "UP" ? s.d : r.verdict ? s.a : undefined}>{r.verdict ? WORD[r.verdict] : "Still open"}</b>
            </span>
          </div>
        ))}
      </div>
    </details>
  );
}

/** The guest dashboard's break-it exhibit: the switchboard, the alert path it sets off, and the rounds behind it. */
export function BreakIt({ demo }: { demo: DemoState }) {
  const setMode = useSetMode();
  const deploy = useDeployInDemo();
  const error = setMode.error ?? deploy.error;
  const { paused } = useMotion();
  const id = useId();
  const mode = asMode(demo.mode);
  const [region, setRegion] = useState<(typeof REGIONS)[number]>(() =>
    mode.startsWith("down_region:") ? (mode.slice(12) as (typeof REGIONS)[number]) : "sin",
  );
  const nextAt = demo.limits.nextClickAt ? Date.parse(demo.limits.nextClickAt) : null;
  const now = useNow(nextAt);
  const waitS = nextAt != null && nextAt > now ? Math.ceil((nextAt - now) / 1000) : 0;
  const hourly = error?.code === "CHAOS_HOURLY_LIMIT" || demo.limits.clicksLeftThisHour <= 0;
  const tryAgain = new Date((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000).toISOString().slice(11, 16);
  const disabled = waitS > 0 || hourly || setMode.isPending || deploy.isPending;

  const pick = (w: Switch) => {
    // The other one's last error is over with this press.
    if (w.deploy) {
      setMode.reset();
      deploy.mutate();
    } else {
      deploy.reset();
      setMode.mutate(w.mode === "region" ? (`down_region:${region}` as PanelMode) : w.mode);
    }
  };
  const all = switches();
  const chosen = chosenOf(demo, mode);

  return (
    <section className={cx(ex.ex, s.bk)} aria-label="Break the demo site">
      <div className={s.intro}>
        <h2>Break the demo site</h2>
        <p>Demo target is a test site we run. Pick a failure below, then follow the checks, the incident and the alert.</p>
      </div>
      <div className={s.board} role="group" aria-label="Modes">
        {all.map((w, i) => (
          <button
            key={w.name}
            type="button"
            className={s.sw}
            // Seven switches leave one over in every layout (6, 3 or 2 in a row): the last one takes its row.
            style={all.length > SWITCHES.length && i === all.length - 1 ? { gridColumn: "1 / -1" } : undefined}
            aria-pressed={w.name === chosen.name}
            aria-labelledby={`${id}-name-${i}`}
            aria-describedby={w.name === chosen.name ? `${id}-expect` : undefined}
            disabled={disabled}
            onClick={() => pick(w)}
          >
            <span className={s.nm} id={`${id}-name-${i}`}>
              {w.name}
            </span>
            <span className={s.does}>{w.mode === "region" ? `Only ${CITY[region]} gets an error.` : w.does}</span>
          </button>
        ))}
      </div>
      <div className={s.strip}>
        <div className={s.pick}>
          <span>City that fails</span>
          <span className={s.regions} role="group" aria-label="City that fails">
            {REGIONS.map((r) => (
              <button key={r} type="button" aria-pressed={region === r} onClick={() => setRegion(r)}>
                {CITY[r]}
              </button>
            ))}
          </span>
        </div>
        <p className={s.expect} id={`${id}-expect`}>
          {chosen.expect}
          {chosen.deploy && features.detection && !demo.detection && DETECTED}
          {features.detection && beforeSlowdown(demo) && ` ${beforeSlowdown(demo)}`}
          {chosen.deploy && demo.monitors.chaos !== "" && (
            <>
              {" "}
              <Link to={`/app/monitors/${demo.monitors.chaos}`}>Open the charts</Link>
            </>
          )}
        </p>
        {/* Always one line here, so the result below never jumps. */}
        {hourly ? (
          <p className={s.limit} role="status">
            {`You've used all 30 changes for this hour. Try again at ${tryAgain} UTC.`}
          </p>
        ) : waitS > 0 ? (
          <div className={s.cooldown} role="timer">
            <span>{`Next change in ${waitS} s, ${demo.limits.clicksLeftThisHour} left this hour`}</span>
            {!paused && (
              <span className={s.bar} aria-hidden="true">
                <i style={{ transform: `scaleX(${Math.min(1, (nextAt! - now) / 5000)})` }} />
              </span>
            )}
          </div>
        ) : (
          <p className={s.cooldown}>Up to 30 changes an hour, one every 5 s.</p>
        )}
        {error && !OWN_LIMITS.has(error.code) && (
          <p className={cx(s.limit, app.err)} role="alert">
            {error.message}
          </p>
        )}
      </div>

      <Path demo={demo} />

      <div className={s.main}>
        <div className={s.tapeWrap}>
          <h3 className={s.cap}>
            <span>Rounds, newest right</span>
          </h3>
          <Tape demo={demo} />
          <div className={s.legend} aria-hidden="true">
            <span>
              <i className={cx(ex.cell, ex.ok)} />
              passed, Up
            </span>
            <span>
              <i className={cx(ex.cell, ex.fail)} />
              failed, Down
            </span>
            <span>
              <i className={cx(ex.cell, ex.deg)} />
              Degraded
            </span>
            <span>
              <i className={cx(ex.cell, s.ack)} />
              incident open
            </span>
            <span>
              <i className={cx(ex.cell, s.acc)} />
              alert delivered
            </span>
          </div>
        </div>
        <div className={s.behind}>
          <Expected demo={demo} mode={mode} />
          <Observed demo={demo} />
        </div>
      </div>
      <div className={s.foot}>
        {demo.fastLane ? (
          <span>After a change, rounds run every 10 s for a while. Results arrive about 2 s after each round.</span>
        ) : (
          <span className={s.busy}>The demo is busy, so results take up to 20 s.</span>
        )}
        <span>Times are in UTC.</span>
      </div>
    </section>
  );
}
