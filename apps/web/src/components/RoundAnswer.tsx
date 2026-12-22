import { useLayoutEffect, useRef, useState } from "react";
import type { LatestResult, VerdictName } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import { PhaseWaterfall } from "./PhaseWaterfall";
import { useCityName } from "./regions";
import s from "./RoundAnswer.module.css";
import { cellState, explain, type CellState, type Round } from "./rounds";
import { VerdictBadge } from "./VerdictBadge";

const MOVE = "cubic-bezier(0.65, 0, 0.35, 1)";
const FLY_MS = 420;
const CELL: Partial<Record<CellState, string>> = { pass: ex.ok, fail: ex.fail };

/** A square travels from the end of a city's bar (`from` is its track) to its vote, on a shallow arc. */
function fly(box: HTMLElement, from: HTMLElement, to: HTMLElement, className: string): Animation | undefined {
  if (typeof box.animate !== "function") return;
  const o = box.getBoundingClientRect();
  const p = from.getBoundingClientRect();
  const q = to.getBoundingClientRect();
  if (!p.width || !q.width) return;
  const size = 12;
  const x0 = p.left + p.width * Number(from.dataset.end ?? 1) - o.left;
  const y0 = p.top + p.height / 2 - o.top;
  const x1 = q.left + q.width / 2 - o.left;
  const y1 = q.top + q.height / 2 - o.top;
  const square = document.createElement("i");
  square.className = className;
  square.setAttribute("aria-hidden", "true");
  box.append(square);
  const steps = 10;
  const frames = Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
    const x = x0 + (x1 - x0) * e - size / 2;
    const y = y0 + (y1 - y0) * e - size / 2 - Math.sin(Math.PI * t) * 26;
    return { transform: `translate(${x}px, ${y}px) scale(${1 + (q.width / size - 1) * t * t})` };
  });
  const a = square.animate(frames, { duration: FLY_MS, fill: "both" });
  const done = () => square.remove();
  a.finished.then(done, done);
  return a;
}

/** The answers of one round as votes. They fly in as they arrive, and move together when the verdict is decided. */
function useVoteMotion(round: Round | null, following: boolean, loading: boolean) {
  const still = useMotion().paused;
  const box = useRef<HTMLDivElement>(null);
  const running = useRef(new Set<Animation>());
  const answered = round ? Object.keys(round.answers).sort().join() : "";
  const verdict = round?.row?.verdict ?? null;
  const before = useRef({ t: round?.t ?? null, answered, verdict, following, loading });

  useLayoutEffect(() => {
    const was = before.current;
    before.current = { t: round?.t ?? null, answered, verdict, following, loading };
    if (!round || !following || !was.following || loading || was.loading || still || document.hidden || !box.current) return;
    if (round.t < (was.t ?? 0)) return;
    const root = box.current;
    const track = (a: Animation | undefined) => {
      if (!a) return;
      running.current.add(a);
      const off = () => running.current.delete(a);
      a.finished.then(off, off);
    };
    const had = was.t === round.t ? was.answered.split(",") : [];
    for (const code of Object.keys(round.answers).filter((c) => !had.includes(c))) {
      const state = cellState(round, code, false);
      const slot = root.querySelector<HTMLElement>(`[data-slot="${code}"]`);
      const tip = root.querySelector<HTMLElement>(`[data-testid="waterfall-${code}"] [data-track]`);
      if (slot && tip && CELL[state]) track(fly(root, tip, slot, cx(ex.cell, CELL[state], s.flying)));
    }
    if (verdict && was.verdict === null && was.t === round.t) {
      const slots = [...root.querySelectorAll<HTMLElement>("[data-slot]")];
      const middle = slots.length > 0 ? (slots[0]!.offsetLeft + slots.at(-1)!.offsetLeft) / 2 : 0;
      for (const el of slots) {
        const x = middle - el.offsetLeft;
        track(
          el.animate?.(
            [
              { transform: "none" },
              { transform: `translateX(${x}px)`, offset: 0.42 },
              { transform: `translateX(${x}px) scale(1.12)`, offset: 0.55 },
              { transform: "none" },
            ],
            { duration: 760, easing: MOVE },
          ),
        );
      }
    }
  }, [round, answered, verdict, following, loading, still]);

  useLayoutEffect(() => {
    const all = running.current;
    const stop = () => [...all].forEach((a) => a.finish());
    if (still) stop();
    return stop;
  }, [still]);
  return { box, still };
}

type Props = {
  round: Round | null;
  open: boolean;
  following: boolean;
  /** Closed rounds are still being loaded, so nothing can be said about the verdict. */
  loading: boolean;
  /** The verdict of the round before: it stays, dimmed, while a new round is being counted. */
  before: VerdictName | null;
  regions: string[];
  latest: LatestResult[];
  paused: boolean;
  followRedirects: boolean;
  failureThreshold: number;
  top: number;
};

/** One round in full: how long each city's request took, how it voted, and what the verdict means. */
export function RoundAnswer({ round, open, following, loading, before, regions, failureThreshold, paused, ...rest }: Props) {
  const city = useCityName();
  const { box, still } = useVoteMotion(round, following, loading);
  const codes = round?.expected ?? regions;
  const verdict = round?.row?.verdict ?? null;
  const counting = open && following && before !== null && !loading;
  return (
    <div ref={box} className={s.answer} data-still={still || undefined} data-testid="round-answer">
      <PhaseWaterfall round={round} open={open} following={following} regions={regions} paused={paused} {...rest} />
      <div className={s.vote}>
        <div className={s.slots} aria-hidden="true">
          {codes.map((code) => (
            <Slot key={code} code={code} t={round?.t ?? null} state={round ? cellState(round, code, open) : "wait"} following={following} />
          ))}
        </div>
        <div>
          <div className={s.word} data-counting={counting || undefined} aria-hidden={counting || undefined}>
            {verdict || counting ? (
              <VerdictBadge verdict={verdict ?? before} testId="round-word" />
            ) : (
              <span className={s.noWord} data-testid="round-word">
                No verdict yet
              </span>
            )}
          </div>
          <p className={s.means} data-testid="round-means">
            {!round
              ? paused
                ? "Nothing has been checked yet. Resume the monitor to start."
                : "The first round is on its way."
              : loading
                ? "Loading the verdict."
                : explain(round, open, city, failureThreshold)}
          </p>
        </div>
      </div>
    </div>
  );
}

/** A city's vote. An answer that arrives live waits for its square to fly over. */
function Slot({ code, t, state, following }: { code: string; t: number | null; state: CellState; following: boolean }) {
  const [seen, setSeen] = useState({ t, state, following, cast: false });
  if (t !== seen.t || state !== seen.state || following !== seen.following) {
    const arrived = following && seen.following && (t ?? 0) >= (seen.t ?? 0) && CELL[state] !== undefined && (t !== seen.t || seen.state === "wait");
    setSeen({ t, state, following, cast: arrived || (seen.cast && t === seen.t && state === seen.state) });
  }
  return (
    <span className={s.slot} data-slot={code} data-state={state}>
      <i key={`${seen.cast ? t : ""}${state}`} className={cx(ex.cell, CELL[state], seen.cast && s.cast)} />
    </span>
  );
}
