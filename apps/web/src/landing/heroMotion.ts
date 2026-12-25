import ex from "./exhibit.module.css";
import { AXIS, CELLS, REGIONS } from "./heroData";
import s from "./HeroRound.module.css";
import {
  ALL_ON,
  countRound,
  failed,
  makeRound,
  NO_STREAK,
  singleRoundNote,
  type Lane,
  type Off,
  type Plug,
  type Round,
  type SimVerdict,
} from "./heroSim";
import { cx, type ExhibitMotion } from "./motion";
import { createMapDriver } from "./WorldMap";

/** One finished round in the strip under the verdict. `fresh` rounds arrive with motion. */
export type PastRound = { id: number; verdict: SimVerdict; fresh?: boolean };

/** What React draws. The lanes, the votes and the map change every frame, so the controller draws those itself. */
export type HeroView = {
  off: Off;
  verdict: SimVerdict;
  text: string;
  note: string;
  /** Votes are still coming in, so the verdict shown is the last round's. */
  counting: boolean;
  past: PastRound[];
  /** For screen readers: the verdict the visitor's own press led to. */
  said: string;
};

export type HeroMotion = ExhibitMotion & { press(plug: Plug): void };

/** An axis ms takes PACE real ms. A round the visitor started waits less and runs faster. */
const LEAD = 450;
const PACE = 5.4;
const PRESSED = { lead: 160, pace: 3.6 };
/** From the last answer to the verdict: the last square has to land first. */
const SETTLE = 540;
/** Long enough to read the verdict before the next round starts. */
const HOLD = 2600;

/** What the example unplugs, round by round, until the visitor takes over. */
const SCRIPT: Partial<Record<Plug, boolean>>[] = [{ SIN: true }, { SRV: true }, { SRV: true }, {}, {}];
const STILL: Off = { ...ALL_ON, SIN: true };

/** The strip holds this many rounds. */
const PAST = 14;
const stillRound = makeRound(STILL);
export const INITIAL: HeroView = {
  off: STILL,
  verdict: stillRound.verdict,
  text: stillRound.text,
  note: singleRoundNote(stillRound.verdict),
  counting: false,
  past: Array.from({ length: PAST }, (_, id) => ({ id, verdict: id === 4 || id === PAST - 1 ? "DEGRADED" : "UP" })),
  said: "",
};

const WORD: Record<SimVerdict, string> = { UP: "Up", DEGRADED: "Degraded", DOWN: "Down" };
export const VERDICT_CELL: Record<SimVerdict, string> = { UP: ex.ok, DEGRADED: ex.deg, DOWN: ex.fail };
const STEP_CLASS = [ex.p1, ex.p2, ex.p3, ex.p4];

const vary = (ms: number) => Math.max(1, Math.round(ms * (0.95 + Math.random() * 0.1)));
const endOf = (l: Lane) => (l.timedOut ? AXIS : l.total);
const lastEnd = (r: Round) => Math.max(...REGIONS.map(({ id }) => endOf(r.lanes[id])));

/** The class of lane cell `i` at `t` ms: a step, an error, still waiting, timed out, or empty. */
function cellClass(l: Lane, i: number, t: number): string {
  const mid = ((i + 0.5) * AXIS) / CELLS;
  if (mid > t) return ex.cell;
  if (mid > l.total) return cx(ex.cell, l.timedOut && (t >= AXIS ? ex.deg : ex.wait));
  let end = 0;
  const step = l.p.findIndex((ms) => mid <= (end += ms));
  if (l.status && step === l.p.length - 1) return cx(ex.cell, ex.err);
  return cx(ex.cell, ex.ok, STEP_CLASS[step]);
}

/** Plays rounds in the hero: lanes fill, votes land, the verdict decides. `show` hands React what changed. */
export function createHeroMotion(hero: HTMLElement, show: (patch: Partial<HeroView>) => void): HeroMotion {
  const q = (sel: string) => hero.querySelector<HTMLElement>(sel)!;
  const panel = q("[data-console]");
  const head = q("[data-head]");
  const headMs = q("[data-head] span");
  const axis = q("[data-axis]");
  const strip = q("[data-past]");
  const fx = q("[data-fx-layer]");
  const lanes = REGIONS.map(({ id }) => {
    const row = q(`[data-lane="${id}"]`);
    return {
      id,
      cells: Array.from(row.querySelectorAll<HTMLElement>("[data-track] > b")),
      res: row.querySelector<HTMLElement>("[data-res]")!,
      slot: q(`[data-slot="${id}"]`),
      drawn: [] as string[],
      done: false,
    };
  });

  let raf = 0;
  let t0 = 0;
  let timing = { lead: LEAD, pace: PACE };
  let off = STILL;
  let round = stillRound;
  let decided = true;
  let verdict = INITIAL.verdict;
  let past = INITIAL.past;
  let streak = NO_STREAK;
  let step = 0;
  /** The visitor has pressed a switch: from then on only they change them. */
  let manual = false;
  /** The verdict that was showing when the visitor pressed, until the round they started is decided. */
  let pressedAt: SimVerdict | null = null;
  let playing: Animation[] = [];
  let revealed = false;
  // A resize blanks the canvas; a running round draws the next frame anyway.
  const map = createMapDriver(q("[data-map]"), () => {
    if (!raf) map.frame(round, lastEnd(round), null);
  });

  /** Script-driven motion, all of it cancelled when the next round starts. */
  function play(el: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions, done?: () => void) {
    if (typeof el.animate !== "function") return done?.();
    const a = el.animate(frames, options);
    playing.push(a);
    if (done) a.onfinish = done;
  }
  function cancelMotion() {
    for (const a of playing) a.cancel();
    playing = [];
    fx.replaceChildren();
  }

  /** One square flies from the middle of `from` to the middle of `to` along a shallow arc. */
  function fly(from: HTMLElement, to: HTMLElement, cell: string, o: { ms: number; lift: number; size: number; delay?: number }) {
    const layer = fx.getBoundingClientRect();
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    const x = (r: DOMRect) => r.left + r.width / 2 - layer.left - o.size / 2;
    const y = (r: DOMRect) => r.top + r.height / 2 - layer.top - o.size / 2;
    const el = document.createElement("i");
    el.className = cx(ex.cell, cell);
    el.style.width = el.style.height = `${o.size}px`;
    fx.append(el);
    const frames = Array.from({ length: 11 }, (_, i) => {
      const t = i / 10;
      const e = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2;
      const px = x(a) + (x(b) - x(a)) * e;
      const py = y(a) + (y(b) - y(a)) * e - Math.sin(Math.PI * t) * o.lift;
      return { transform: `translate(${px}px, ${py}px) scale(${1 + (b.width / o.size - 1) * t * t})` };
    });
    play(el, frames, { duration: o.ms, delay: o.delay, fill: "both" }, () => el.remove());
  }

  function reset() {
    cancelMotion();
    for (const L of lanes) {
      L.done = false;
      L.res.textContent = "";
      L.res.className = s.res;
      L.slot.className = s.slot;
    }
    map.clear();
  }

  /** Draws the round at `t` ms on the axis. With `moving`, each answer flies from its lane to its vote. */
  function draw(t: number, moving: boolean) {
    for (const L of lanes) {
      const l = round.lanes[L.id];
      L.cells.forEach((cell, i) => {
        const c = cellClass(l, i, t);
        if (L.drawn[i] !== c) cell.className = L.drawn[i] = c;
      });
      if (L.done) continue;
      if (t < endOf(l)) {
        L.res.textContent = t > 0 ? `${Math.round(t)} ms` : "";
        continue;
      }
      L.done = true;
      const bad = failed(l);
      L.res.textContent = l.timedOut ? "timed out" : l.status ? `HTTP ${l.status}` : `${l.total} ms`;
      L.res.className = cx(s.res, s.done, bad && s.bad);
      if (moving) {
        const tip = L.cells[Math.max(0, L.drawn.findLastIndex((c) => c !== ex.cell))];
        fly(tip, L.slot.querySelector("b")!, bad ? ex.fail : ex.ok, { ms: 420, lift: 26, size: 12 });
      }
      L.slot.className = cx(s.slot, moving && s.landing, bad ? s.fail : s.ok);
      map.pin(L.id, bad ? "bad" : "ok");
      if (l.status) map.pin("TGT", "bad");
    }
    const on = moving && t > 0 && t < lastEnd(round);
    head.classList.toggle(s.on, on);
    axis.classList.toggle(s.off, on);
    if (on) {
      head.style.transform = `translateX(${(t / AXIS) * 100}%)`;
      headMs.textContent = `${Math.round(t)} ms`;
    }
  }

  /** The verdict of the round as drawn. `note` says what follows from it. */
  function decide(note: string, addToPast: boolean, fresh: boolean) {
    decided = true;
    if (addToPast) past = [...past.slice(1), { id: past[past.length - 1].id + 1, verdict: round.verdict, fresh }];
    const patch: Partial<HeroView> = { off, verdict: round.verdict, text: round.text, note, counting: false, past };
    if (pressedAt && pressedAt !== round.verdict) patch.said = `${WORD[round.verdict]}. ${round.text} ${note}`;
    pressedAt = null;
    verdict = round.verdict;
    show(patch);
  }

  /** The three votes meet, and what they add up to drops into the strip and spreads over the map. */
  function celebrate() {
    const votes = lanes.map((L) => L.slot.querySelector<HTMLElement>("b")!);
    fly(votes[1], strip.querySelector<HTMLElement>("i:last-child")!, VERDICT_CELL[round.verdict], { ms: 620, lift: -26, size: 26, delay: 330 });
    const at = votes.map((v) => v.getBoundingClientRect().left);
    votes.forEach((v, i) => {
      const meet = `translateX(${at[1] - at[i]}px)`;
      play(
        v,
        [{ transform: "none" }, { transform: meet, offset: 0.42 }, { transform: `${meet} scale(1.12)`, offset: 0.55 }, { transform: "none" }],
        { duration: 760, easing: "cubic-bezier(0.65, 0, 0.35, 1)" },
      );
    });
    map.wave(round.verdict);
  }

  /** The visitor is on the console: the example must not flip a switch under their finger. */
  const held = () => panel.matches(":hover") || panel.contains(document.activeElement);

  function begin(now: number, pressed = false) {
    if (!manual && !held()) off = { ...ALL_ON, ...SCRIPT[step++ % SCRIPT.length] };
    round = makeRound(off, vary);
    timing = pressed ? PRESSED : { lead: LEAD, pace: PACE };
    decided = false;
    t0 = now;
    reset();
    draw(0, true);
    show({ off, counting: true });
  }

  function frame(now: number) {
    raf = requestAnimationFrame(frame);
    const end = lastEnd(round);
    const t = Math.min(end, Math.max(0, (now - t0 - timing.lead) / timing.pace));
    const since = now - t0 - timing.lead - end * timing.pace;
    draw(t, true);
    if (since >= SETTLE && !decided) {
      const counted = countRound(streak, round.verdict);
      streak = counted.streak;
      decide(counted.note, true, true);
      celebrate();
    }
    map.frame(round, t, now);
    if (since >= SETTLE + HOLD) begin(now);
  }

  /** The finished round for the switches as they are, with nothing moving. */
  function finish(addToPast: boolean) {
    round = makeRound(off);
    reset();
    const end = lastEnd(round);
    draw(end, false);
    map.frame(round, end, null);
    decide(singleRoundNote(round.verdict), addToPast, false);
  }

  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
    cancelMotion();
    map.settle();
  }

  return {
    start() {
      if (!revealed) map.reveal();
      revealed = true;
      begin(performance.now());
      raf = requestAnimationFrame(frame);
    },
    stop,
    still() {
      stop();
      streak = NO_STREAK;
      if (!manual) off = STILL;
      finish(past[past.length - 1].verdict !== makeRound(off).verdict);
    },
    press(plug) {
      manual = true;
      pressedAt ??= verdict;
      off = { ...off, [plug]: !off[plug] };
      if (raf) begin(performance.now(), true);
      else finish(true);
    },
    destroy() {
      map.destroy();
    },
  };
}
