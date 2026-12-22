import { useRef } from "react";
import ex from "./exhibit.module.css";
import { cx, makeClock, useExhibitMotion, type ExhibitMotion } from "./motion";
import s from "./VoteTape.module.css";

/**
 * One night of rounds, looped. Singapore's own network fails again and again; rounds 112 to 116 are a real outage.
 * Two of Singapore's false alarms sit close on each side of the outage, so even the 15 columns of a 320 px phone
 * always show at least three alerts for Singapore alone when they show Keepalive's one.
 */
const L = 160;
const TICK = 450;
const STILL_POS = 118;
const SIN_FAILS = [4, 5, 13, 22, 23, 24, 36, 37, 48, 49, 50, 57, 68, 69, 81, 82, 83, 92, 93, 102, 103, 106, 107, 118, 119, 122, 123, 134, 135, 136, 147, 148];
const OUTAGE = [112, 113, 114, 115, 116];
const DATA = Array.from({ length: L }, (_, i) => {
  const o = OUTAGE.includes(i);
  return { FRA: o || i === 140, IAD: o || i === 64, SIN: o || SIN_FAILS.includes(i) };
});

const at = (i: number) => DATA[((i % L) + L) % L];
const fails = (i: number) => {
  const c = at(i);
  return Number(c.FRA) + Number(c.IAD) + Number(c.SIN);
};
const down = (i: number) => fails(i) >= 2;
/** A monitor in Singapore alone alerts after two failed rounds in a row; Keepalive after two rounds the majority called down. */
const sinAlert = (i: number) => at(i).SIN && at(i - 1).SIN && !at(i - 2).SIN;
const kaAlert = (i: number) => down(i) && down(i - 1) && !down(i - 2);

const OK = cx(ex.ok, s.dim);

type Row = { label: string; strong?: boolean; gap?: boolean; tick?: boolean; cls(i: number): string };
const ROWS: Row[] = [
  { label: "Frankfurt", cls: (i) => cx(ex.cell, at(i).FRA ? ex.fail : OK) },
  { label: "Virginia", cls: (i) => cx(ex.cell, at(i).IAD ? ex.fail : OK) },
  { label: "Singapore", cls: (i) => cx(ex.cell, at(i).SIN ? ex.fail : OK) },
  {
    label: "Verdict",
    strong: true,
    gap: true,
    cls: (i) => {
      const f = fails(i);
      return cx(ex.cell, f === 0 ? OK : f === 1 ? ex.deg : ex.fail);
    },
  },
  { label: "Singapore alone alerts", gap: true, tick: true, cls: (i) => cx(s.tick, sinAlert(i) && s.on, sinAlert(i) && s.alone) },
  { label: "Keepalive alerts", strong: true, tick: true, cls: (i) => cx(s.tick, kaAlert(i) && s.on) },
];

/** Three cities' votes scrolling by, the verdict they add up to, and how many alerts each approach would have sent. */
export function VoteTape() {
  const ref = useRef<HTMLDivElement>(null);
  useExhibitMotion(ref, createTapeMotion);
  return (
    <div className={cx(ex.ex, s.tape)} ref={ref}>
      <div className={ex.head}>
        <span className={ex.title}>One night at shop.example.com, sped up</span>
        <span className={cx(ex.meta, ex.hideSm)}>One column is one round</span>
      </div>
      <p className={ex.vh}>
        An example night of checks. Singapore fails on its own several times, and a monitor in Singapore alone sends an
        alert each time. Keepalive sends one, for the outage that all three cities saw.
      </p>
      <div className={ex.body} aria-hidden="true">
        <div className={s.rows}>
          {ROWS.map((r) => (
            <div key={r.label} className={cx(s.row, r.gap && s.gapTop)}>
              <span className={cx(s.label, r.strong && s.strong)}>{r.label}</span>
              <div className={s.track}>
                <div className={s.inner} data-row />
              </div>
            </div>
          ))}
        </div>
        <div className={s.axis}>
          <span>Earlier</span>
          <span>Now</span>
        </div>
      </div>
      <div className={s.foot}>
        <div className={s.count}>
          <span className={cx(s.n, s.hot, ex.tnum)} data-n="alone">
            0
          </span>
          <p>
            <strong>alerts from a monitor in Singapore alone</strong>
            <span>It can't tell a hiccup from an outage.</span>
          </p>
        </div>
        <div className={s.count}>
          <span className={cx(s.n, s.calm, ex.tnum)} data-n="ka">
            0
          </span>
          <p>
            <strong data-h="ka">alerts from Keepalive</strong>
            <span data-t="ka">It speaks only when most cities agree.</span>
          </p>
        </div>
      </div>
    </div>
  );
}

function createTapeMotion(root: HTMLElement): ExhibitMotion {
  const q = (sel: string) => root.querySelector<HTMLElement>(sel)!;
  const inners = Array.from(root.querySelectorAll<HTMLElement>("[data-row]"));
  const clock = makeClock();
  let n = 0;
  let pos = STILL_POS;
  let els: HTMLElement[][] = [];

  // One cell per column that fits, plus one hidden off each edge so the strip can slide.
  function build() {
    const width = inners[0].getBoundingClientRect().width;
    const cs = getComputedStyle(root);
    const step = (parseFloat(cs.getPropertyValue("--cw")) || 10) + (parseFloat(cs.getPropertyValue("--gap")) || 3);
    n = Math.max(10, Math.floor(width / step));
    els = inners.map((inner) => {
      inner.replaceChildren(...Array.from({ length: n + 2 }, () => document.createElement("i")));
      return Array.from(inner.children) as HTMLElement[];
    });
    paint();
  }

  // Cell k shows round pos - n + k - 1: cell 0 is hidden off the left edge, cell n + 1 is the newest.
  function paint() {
    ROWS.forEach((row, r) => {
      for (let k = 0; k < n + 2; k++) {
        const c = row.cls(pos - n + k - 1);
        if (els[r][k].className !== c) els[r][k].className = c;
      }
    });
    let a = 0;
    let b = 0;
    for (let k = 1; k <= n + 1; k++) {
      const i = pos - n + k - 1;
      if (sinAlert(i)) a++;
      if (kaAlert(i)) b++;
    }
    q('[data-n="alone"]').textContent = String(a);
    q('[data-n="ka"]').textContent = String(b);
    q('[data-h="ka"]').textContent = b === 1 ? "alert from Keepalive" : "alerts from Keepalive";
    q('[data-t="ka"]').textContent = b
      ? "For the real outage, when all three cities failed."
      : "It speaks only when most cities agree.";
  }

  // Each tick shifts the data by one column and slides the strip one step left, so the motion is continuous.
  function tick() {
    pos = (pos + 1) % L;
    paint();
    inners.forEach((el) => el.classList.remove(s.slide));
    void root.offsetWidth;
    inners.forEach((el) => {
      el.style.setProperty("--tick", `${TICK}ms`);
      el.classList.add(s.slide);
    });
    clock.after(TICK, tick);
  }

  let lastW = window.innerWidth;
  const resized = () => {
    if (window.innerWidth === lastW) return;
    lastW = window.innerWidth;
    build();
  };
  window.addEventListener("resize", resized);
  void document.fonts?.ready.then(build);

  return {
    start() {
      build();
      clock.after(300, tick);
    },
    stop() {
      clock.clear();
      inners.forEach((el) => el.classList.remove(s.slide));
    },
    still() {
      clock.clear();
      pos = STILL_POS;
      build();
    },
    destroy() {
      clock.clear();
      window.removeEventListener("resize", resized);
    },
  };
}
