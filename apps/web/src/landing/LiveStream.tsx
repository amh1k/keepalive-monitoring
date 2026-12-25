import { useRef } from "react";
import ex from "./exhibit.module.css";
import { cx, formatClock, makeClock, useExhibitMotion, type ExhibitMotion, type Clock } from "./motion";
import s from "./LiveStream.module.css";

type State = "up" | "deg" | "down";
const MONITORS = [
  { host: "shop.example.com", base: [182, 96, 243] },
  { host: "api.example.com", base: [176, 101, 238] },
  { host: "docs.example.com", base: [74, 61, 198] },
  { host: "hooks.example.com", base: [130, 88, 221] },
];
const WORD: Record<State, string> = { up: "Up", deg: "Degraded", down: "Down" };
const VERDICT_CLASS: Record<State, string | undefined> = { up: undefined, deg: s.deg, down: s.down };
/** A fixed pseudo-random wobble of ±8%, so latencies look alive but repeat. */
const jitter = (n: number, seed: number) => Math.round(n + (((seed * 9301 + 49297) % 233280) / 233280 - 0.5) * n * 0.16);

/** Rounds streaming in at the top, as the live page shows them. */
export function LiveStream() {
  const ref = useRef<HTMLDivElement>(null);
  useExhibitMotion(ref, createStreamMotion);
  return (
    <div className={ex.ex} ref={ref}>
      <div className={ex.head}>
        <span className={ex.title}>Live results</span>
        <span className={s.liveDot}>
          <i />
          Connected
        </span>
      </div>
      <p className={ex.vh}>A stream of example results. New rounds appear at the top as they finish.</p>
      <div aria-hidden="true">
        <div className={s.cols}>
          <span>Time</span>
          <span>Monitor</span>
          <span>Cities</span>
          <span className={s.names}>
            <i>Frankfurt</i>
            <i>Virginia</i>
            <i>Singapore</i>
          </span>
          <span>Verdict</span>
        </div>
        <div className={s.list}>
          <div className={s.inner} data-inner />
        </div>
      </div>
    </div>
  );
}

function el(tag: string, className?: string, text?: string) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

function createStreamMotion(root: HTMLElement): ExhibitMotion {
  const inner = root.querySelector<HTMLElement>("[data-inner]")!;
  const prev = new Map<number, State>();
  const clock: Clock = makeClock();
  let r = 0;

  function line(rr: number, fresh: boolean, when: Date) {
    const m = rr % 4;
    const k = Math.floor(rr / 4) % 12;
    const M = MONITORS[m];
    const state: State = m === 1 && k >= 3 && k <= 6 ? "deg" : m === 3 && k >= 8 && k <= 9 ? "down" : "up";
    const cells = state === "up" ? [ex.ok, ex.ok, ex.ok] : state === "deg" ? [ex.ok, ex.ok, ex.fail] : [ex.err, ex.err, ex.err];
    const was = prev.get(m);
    prev.set(m, state);

    const row = el("div", cx(s.line, fresh && s.new));
    row.append(el("span", s.time, formatClock(when)), el("span", s.host, M.host));
    const cellBox = el("span", s.cells);
    cellBox.append(...cells.map((c) => el("i", cx(ex.cell, c))));
    const lat = el("span", s.lat);
    lat.append(
      ...M.base.map((b, i) =>
        state === "down"
          ? el("span", s.bad, "503")
          : state === "deg" && i === 2
            ? el("span", s.bad, "failed")
            : el("span", undefined, String(jitter(b, rr * 3 + i))),
      ),
    );
    const verdict = el("span", cx(s.v, VERDICT_CLASS[state]), WORD[state]);
    if (was && was !== state) verdict.append(el("small", undefined, `was ${WORD[was]}`));
    row.append(cellBox, lat, verdict);
    return row;
  }

  function push(fresh: boolean, when = new Date()) {
    inner.prepend(line(r++, fresh, when));
    while (inner.children.length > 8) inner.lastElementChild!.remove();
  }

  function fill(n: number) {
    inner.replaceChildren();
    prev.clear();
    r = 0;
    for (let i = 0; i < n; i++) push(false, new Date(Date.now() - (n - 1 - i) * 3500));
  }

  function tick() {
    push(true);
    inner.classList.remove(s.slide);
    inner.classList.add(s.shift);
    void inner.offsetWidth;
    inner.classList.add(s.slide);
    inner.classList.remove(s.shift);
    clock.after(1400, tick);
  }

  return {
    start() {
      clock.clear();
      if (!inner.children.length) fill(7);
      clock.after(600, tick);
    },
    stop() {
      clock.clear();
    },
    still() {
      clock.clear();
      fill(15);
    },
  };
}
