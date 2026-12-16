import { useRef, type ReactNode } from "react";
import ex from "./exhibit.module.css";
import { AXIS, CELLS, REGIONS, SCENARIOS, type Lane, type RegionId, type Scenario } from "./heroData";
import { cx, formatClock, MotionToggle, useExhibitMotion, type ExhibitMotion } from "./motion";
import s from "./HeroRound.module.css";
import { createMapDriver, WorldMap } from "./WorldMap";

/** Each axis ms takes SLOW real ms; a round waits LEAD ms before it starts and holds HOLD ms after it ends. */
const SLOW = 6;
const LEAD = 700;
const HOLD = 4200;

/** The hero: the intro column, the round console beside it, and the world map underneath. Both exhibits play one round together. */
export function Hero({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useExhibitMotion(ref, createRoundMotion);
  return (
    <header className={s.hero} ref={ref} id="top">
      <div className={s.grid}>
        <div>{children}</div>
        <HeroRound />
      </div>
      <WorldMap />
    </header>
  );
}

/** One check round: each city's request filling its lane step by step, then the three votes and the verdict. */
export function HeroRound() {
  return (
    <section className={cx(ex.ex, s.console)} aria-label="Example check round" data-console>
      <div className={ex.head}>
        <span className={cx(s.host, ex.mono)}>shop.example.com</span>
        <span className={cx(ex.meta, ex.tnum)}>
          <span data-round>Round 2,417</span>, <span className={ex.mono} data-time />
        </span>
      </div>
      <p className={ex.vh}>
        An example round. Frankfurt, Virginia and Singapore check the same site at once, each records how long every
        step took, and the three vote on whether the site is up.
      </p>
      <div className={s.body} aria-hidden="true">
        <div className={s.row}>
          <span />
          <span className={s.axis}>
            {[0, 100, 200, 300].map((ms) => (
              <span key={ms} style={{ left: `${(ms / AXIS) * 100}%` }}>
                {ms}
              </span>
            ))}
            <span style={{ left: "100%" }}>400 ms</span>
          </span>
          <span />
        </div>
        <div className={s.lanes}>
          <div className={s.phLayer}>
            <div className={s.ph} data-ph>
              <span />
            </div>
          </div>
          {REGIONS.map((r) => (
            <div key={r.id} className={cx(s.row, s.lane)} data-lane={r.id}>
              <span className={s.name}>
                <i />
                {r.name}
              </span>
              <span className={s.track}>
                {Array.from({ length: CELLS }, (_, i) => (
                  <b key={i} className={ex.cell} />
                ))}
              </span>
              <span className={s.res} />
            </div>
          ))}
        </div>
        <div className={s.legend}>
          <span>
            <i className={cx(ex.cell, ex.ok, ex.p1)} />
            DNS
          </span>
          <span>
            <i className={cx(ex.cell, ex.ok, ex.p2)} />
            Connect
          </span>
          <span>
            <i className={cx(ex.cell, ex.ok, ex.p3)} />
            TLS
          </span>
          <span>
            <i className={cx(ex.cell, ex.ok)} />
            First byte
          </span>
          <span>
            <i className={cx(ex.cell, ex.err)} />
            Error
          </span>
        </div>
      </div>
      <div className={s.foot} aria-hidden="true">
        <div>
          <p className={s.ballotLabel}>Votes</p>
          <div className={s.ballot}>
            {REGIONS.map((r) => (
              <div key={r.id} className={s.slot} data-slot={r.id}>
                <b />
                {r.id}
              </div>
            ))}
          </div>
        </div>
        <div className={s.verdict} data-verdict>
          <div className={s.vMask}>
            <div className={s.vWord} />
          </div>
          <p className={s.vText} />
        </div>
      </div>
      <div className={s.bar}>
        <span>Example data. Real rounds look the same.</span>
        <MotionToggle className={ex.linkbtn} />
      </div>
    </section>
  );
}

const WORD_CLASS = { up: s.up, deg: s.deg, down: s.down } as const;

/** The class of lane cell `i` at time `t`: a step colour, an error, still waiting, or empty. */
function cellClass(l: Lane, i: number, t: number): string {
  const mid = i * (AXIS / CELLS) + 5;
  if (mid > t) return ex.cell;
  if (mid <= l.total) {
    const k = l.cum.findIndex(([a, b]) => mid > a && mid <= b);
    if (l.status && k === l.p.length - 1) return cx(ex.cell, ex.err);
    return cx(ex.cell, ex.ok, k === 0 && ex.p1, k === 1 && ex.p2, k === 2 && ex.p3);
  }
  if (l.fail) return t >= AXIS ? cx(ex.cell, ex.fail) : cx(ex.cell, ex.wait);
  return ex.cell;
}

function createRoundMotion(hero: HTMLElement): ExhibitMotion {
  const q = <T extends Element = HTMLElement>(sel: string) => hero.querySelector<T>(sel)!;
  const roundEl = q("[data-round]");
  const timeEl = q("[data-time]");
  const ph = q("[data-ph]");
  const phLabel = q(`[data-ph] span`);
  const verdict = q("[data-verdict]");
  const vWord = q(`[data-verdict] .${s.vWord}`);
  const vText = q(`[data-verdict] .${s.vText}`);
  const lanes = Object.fromEntries(
    REGIONS.map((r) => {
      const row = q(`[data-lane="${r.id}"]`);
      return [
        r.id,
        {
          row,
          cells: Array.from(row.querySelectorAll<HTMLElement>(`.${s.track} > b`)),
          res: row.querySelector<HTMLElement>(`.${s.res}`)!,
          slot: q(`[data-slot="${r.id}"]`),
          state: [] as string[],
          done: false,
        },
      ];
    }),
  ) as Record<RegionId, { row: HTMLElement; cells: HTMLElement[]; res: HTMLElement; slot: HTMLElement; state: string[]; done: boolean }>;

  let raf = 0;
  let t0 = 0;
  let idx = 0;
  let shown = false;
  let roundNo = 2416;
  const doneAt: Partial<Record<RegionId, number>> = {};
  let last = { scen: SCENARIOS[0], t: 0, elapsed: 0 };
  // After a resize the canvas is blank: draw the last frame again.
  const map = createMapDriver(q("[data-map]"), () => map.frame(last.scen, last.t, last.elapsed, doneAt));

  function reset(scen: Scenario) {
    roundNo++;
    roundEl.textContent = `Round ${roundNo.toLocaleString("en-US")}`;
    timeEl.textContent = formatClock();
    for (const r of REGIONS) {
      const L = lanes[r.id];
      L.state = [];
      L.done = false;
      L.cells.forEach((c) => (c.className = ex.cell));
      L.res.textContent = "";
      L.res.className = s.res;
      L.row.className = cx(s.row, s.lane);
      L.slot.className = s.slot;
      map.pin(r.id, null);
      delete doneAt[r.id];
    }
    map.targetError(false);
    verdict.className = s.verdict;
    shown = false;
    vWord.className = cx(s.vWord, WORD_CLASS[scen.key]);
    vWord.textContent = scen.word;
    vText.textContent = scen.text;
  }

  function render(scen: Scenario, t: number, elapsed: number) {
    last = { scen, t, elapsed };
    for (const r of REGIONS) {
      const l = scen.lanes[r.id];
      const L = lanes[r.id];
      for (let i = 0; i < CELLS; i++) {
        const c = cellClass(l, i, t);
        if (L.state[i] !== c) {
          L.state[i] = c;
          L.cells[i].className = c;
        }
      }
      const end = l.fail ? AXIS : l.total;
      if (t >= end && !L.done) {
        L.done = true;
        doneAt[r.id] = elapsed;
        const bad = !!l.fail || !!l.status;
        L.res.textContent = l.fail ? "timed out" : l.status ? `HTTP ${l.status}` : `${l.total} ms`;
        L.res.className = cx(s.res, s.done, bad && s.bad);
        L.row.className = cx(s.row, s.lane, bad ? s.bad : s.ok);
        L.slot.className = cx(s.slot, s.drop, l.fail ? s.fail : l.status ? s.err : s.ok);
        map.pin(r.id, bad ? "bad" : "ok");
        if (l.status) map.targetError(true);
      } else if (!L.done) {
        L.res.textContent = t > 0 ? `${Math.round(t)} ms` : "";
      }
    }
    const on = t > 0 && t < AXIS;
    ph.classList.toggle(s.on, on);
    if (on) {
      ph.style.left = `${(t / AXIS) * 100}%`;
      phLabel.textContent = `${Math.round(t)} ms`;
    }
    map.frame(scen, t, elapsed, doneAt);
  }

  function startRound(now: number) {
    t0 = now;
    reset(SCENARIOS[idx]);
    map.ping();
  }

  function frame(now: number) {
    const elapsed = now - t0;
    const t = Math.max(0, (elapsed - LEAD) / SLOW);
    render(SCENARIOS[idx], Math.min(t, AXIS), elapsed);
    if (t >= AXIS + 40 && !shown) {
      shown = true;
      verdict.className = cx(s.verdict, s.show);
    }
    if (elapsed > LEAD + AXIS * SLOW + HOLD) {
      idx = (idx + 1) % SCENARIOS.length;
      startRound(now);
    }
    raf = requestAnimationFrame(frame);
  }

  return {
    start() {
      idx = 0;
      startRound(performance.now());
      raf = requestAnimationFrame(frame);
    },
    stop() {
      cancelAnimationFrame(raf);
      raf = 0;
    },
    // The still frame: the degraded round, finished, with its verdict showing.
    still() {
      cancelAnimationFrame(raf);
      raf = 0;
      idx = 0;
      reset(SCENARIOS[0]);
      render(SCENARIOS[0], AXIS, 1e9);
      for (const r of REGIONS) lanes[r.id].slot.classList.remove(s.drop);
      verdict.className = cx(s.verdict, s.show);
    },
    destroy() {
      map.destroy();
    },
  };
}
