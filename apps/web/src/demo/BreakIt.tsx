import { useEffect, useRef, useState } from "react";
import type { DemoRound, DemoState } from "../api/types";
import app from "../components/app.module.css";
import { utcTime } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import s from "./BreakIt.module.css";
import { CITY, observe, PANEL_MODES, type PanelMode } from "./scenarios";
import { useSetMode } from "./useDemo";

const REGIONS = ["fra", "iad", "sin"] as const;
const MAX_COLS = 8;

type Switch = { key: string; name: string; mode: PanelMode | "region"; expect: string };
const SWITCHES: Switch[] = [
  { key: "1", name: "Fail in one region", mode: "region", expect: "Expect: one city red, verdict DEGRADED, no incident, no alert." },
  { key: "2", name: "Fail everywhere", mode: "down_all", expect: "Expect: all three red, DOWN, an incident, one alert." },
  { key: "3", name: "Slow down", mode: "slow:1500", expect: "Expect: every region about 1.5 s slower, verdict stays UP." },
  { key: "4", name: "Flaky", mode: "flaky:30", expect: "Expect: now and then one city fails, never an incident." },
  { key: "5", name: "Break TLS", mode: "tls_expired", expect: "Expect: TLS_EXPIRED everywhere, an incident that says why." },
  { key: "0", name: "Restore", mode: "healthy", expect: "Expect: all pass, the incident resolves, a RECOVERED alert." },
];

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

const VERDICT: Record<string, string | undefined> = { DOWN: ex.fail, DEGRADED: ex.deg, UP: ex.ok };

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
      <i data-testid="tape-verdict" className={cx(ex.cell, s.sepCell, (round.verdict && VERDICT[round.verdict]) || ex.none)} />
      <i data-testid="tape-incident" className={cx(ex.cell, open ? app.ack : ex.none)} />
      <i data-testid="tape-alert" className={cx(ex.cell, alert ? app.acc : ex.none)} />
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
        <span className={s.lab}>
          FRA<span className={s.full}>&nbsp;Frankfurt</span>
        </span>
        <span className={s.lab}>
          IAD<span className={s.full}>&nbsp;Virginia</span>
        </span>
        <span className={s.lab}>
          SIN<span className={s.full}>&nbsp;Singapore</span>
        </span>
        <span className={cx(s.lab, s.sep)}>Verdict</span>
        <span className={s.lab}>Incident</span>
        <span className={s.lab}>Alert</span>
      </div>
      <div className={s.cols}>
        {cols.length === 0 && <span className={s.empty}>The next round lands within 20 s.</span>}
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

function Ledger({ demo, mode }: { demo: DemoState; mode: PanelMode }) {
  const steps = observe(mode, demo, Date.now());
  const since = Date.parse(demo.modeSince);
  const rounds = demo.rounds
    .filter((r) => Date.parse(r.scheduledAt) >= since)
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
  return (
    <div className={s.ledger}>
      <div>
        <h3>
          <span>Expected</span>
          <span>{SWITCHES.find((w) => w.mode === mode || (w.mode === "region" && mode.startsWith("down_region")))?.name ?? mode}</span>
        </h3>
        <ul className={s.steps} aria-label="Expected">
          {steps.map((st) => (
            <li key={st.id} data-done={st.done ? "true" : "false"}>
              <span className={s.box} aria-hidden="true" />
              <span>{st.label}</span>
              <span className={s.ts}>{st.at ? utcTime(st.at) : "open"}</span>
              {st.note && <span className={s.sub}>{st.note}</span>}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h3>
          <span>What happened</span>
          <span>{rounds.length === 1 ? "1 round" : `${rounds.length} rounds`}</span>
        </h3>
        <div className={s.obs}>
          {rounds.length === 0 && <span>Waiting for the first round after the click.</span>}
          {rounds.map((r) => (
            <div key={r.scheduledAt} className={s.obsLine}>
              <span>{utcTime(r.scheduledAt)}</span>
              <span>
                {REGIONS.map((code, i) => {
                  const c = r.regions[code];
                  return (
                    <span key={code}>
                      {i > 0 && " "}
                      <span className={c && !c.ok ? s.a : undefined}>
                        {code.toUpperCase()} {c == null ? "–" : c.ok ? (c.totalMs != null ? `${c.totalMs}ms` : "ok") : (c.errorClass ?? "fail")}
                      </span>
                    </span>
                  );
                })}{" "}
                → <b className={r.verdict === "UP" ? s.d : r.verdict ? s.a : undefined}>{r.verdict ?? "…"}</b>
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The guest dashboard's break-it exhibit: switchboard, tape and the expected/observed ledger. */
export function BreakIt({ demo }: { demo: DemoState }) {
  const setMode = useSetMode();
  const mode = asMode(demo.mode);
  const [region, setRegion] = useState<(typeof REGIONS)[number]>(() =>
    mode.startsWith("down_region:") ? (mode.slice(12) as (typeof REGIONS)[number]) : "sin",
  );
  const nextAt = demo.limits.nextClickAt ? Date.parse(demo.limits.nextClickAt) : null;
  const now = useNow(nextAt);
  const waitS = nextAt != null && nextAt > now ? Math.ceil((nextAt - now) / 1000) : 0;
  const hourly = setMode.error?.code === "CHAOS_HOURLY_LIMIT" || demo.limits.clicksLeftThisHour <= 0;
  const tryAgain = new Date((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000).toISOString().slice(11, 16);
  const disabled = waitS > 0 || hourly || setMode.isPending;

  const pick = (w: Switch) => setMode.mutate(w.mode === "region" ? (`down_region:${region}` as PanelMode) : w.mode);
  const pressed = (w: Switch) => (w.mode === "region" ? mode.startsWith("down_region:") : w.mode === mode);

  return (
    <section className={cx(ex.ex, s.bk)} aria-label="Break the demo target">
      <div className={app.exHead}>
        <span className={app.t}>Break the demo target</span>
        <span className={app.m}>checked every 10 s while it settles</span>
      </div>
      <div className={s.grid}>
        <div className={s.board}>
          <div role="group" aria-label="Modes" style={{ display: "contents" }}>
            {SWITCHES.map((w) => (
              <div key={w.key} style={{ display: "contents" }}>
                <button
                  type="button"
                  className={cx(s.sw, w.mode === "healthy" && s.restore)}
                  aria-pressed={pressed(w)}
                  disabled={disabled}
                  onClick={() => pick(w)}
                >
                  <span className={s.key} aria-hidden="true">
                    {w.key}
                  </span>
                  <span className={s.nm}>{w.name}</span>
                  <span className={s.line}>{w.expect}</span>
                </button>
                {w.mode === "region" && (
                  <div className={s.regionRow}>
                    <span>Region</span>
                    <span className={s.regions} role="group" aria-label="Region">
                      {REGIONS.map((r) => (
                        <button key={r} type="button" aria-pressed={region === r} title={CITY[r]} onClick={() => setRegion(r)}>
                          {r.toUpperCase()}
                        </button>
                      ))}
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>
          {hourly ? (
            <p className={s.limit} role="status">
              {`30 clicks an hour; try again at ${tryAgain} UTC`}
            </p>
          ) : waitS > 0 ? (
            <div className={s.cooldown} role="status">
              <span>{`Next click in ${waitS} s · ${demo.limits.clicksLeftThisHour} left this hour`}</span>
              <span className={s.bar}>
                <i style={{ transform: `scaleX(${Math.min(1, (nextAt! - now) / 5000)})` }} />
              </span>
            </div>
          ) : null}
          {setMode.error && setMode.error.status !== 429 && (
            <p className={cx(s.limit, app.err)} role="alert">
              {setMode.error.message}
            </p>
          )}
        </div>

        <div className={s.main}>
          <div className={s.tapeWrap}>
            <div className={s.cap}>
              <span>
                Rounds of <b>Demo target</b>, newest right
              </span>
              <span>mode: {demo.mode}</span>
            </div>
            <Tape demo={demo} />
            <div className={s.legend} aria-hidden="true">
              <span>
                <i className={cx(ex.cell, ex.ok)} />
                pass / UP
              </span>
              <span>
                <i className={cx(ex.cell, ex.fail)} />
                fail / DOWN
              </span>
              <span>
                <i className={cx(ex.cell, ex.deg)} />
                DEGRADED
              </span>
              <span>
                <i className={cx(ex.cell, app.ack)} />
                incident open
              </span>
              <span>
                <i className={cx(ex.cell, app.acc)} />
                alert delivered
              </span>
            </div>
          </div>
          <Ledger demo={demo} mode={mode} />
        </div>
      </div>
      <div className={s.foot}>
        {demo.fastLane ? (
          <span>Results arrive about 2 s after each round.</span>
        ) : (
          <span className={s.busy}>Demo is busy: results in up to 20 s</span>
        )}
        <span>30 clicks an hour · one every 5 s</span>
      </div>
    </section>
  );
}
