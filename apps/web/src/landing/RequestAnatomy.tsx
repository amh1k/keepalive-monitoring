import { useRef } from "react";
import ex from "./exhibit.module.css";
import type { RegionId } from "./heroData";
import { cx, makeClock, useExhibitMotion, type ExhibitMotion } from "./motion";
import s from "./RequestAnatomy.module.css";

type City = { id: RegionId; name: string; p: [number, number, number, number]; hot?: number; note: string };
const CITIES: City[] = [
  {
    id: "FRA",
    name: "Frankfurt",
    p: [12, 24, 41, 105],
    note: "Most of the 182 ms is your server preparing the page: 105 ms until the first byte. The network is quick.",
  },
  {
    id: "IAD",
    name: "Virginia",
    p: [8, 14, 27, 47],
    note: "Virginia is close to the server, so every step is quick: 96 ms from start to finish.",
  },
  {
    id: "SIN",
    name: "Singapore",
    p: [212, 61, 88, 73],
    hot: 0,
    note: "DNS took 212 ms, longer than the other three steps together. The server is fine; the name lookup in Singapore is slow.",
  },
];
const STEPS = ["DNS lookup", "Connect", "TLS handshake", "First byte"];
const MAX = 500;
const STILL: RegionId = "SIN";

/** One request split into its four steps, city by city, with a sentence saying what the numbers mean. */
export function RequestAnatomy() {
  const ref = useRef<HTMLDivElement>(null);
  useExhibitMotion(ref, createAnatomyMotion);
  return (
    <div className={cx(ex.ex, s.anatomy)} ref={ref}>
      <div className={ex.head}>
        <span className={ex.title}>One request to api.example.com</span>
        <div className={s.tabs} role="group" aria-label="City">
          {CITIES.map((c) => (
            <button key={c.id} type="button" data-city={c.id} aria-pressed={c.id === STILL}>
              {c.name}
            </button>
          ))}
        </div>
      </div>
      <div className={ex.body}>
        <div className={s.rows} aria-hidden="true">
          {[...STEPS, "Total"].map((name, i) => (
            <div key={name} className={cx(s.row, i === STEPS.length && s.total)} data-step={i}>
              <span className={s.name}>{name}</span>
              <div className={s.track}>
                <i className={s.bar} />
              </div>
              <span className={s.val} />
            </div>
          ))}
        </div>
        <div className={s.axis} aria-hidden="true">
          <span />
          <div>
            {[0, 100, 200, 300, 400].map((ms) => (
              <span key={ms}>{ms}</span>
            ))}
            <span>500 ms</span>
          </div>
          <span />
        </div>
        <p className={s.example}>Example times. The animation runs slower than a real request.</p>
        <p className={s.callout} data-note />
      </div>
    </div>
  );
}

function createAnatomyMotion(root: HTMLElement): ExhibitMotion {
  const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-city]"));
  const note = root.querySelector<HTMLElement>("[data-note]")!;
  const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-step]")).map((r) => ({
    bar: r.querySelector<HTMLElement>(`.${s.bar}`)!,
    val: r.querySelector<HTMLElement>(`.${s.val}`)!,
  }));
  const clock = makeClock();
  const city = (id: RegionId) => CITIES.find((c) => c.id === id)!;
  let cur: RegionId = "FRA";
  let auto = true;
  let running = false;

  function select(id: RegionId) {
    cur = id;
    tabs.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.city === id)));
  }

  // Steps before `upto` are complete; step `upto` is drawn at fraction k.
  function paint(id: RegionId, upto: number, k: number) {
    const d = city(id);
    let start = 0;
    d.p.forEach((ms, i) => {
      const R = rows[i];
      const frac = i < upto ? 1 : i === upto ? k : 0;
      R.bar.style.left = `${(start / MAX) * 100}%`;
      R.bar.style.width = `${((ms * frac) / MAX) * 100}%`;
      R.bar.classList.toggle(s.hot, d.hot === i);
      R.val.textContent = frac > 0 ? `${Math.round(ms * frac)} ms` : "";
      R.val.className = cx(s.val, frac === 1 && s.done, frac === 1 && d.hot === i && s.hot);
      start += ms;
    });
    const total = d.p.reduce((a, b) => a + b, 0);
    const T = rows[4];
    const tk = upto >= 4 ? 1 : 0;
    T.bar.style.width = `${((total * tk) / MAX) * 100}%`;
    T.val.textContent = tk ? `${total} ms` : "";
    T.val.className = cx(s.val, tk > 0 && s.done);
  }

  function showNote(id: RegionId) {
    note.textContent = city(id).note;
    note.classList.add(s.show);
  }

  function play(id: RegionId) {
    select(id);
    note.classList.remove(s.show);
    paint(id, 0, 0);
    const d = city(id);
    const phase = (i: number) => {
      if (i >= 4) {
        paint(id, 4, 1);
        showNote(id);
        if (auto) clock.after(4200, () => play(CITIES[(CITIES.indexOf(d) + 1) % CITIES.length].id));
        return;
      }
      const dur = Math.max(280, Math.min(1500, d.p[i] * 6));
      clock.tween(
        dur,
        (k) => paint(id, i, k),
        () => clock.after(120, () => phase(i + 1)),
      );
    };
    clock.after(350, () => phase(0));
  }

  function showStill(id: RegionId) {
    clock.clear();
    select(id);
    paint(id, 4, 1);
    showNote(id);
  }

  const onClick = (e: MouseEvent) => {
    const id = (e.currentTarget as HTMLButtonElement).dataset.city as RegionId;
    auto = false;
    clock.clear();
    if (running) play(id);
    else showStill(id);
  };
  tabs.forEach((b) => b.addEventListener("click", onClick));

  return {
    start() {
      running = true;
      auto = true;
      clock.clear();
      play(cur);
    },
    stop() {
      running = false;
      clock.clear();
    },
    still() {
      running = false;
      showStill(STILL);
    },
    destroy() {
      clock.clear();
      tabs.forEach((b) => b.removeEventListener("click", onClick));
    },
  };
}
