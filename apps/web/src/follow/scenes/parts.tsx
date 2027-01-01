import type { CSSProperties, ReactNode } from "react";
import type { BreakId } from "../breaks";
import { breakOf } from "../breaks";
import s from "./parts.module.css";

/** One of a few choices, as square buttons in one frame. */
export function Choice<T extends string | number>({ label, options, value, onPick }: { label: string; options: [T, string][]; value: T; onPick(v: T): void }) {
  return (
    <div className={s.choice} role="group" aria-label={label}>
      {options.map(([id, name]) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onPick(id)}>
          {name}
        </button>
      ))}
    </div>
  );
}

/** What Keepalive records for a failure, with its class. */
export function Recorded({ id, children }: { id: BreakId; children: ReactNode }) {
  return <ErrorClass name={breakOf(id)?.errorClass ?? "UNKNOWN_ERROR"}>{children}</ErrorClass>;
}

export function ErrorClass({ name, children }: { name: string; children: ReactNode }) {
  return (
    <p className={s.recorded}>
      <i aria-hidden="true" />
      <span>
        <code>{name}</code> {children}
      </span>
    </p>
  );
}

// A fixed, uneven pattern, so the same text always gives the same cells.
const LEVEL = [1, 0.35, 0.7, 0.2, 0.9, 0.5, 0.28, 0.8, 0.42, 1, 0.6];

/** Text that can be closed: the same space filled with cells. */
export function Sealable({ text, closed }: { text: string; closed: boolean }) {
  return (
    <span className={s.sealable} data-closed={closed || undefined}>
      <span aria-hidden={closed || undefined}>{text}</span>
      {closed && (
        <span className={s.cells} aria-hidden="true">
          {Array.from({ length: Math.max(4, text.length * 2) }, (_, i) => (
            <i key={i} style={{ opacity: LEVEL[(i * 7 + text.length * 3 + text.charCodeAt(i % text.length)) % LEVEL.length] }} />
          ))}
        </span>
      )}
    </span>
  );
}

export type Leg = { from: number; to: number; t0: number; t1: number; color: string; label?: string };
export type Work = { rail: number; t0: number; t1: number; color: string };

type TraceProps = {
  rails: { name: string; sub?: string }[];
  /** The right edge of the time axis, in the unit of the legs. */
  max: number;
  legs: Leg[];
  works?: Work[];
  /** Pixels between two rails. */
  gap?: number;
  /** The check's time limit, drawn across all rails. */
  limit?: { t: number; label: string };
  /** How long the drawing takes to appear, or null to show it complete. */
  playMs: number | null;
  /** The time at which it is complete. */
  until: number;
  label: string;
};

/** Time runs to the right, distance downwards: what is sent is a slanted row of cells, work is a filled stretch. */
export function Trace({ rails, max, legs, works = [], gap = 80, limit, playMs, until, label }: TraceProps) {
  const left = (t: number) => `${(Math.min(t, max) / max) * 100}%`;
  const delay = (t: number): CSSProperties => (playMs === null ? {} : { animationDelay: `${(t / until) * playMs}ms` });
  return (
    <div className={s.trace} role="img" aria-label={label} data-play={playMs !== null || undefined} style={{ height: (rails.length - 1) * gap + 52 }}>
      {rails.map((r, i) => (
        <div key={r.name} className={s.rail} style={{ top: 24 + i * gap }}>
          <span>
            {r.name}
            {r.sub && <small>{r.sub}</small>}
          </span>
          <i />
        </div>
      ))}
      <div className={s.plot}>
        {works.map((w, i) => (
          <i key={`w${i}`} className={s.work} style={{ top: 24 + w.rail * gap - 7, left: left(w.t0), width: `${((Math.min(w.t1, max) - w.t0) / max) * 100}%`, "--c": w.color, ...delay(w.t0), ...(playMs === null ? {} : { animationDuration: `${((w.t1 - w.t0) / until) * playMs}ms` }) } as CSSProperties} />
        ))}
        {legs.map((l, i) => {
          const n = Math.floor((Math.abs(l.to - l.from) * gap) / 8);
          const y0 = 24 + l.from * gap;
          const down = l.to > l.from;
          return (
            <span key={`l${i}`}>
              {Array.from({ length: n + 1 }, (_, k) => {
                const t = l.t0 + ((l.t1 - l.t0) * k) / n;
                return <i key={k} className={s.step} style={{ top: y0 + ((l.to - l.from) * gap * k) / n - 3, left: left(t), "--c": l.color, ...delay(t) } as CSSProperties} />;
              })}
              {l.label && (
                <small className={s.legLabel} style={{ top: down ? y0 - 24 : y0 + 9, left: left(l.t0), ...delay(l.t0) }}>
                  {l.label}
                </small>
              )}
            </span>
          );
        })}
        {limit && (
          <span className={s.limit} style={{ left: left(limit.t), ...delay(limit.t) }}>
            <small>{limit.label}</small>
          </span>
        )}
      </div>
    </div>
  );
}
