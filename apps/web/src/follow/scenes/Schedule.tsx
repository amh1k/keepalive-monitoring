import { useContext, useEffect, useRef, type CSSProperties } from "react";
import { cx } from "../../landing/motion";
import { formatSeconds, outerOf } from "../round";
import { Frame } from "./Frame";
import k from "./keepalive.module.css";
import { Held, type SceneProps } from "./scene";
import s from "./scene.module.css";

/** Runs a line across the drawing once, from 0 to 1, and calls `onDone`. Standing still it is at the end. */
function useSweep(ms: number, moving: boolean, onDone: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  const play = useRef(() => {});
  const held = useRef(false);
  held.current = useContext(Held);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0;
    const at = (v: number) => {
      el.style.setProperty("--k", String(v));
      el.querySelectorAll<HTMLElement>("[data-t]").forEach((c) => (c.dataset.hit = String(Number(c.dataset.t) <= v)));
      el.querySelectorAll<HTMLElement>("[data-leave]").forEach((c) => (c.dataset.left = String(Number(c.dataset.leave) <= v)));
    };
    play.current = () => {
      cancelAnimationFrame(raf);
      at(0);
      let run = 0;
      let last = performance.now();
      const frame = (now: number) => {
        if (!held.current) run += Math.max(0, now - last);
        last = now;
        at(Math.min(1, run / ms));
        if (run < ms) raf = requestAnimationFrame(frame);
        else done.current();
      };
      raf = requestAnimationFrame(frame);
    };
    if (moving) play.current();
    else {
      at(1);
      done.current();
    }
    return () => cancelAnimationFrame(raf);
  }, [ms, moving]);
  return [ref, () => play.current()] as const;
}

const DUE_SPAN = 300;
const ROWS: { every: number; offset: number; name: string }[] = [
  { every: 30, offset: 11, name: "Every 30 s" },
  { every: 60, offset: 47, name: "Every 60 s" },
  { every: 60, offset: 22, name: "Every 60 s" },
  { every: 120, offset: 64, name: "Every 2 min" },
  { every: 300, offset: 186, name: "Every 5 min" },
];
const everyText = (n: number) => (n < 120 ? `Every ${n} s` : n < 7200 ? `Every ${n / 60} min` : `Every ${n / 3600} h`);

/** Step 1: when monitors come due, over five minutes. */
export function Due({ subject, moving, onDone }: SceneProps) {
  const [ref, replay] = useSweep(8000, moving, onDone);
  const own = subject.monitor.intervalS;
  const rows = [{ every: own, offset: Math.min(own * 0.3, 140), name: everyText(own), own: true }, ...ROWS.filter((r) => r.every !== own || r.offset === 22).map((r) => ({ ...r, own: false }))].slice(0, 6);
  return (
    <Frame claim="How Keepalive plans checks. The positions are examples" onReplay={moving ? replay : undefined}>
      <div className={k.plan} ref={ref} style={{ "--k": 1 } as CSSProperties}>
        {rows.map((r, i) => (
          <div key={i} className={k.planRow} data-own={r.own || undefined}>
            <span>{r.own ? "This monitor" : "Another monitor"}<small>{r.name}</small></span>
            <div className={k.lane} aria-hidden="true">
              {Array.from({ length: Math.max(1, Math.ceil((DUE_SPAN - r.offset) / r.every)) }, (_, n) => r.offset + n * r.every)
                .filter((t) => t < DUE_SPAN)
                .map((t) => (
                  <i key={t} data-t={t / DUE_SPAN} style={{ left: `${(t / DUE_SPAN) * 100}%` }} />
                ))}
            </div>
          </div>
        ))}
        <span className={k.sweep} aria-hidden="true"><i /></span>
        <div className={cx(k.planRow, k.planAxis)} aria-hidden="true">
          <span />
          <div>{[0, 1, 2, 3, 4, 5].map((m) => <span key={m}>{m === 5 ? "5 min" : m}</span>)}</div>
        </div>
      </div>
      <p className={s.explain}>
        Each square is one due time. The starting point is calculated from the monitor's ID, so the checks of many monitors are spread out. Between two squares, a monitor has no other check due.
      </p>
    </Frame>
  );
}

const SPAN = 60;
const TICK = 20;
const WAITING = [3, 8, 14, 23, 26, 35, 38, 44, 51, 57];

/** Step 2: checks that have come due wait for the next 20-second mark and leave together. */
export function Batch({ subject, moving, onDone }: SceneProps) {
  const [ref, replay] = useSweep(9000, moving, onDone);
  const wait = outerOf(subject)?.wait ?? 0;
  // This round's own wait, when it is one that a batch explains.
  const own = wait > 0 && wait <= TICK * 1000 ? 40 - wait / 1000 : null;
  const all = [...WAITING.filter((t) => own === null || Math.abs(t - own) > 1.2).map((t) => ({ t, own: false })), ...(own === null ? [] : [{ t: own, own: true }])];
  const gate = (t: number) => Math.ceil(t / TICK) * TICK;
  return (
    <Frame claim="How Keepalive sends checks. Other monitors are examples" onReplay={moving ? replay : undefined}>
      <div className={cx(k.plan, k.batch)} ref={ref} style={{ "--k": 1 } as CSSProperties}>
        <div className={k.gates} aria-hidden="true">
          {all.map(({ t, own: mine }) => {
            const g = gate(t);
            const mates = all.filter((x) => gate(x.t) === g).sort((a, b) => a.t - b.t);
            return (
              <i
                key={t}
                data-t={t / SPAN}
                data-leave={g / SPAN}
                data-own={mine || undefined}
                style={{ "--due": `${(t / SPAN) * 100}%`, "--gate": `${(g / SPAN) * 100}%`, "--row": mates.findIndex((x) => x.t === t) } as CSSProperties}
              />
            );
          })}
          {[20, 40, 60].map((g) => (
            <b key={g} data-t={g / SPAN} style={{ left: `${(g / SPAN) * 100}%` }} />
          ))}
          <span className={k.sweep}><i /></span>
        </div>
        <div className={k.gateAxis} aria-hidden="true">
          {[0, 20, 40, 60].map((g) => <span key={g} style={{ left: `${(g / SPAN) * 100}%` }}>{g === 0 ? "0" : `${g} s`}</span>)}
        </div>
      </div>
      <p className={s.explain}>
        A square appears where a check comes due. At the next 20-second mark, all that are waiting leave together, up to 50 in one call to a city.{" "}
        {own !== null ? <>The <b>amber</b> one is this round. It waited {formatSeconds(wait)}.</> : "The first check of a new monitor doesn't wait: it is sent at once."}
      </p>
    </Frame>
  );
}

