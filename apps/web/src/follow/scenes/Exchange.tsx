import type { CSSProperties } from "react";
import { cx } from "../../landing/motion";
import s from "./Exchange.module.css";

export type Station = { id: string; name: string; sub?: string };
export type Message = {
  from: string;
  to: string;
  /** What is sent, a few words. */
  label: string;
  /** A colour token, e.g. "var(--ph-dns)". Grey when left out. */
  color?: string;
  /** Written at the edge of the first message of a round trip or of a part: "trip 1". */
  mark?: string;
  /** It never arrives: it stops halfway with a cross. */
  lost?: boolean;
  /** A refusal or an error. */
  bad?: boolean;
  /** Not readable by anyone on the way: the packet is drawn closed. */
  sealed?: boolean;
};

type Props = {
  stations: Station[];
  messages: Message[];
  /** How many have arrived. The next one is under way. */
  at: number;
  /** Whether the one under way moves. */
  auto: boolean;
  /** The one that is explained next to the drawing. */
  selected: number | null;
  onSelect(i: number): void;
  label: string;
};

/**
 * Who sends what to whom, in order, from top to bottom. Each message crosses as a block and leaves its line behind.
 * Every row is a button: picking one explains it.
 */
export function Exchange({ stations, messages, at, auto, selected, onSelect, label }: Props) {
  const x = (id: string) => ((stations.findIndex((t) => t.id === id) + 0.5) / stations.length) * 100;
  return (
    <div className={s.exchange} role="group" aria-label={label} style={{ "--n": stations.length } as CSSProperties}>
      <div className={s.stations}>
        {stations.map((t) => (
          <span key={t.id}>
            <b>{t.name}</b>
            {t.sub && <small>{t.sub}</small>}
          </span>
        ))}
      </div>
      <div className={s.rows}>
        {stations.map((t) => (
          <i key={t.id} className={s.life} style={{ left: `${x(t.id)}%` }} aria-hidden="true" />
        ))}
        {messages.map((m, i) => {
          const a = x(m.from);
          const b = x(m.to);
          const state = i < at ? "done" : i === at && auto ? "going" : "ahead";
          return (
            <button
              key={i}
              type="button"
              className={cx(s.row, m.bad && s.bad, m.lost && s.lost, m.sealed && s.sealed)}
              data-state={state}
              data-dir={b > a ? "right" : "left"}
              aria-pressed={selected === i}
              onClick={() => onSelect(i)}
              style={{ "--a": `${a}%`, "--b": `${m.lost ? (a + b) / 2 : b}%`, "--l": `${Math.min(a, b)}%`, "--w": `${Math.abs(b - a)}%`, "--c": m.bad ? "var(--alert)" : (m.color ?? "var(--muted)") } as CSSProperties}
            >
              <span className={s.text}>{m.label}</span>
              <i className={s.wire} aria-hidden="true" />
              <i className={s.packet} aria-hidden="true" />
              {m.mark && <small className={s.mark}>{m.mark}</small>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
