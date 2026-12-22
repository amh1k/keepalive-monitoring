import { useCallback, useRef, useState, type ReactNode } from "react";
import { VerdictBadge } from "../components/VerdictBadge";
import ex from "./exhibit.module.css";
import { AXIS, CELLS, REGIONS } from "./heroData";
import { createHeroMotion, INITIAL, VERDICT_CELL, type HeroMotion, type HeroView } from "./heroMotion";
import type { Plug } from "./heroSim";
import { cx, MotionToggle, useExhibitMotion } from "./motion";
import s from "./HeroRound.module.css";
import { WorldMap } from "./WorldMap";

/**
 * The hero: the intro column, the round console beside it, and the world map underneath. Console and map play one
 * simulated round together, and the visitor can unplug a city to see what the verdict becomes.
 */
export function Hero({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const motion = useRef<HeroMotion | null>(null);
  const [view, setView] = useState(INITIAL);
  useExhibitMotion(ref, (el) => (motion.current = createHeroMotion(el, (patch) => setView((v) => ({ ...v, ...patch })))));
  const press = useCallback((plug: Plug) => motion.current?.press(plug), []);
  return (
    <header className={s.hero} ref={ref} id="top">
      <div className={s.grid}>
        <div>{children}</div>
        <HeroRound view={view} onPress={press} />
      </div>
      <WorldMap />
    </header>
  );
}

const LEGEND: [string, string][] = [
  ["DNS", cx(ex.ok, ex.p1)],
  ["Connect", cx(ex.ok, ex.p2)],
  ["TLS", cx(ex.ok, ex.p3)],
  ["First byte", cx(ex.ok, ex.p4)],
  ["Error", ex.err],
  ["Timed out", ex.deg],
];

/** One check round: each city's request filling its lane step by step, then the three votes and the verdict. */
function HeroRound({ view, onPress }: { view: HeroView; onPress(plug: Plug): void }) {
  const plug = (id: Plug, name: string, on: string) => (
    <button
      type="button"
      role="switch"
      aria-checked={!view.off[id]}
      aria-label={`${name} ${on}`}
      className={s.plug}
      onClick={() => onPress(id)}
    >
      <span className={s.sw} aria-hidden="true" />
      {name}
    </button>
  );
  const newest = view.past[view.past.length - 1];
  return (
    <section className={cx(ex.ex, s.console)} aria-label="Example check round you can break" data-console>
      <div className={cx(ex.head, s.headRow)}>
        <span className={cx(s.host, ex.mono)}>shop.example.com</span>
        <span className={s.invite}>Unplug a city and see who gets woken.</span>
      </div>
      <p className={ex.vh}>
        An example round. Frankfurt, Virginia and Singapore check the same site at once, each records how long every
        step took, and the three vote on whether the site is up.
      </p>
      <div className={s.body}>
        <div className={s.lanes}>
          <div className={cx(s.over, s.lines)} aria-hidden="true" />
          {REGIONS.map((r) => (
            <div key={r.id} className={s.lane} data-lane={r.id}>
              {plug(r.id, r.name, "connected")}
              <span className={s.track} aria-hidden="true" data-track>
                {Array.from({ length: CELLS }, (_, i) => (
                  <b key={i} className={ex.cell} />
                ))}
              </span>
              <span className={s.res} aria-hidden="true" data-res />
            </div>
          ))}
          <div className={cx(s.over, s.axis)} aria-hidden="true" data-axis>
            <span style={{ left: 0 }}>0</span>
            <span style={{ left: "50%" }}>{AXIS / 2}</span>
            <span style={{ left: "100%" }}>{AXIS} ms</span>
          </div>
          <div className={s.over} aria-hidden="true">
            <div className={s.playhead} data-head>
              <span />
            </div>
          </div>
        </div>
        <div className={s.server}>{plug("SRV", "Your server", "working")}</div>
        <div className={s.legend} aria-hidden="true">
          {LEGEND.map(([name, cell]) => (
            <span key={name}>
              <i className={cx(ex.cell, cell)} />
              {name}
            </span>
          ))}
        </div>
      </div>
      <div className={s.foot}>
        <div className={s.ballot} aria-hidden="true">
          {REGIONS.map((r) => (
            <div key={r.id} className={s.slot} data-slot={r.id}>
              <b />
              {r.name}
            </div>
          ))}
        </div>
        <div className={cx(s.verdict, view.counting && s.counting)}>
          <VerdictBadge verdict={view.verdict} testId="hero-verdict" className={s.vWord} />
          <p className={s.vText}>
            <span key={view.text} className={s.fade}>
              {view.text}
            </span>
          </p>
        </div>
      </div>
      <div className={s.after}>
        <p>
          <span key={view.note} className={s.fade}>
            {view.note}
          </span>
        </p>
        <div className={s.past} aria-hidden="true" data-past>
          {/* A new key per round, so the strip slides along by one each time. */}
          <span key={newest.id} className={cx(newest.fresh && s.slide)}>
            {view.past.map((r) => (
              <i key={r.id} className={cx(ex.cell, VERDICT_CELL[r.verdict])} />
            ))}
          </span>
        </div>
      </div>
      <div className={s.bar}>
        <span>A simulation in your browser. No real site is checked.</span>
        <MotionToggle className={ex.linkbtn} />
      </div>
      <p className={ex.vh} role="status">
        {view.said}
      </p>
      <div className={s.fx} aria-hidden="true" data-fx-layer />
    </section>
  );
}
