import { memo, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import type { Deploy, VerdictName } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import app from "./app.module.css";
import { DeployList, layoutMarkers, placeOnRounds, ROW_PX, TrackMarkers, useWidth } from "./DeployMarkers";
import { cellState, ms, roundText, scaleOf, segments, sum, type Answer, type CellState, type Round } from "./rounds";
import { formatDuration } from "./StatusCell";
import s from "./RoundTimeline.module.css";
import { utcWhen } from "./when";

const VERDICT_CELL: Record<VerdictName, string> = { UP: ex.ok!, DEGRADED: ex.deg!, DOWN: ex.fail!, UNKNOWN: ex.none! };
const PHASE: Record<string, string> = { dns: "--ph-dns", connect: "--ph-connect", tls: "--ph-tls", ttfb: "--ph-ttfb", rest: "--edge" };

/** The bar's phases from the bottom up, in the same colours as the round below. */
function fill(a: Answer): string {
  const segs = segments(a);
  const total = Math.max(sum(segs), 1);
  let at = 0;
  const stops = segs.map(({ phase, ms: n }) => {
    const from = at;
    at += (n / total) * 100;
    return `var(${PHASE[phase]}) ${from}% ${at}%`;
  });
  return stops.length > 0 ? `linear-gradient(to top, ${stops.join(", ")})` : "var(--ph-ttfb)";
}

type BarProps = { state: CellState; answer: Answer | undefined; top: number; isNew: boolean };

/** One city's answer in one round. It lands only if it arrived while the bar was on screen, or in a new round. */
const Bar = memo(function Bar({ state, answer, top, isNew }: BarProps) {
  const [first] = useState(state);
  const lands = state !== "wait" && state !== "out" && (isNew || first === "wait");
  const total = answer?.totalMs ?? 0;
  const style =
    state === "pass" && answer ? { height: `${Math.min(100, Math.max(4, (total / top) * 100))}%`, background: fill(answer) } : undefined;
  return (
    <i
      key={state}
      className={cx(s.bar, s[state], lands && s.lands)}
      style={style}
      data-state={state}
      data-cut={(state === "pass" && total > top) || undefined}
    />
  );
});

const VerdictCell = memo(function VerdictCell({ verdict, open, isNew }: { verdict: VerdictName | null; open: boolean; isNew: boolean }) {
  const state = verdict ?? (open ? "OPEN" : "NONE");
  const [first] = useState(state);
  const lands = verdict !== null && (isNew || first === "OPEN");
  return (
    <i
      key={state}
      className={cx(ex.cell, s.vcell, verdict ? VERDICT_CELL[verdict] : open ? ex.wait : ex.none, lands && s.pops)}
      data-verdict={state}
    />
  );
});

type Props = {
  rounds: Round[];
  /** How many places the line has. Rounds fill it from the right. */
  slots: number;
  index: number;
  following: boolean;
  missed: number;
  paused: boolean;
  regions: string[];
  city: (code: string) => string;
  isOpen(r: Round): boolean;
  goTo(t: number): void;
  follow(): void;
  trackRef(el: HTMLElement | null): void;
  deploys?: Deploy[] | undefined;
  intervalS: number;
};

/** The last rounds side by side: a bar per city, the verdict under them, and a marker to drag to any round. */
export function RoundTimeline({ rounds, slots, index, following, missed, paused, regions, city, isOpen, goTo, follow, trackRef, deploys = [], intervalS }: Props) {
  const still = useMotion().paused;
  const root = useRef<HTMLDivElement>(null);
  const range = useRef<HTMLInputElement>(null);
  const newest = rounds.at(-1)!.t;
  const [base] = useState(newest);
  const { top, cut } = scaleOf(rounds);
  const empty = slots - rounds.length;
  const selected = rounds[index]!;
  // The monitor's cities in their order, then cities that only earlier rounds asked.
  const codes = [...new Set([...regions, ...rounds.flatMap((r) => r.expected)])].filter((c) => rounds.some((r) => r.expected.includes(c)));

  // A new round pushes the line one place to the left.
  const before = useRef({ newest, following });
  useLayoutEffect(() => {
    const was = before.current;
    before.current = { newest, following };
    const added = rounds.filter((r) => r.t > was.newest).length;
    if (added === 0 || !was.following || !following || still || document.hidden) return;
    root.current?.querySelectorAll<HTMLElement>("[data-line]").forEach((el) => {
      el.animate?.([{ transform: `translateX(${(Math.min(added, 4) / slots) * 100}%)` }, { transform: "none" }], {
        duration: 520,
        easing: "cubic-bezier(0.65, 0, 0.35, 1)",
      });
    });
  }, [newest, following, still]);

  const go = (slot: number) => {
    const i = Math.min(rounds.length - 1, Math.max(0, slot - empty));
    if (i !== index) goTo(rounds[i]!.t);
  };

  // The pointer picks the bar under it. A finger only picks once it moves sideways or lifts, so scrolling the page past the line is safe.
  const drag = useRef<{ id: number; x: number; on: boolean } | null>(null);
  const goToPointer = (e: PointerEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width > 0) go(Math.floor(((e.clientX - box.left) / box.width) * slots));
  };
  const onDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    drag.current = { id: e.pointerId, x: e.clientX, on: e.pointerType !== "touch" };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.preventDefault();
    // The focus ring is for the keyboard; a key press brings it back.
    e.currentTarget.dataset.pointer = "";
    range.current?.focus({ preventScroll: true });
    if (drag.current.on) goToPointer(e);
  };
  const onMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (!d.on && Math.abs(e.clientX - d.x) > 4) d.on = true;
    if (d.on) goToPointer(e);
  };
  const onUp = (e: PointerEvent<HTMLElement>) => {
    if (drag.current?.id === e.pointerId) goToPointer(e);
    drag.current = null;
  };

  const says = (code: string) => {
    const a = selected.answers[code];
    const state = cellState(selected, code, isOpen(selected));
    if (state === "pass") return a?.totalMs != null ? ms(a.totalMs) : "passed";
    return { fail: "failed", wait: "asking", none: "no answer", out: "not asked" }[state];
  };

  const line = (children: (r: Round) => ReactNode) => (
    <div className={s.line} data-line>
      {empty > 0 && <span style={{ gridColumn: `span ${empty}` }} />}
      {rounds.map(children)}
    </div>
  );
  const first = rounds[0]!;

  const [box, width] = useWidth();
  const placed = deploys.flatMap((deploy) => {
    const place = placeOnRounds(rounds.map((r) => r.t), Date.parse(deploy.deployedAt), intervalS * 1000, following, empty > 0);
    return place === null ? [] : [{ deploy, x: ((empty + place) / slots) * width }];
  });
  const marks = layoutMarkers(placed, width);
  // The labels stand above the bars, on both sides of the grid.
  const above = marks.rows * ROW_PX;

  return (
    <div
      ref={root}
      className={s.timeline}
      style={{ "--n": slots } as CSSProperties}
      data-testid="round-timeline"
      data-rounds={rounds.length}
      data-still={still || undefined}
    >
      <div className={s.grid}>
        <div aria-hidden="true" style={above > 0 ? { paddingTop: above } : undefined}>
          {codes.map((code) => (
            <div key={code} className={s.label} data-testid={`track-label-${code}`}>
              <span>{city(code)}</span>
              <small data-state={cellState(selected, code, isOpen(selected))}>{says(code)}</small>
            </div>
          ))}
          <div className={s.verdictLabel}>Verdict</div>
        </div>
        <div
          className={s.over}
          ref={trackRef}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onKeyDown={(e) => delete e.currentTarget.dataset.pointer}
          onBlur={(e) => delete e.currentTarget.dataset.pointer}
          onPointerCancel={() => (drag.current = null)}
          data-testid="round-track"
        >
          <div aria-hidden="true" ref={box} style={above > 0 ? { paddingTop: above } : undefined}>
            {codes.map((code) => (
              <div key={code} className={s.band} data-testid={`track-${code}`}>
                {line((r) => (
                  <Bar key={r.t} state={cellState(r, code, isOpen(r))} answer={r.answers[code]} top={top} isNew={r.t > base} />
                ))}
              </div>
            ))}
            <div className={s.verdicts} data-testid="track-verdict">
              {line((r) => (
                <VerdictCell key={r.t} verdict={r.row?.verdict ?? null} open={isOpen(r)} isNew={r.t > base} />
              ))}
            </div>
            <div className={s.gaps}>
              {rounds.map((r, i) =>
                r.gapBefore ? <span key={r.t} style={{ left: `${((empty + i) / slots) * 100}%`, ...(above > 0 && { top: above }) }} title={`No rounds for ${formatDuration(r.gapBefore)}`} /> : null,
              )}
            </div>
            <TrackMarkers {...marks} width={width} />
          </div>
          <span className={s.play} style={{ ...(above > 0 && { top: above }), transform: `translateX(${((empty + index + 0.5) / slots) * 100}%)` }} aria-hidden="true" />
          <input
            ref={range}
            type="range"
            min={0}
            max={slots - 1}
            step={1}
            value={empty + index}
            onChange={(e) => go(Number(e.target.value))}
            aria-label="Round to look at"
            aria-valuetext={roundText(selected, isOpen(selected))}
          />
        </div>
      </div>
      <div className={s.times}>
        <span style={{ marginLeft: `${Math.min(empty / slots, 0.5) * 100}%` }}>{`from ${utcWhen(first.at)}`}</span>
        {rounds.length > 1 && <span>{`to ${utcWhen(new Date(newest).toISOString())}`}</span>}
      </div>
      <div className={s.status}>
        {following ? (
          <span>{paused ? "Checks are paused. This is the last round." : "Live. The marker moves to each new round."}</span>
        ) : (
          <>
            <button
              type="button"
              className={cx(app.btn, app.primary, app.sm)}
              onClick={() => {
                follow();
                range.current?.focus({ preventScroll: true });
              }}
            >
              {paused ? "Back to the last round" : "Back to live"}
            </button>
            <span>{missed > 0 ? `${missed} new ${missed === 1 ? "round" : "rounds"} since` : "New rounds don't move this view."}</span>
          </>
        )}
      </div>
      <p className={s.key}>
        {selected.gapBefore ? `No rounds ran for ${formatDuration(selected.gapBefore)} before this one. ` : ""}
        Taller is slower: a full-height bar is {cut ? "at least " : ""}
        {ms(top)}. Hatched means the check failed, a thin line means no answer.
      </p>
      {placed.length > 0 && (
        <div className={s.deploys}>
          <DeployList deploys={placed.map((p) => p.deploy)} />
        </div>
      )}
    </div>
  );
}
