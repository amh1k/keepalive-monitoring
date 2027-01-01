import { useState, type CSSProperties, type ReactNode } from "react";
import s from "./Bytes.module.css";

export type Field = {
  name: string;
  /** Written instead of the name where the field is narrow. */
  short?: string;
  bits: number;
  /** What it holds, as a person reads it: "443", "SYN". */
  value: string;
  /** What it is for. */
  note: ReactNode;
  color?: string;
};

type Piece = { field: number; from: number; span: number; row: number; first: boolean };

/** Cuts the fields into rows of 32 bits, as the standards draw them. */
export function layoutFields(fields: Field[]): Piece[] {
  const out: Piece[] = [];
  let bit = 0;
  fields.forEach((f, field) => {
    let left = f.bits;
    let first = true;
    while (left > 0) {
      const from = bit % 32;
      const span = Math.min(left, 32 - from);
      out.push({ field, from, span, row: Math.floor(bit / 32), first });
      bit += span;
      left -= span;
      first = false;
    }
  });
  return out;
}

type Props = {
  /** What the block is: "TCP segment, 20 bytes". */
  title: string;
  fields: Field[];
  /** The field explained at first. */
  first?: number;
  label: string;
  /** Lower rows, and the explanation beside the block where there is room: for a drawing with more above it. */
  compact?: boolean;
};

/** A header as it lies on the wire, four bytes to a row. Picking a field says what it holds and what it is for. */
export function Bytes({ title, fields, first = 0, label, compact }: Props) {
  const [sel, setSel] = useState(first);
  const pieces = layoutFields(fields);
  const shown = fields[sel] ?? fields[0]!;
  return (
    <div className={s.bytes} data-compact={compact || undefined}>
      <div className={s.title}>
        <span>{title}</span>
        <small>one row is 4 bytes</small>
      </div>
      <div className={s.grid} role="group" aria-label={label}>
        {pieces.map((p) => {
          const f = fields[p.field]!;
          const style = { gridColumn: `${p.from + 1} / span ${p.span}`, gridRow: p.row + 1, "--c": f.color ?? "var(--line-2)" } as CSSProperties;
          return p.first ? (
            <button key={`${p.field}-${p.row}`} type="button" aria-pressed={p.field === sel} aria-label={`${f.name}: ${f.value}`} style={style} onClick={() => setSel(p.field)}>
              <span>{p.span < 10 && f.short ? f.short : f.name}</span>
              {p.span >= 8 && <b>{f.value}</b>}
            </button>
          ) : (
            <i key={`${p.field}-${p.row}`} style={style} data-on={p.field === sel || undefined} onClick={() => setSel(p.field)} aria-hidden="true" />
          );
        })}
      </div>
      <p className={s.note} aria-live="polite">
        <b>{shown.name}</b> <code>{shown.value}</code> {shown.note}
      </p>
    </div>
  );
}
