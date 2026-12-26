import { useLayoutEffect, useRef, useState } from "react";
import type { Tone } from "./mcpExamples";
import { cx } from "./motion";
import s from "./McpExchange.module.css";

export type Link = { line: number; phrase: number; tone: Tone };
type Wire = Link & { d: string };

/** Keeps wires from crossing: of those that go down, the lower one turns first; of those that go up, the upper one. */
function lanes(ends: { from: number; to: number }[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < ends.length; ) {
    const down = ends[i]!.to >= ends[i]!.from;
    let j = i;
    while (j < ends.length && ends[j]!.to >= ends[j]!.from === down) j++;
    for (let k = i; k < j; k++) out.push((down ? j - k : k - i + 1) / (j - i + 1));
    i = j;
  }
  return out;
}

/** The lines between the fields of the answer and the words written from them. Measured, so they follow any width. */
export function Wires({ links, shown }: { links: Link[]; shown: number }) {
  const svg = useRef<SVGSVGElement>(null);
  const [wires, setWires] = useState<Wire[]>([]);
  useLayoutEffect(() => {
    const el = svg.current?.parentElement;
    if (!el) return;
    const measure = () => {
      const box = el.getBoundingClientRect();
      const channel = el.querySelector("[data-channel]")?.getBoundingClientRect();
      // Narrow screens show the fields and the words together, without a channel between them.
      if (!channel || channel.width < 40) {
        setWires([]);
        return;
      }
      const ends = links.map((l) => {
        const text = el.querySelector(`[data-line="${l.line}"]`)!.getClientRects();
        const last = text[text.length - 1]!;
        const port = el.querySelector(`[data-port="${l.phrase}"]`)!.getBoundingClientRect();
        return {
          x: last.right - box.left + 8,
          from: Math.round(last.top + last.height / 2 - box.top) + 0.5,
          to: Math.round(port.top + port.height / 2 - box.top) + 0.5,
          end: port.left - box.left,
        };
      });
      const turn = lanes(ends);
      setWires(
        links.map((l, i) => {
          const { x, from, to, end } = ends[i]!;
          const at = Math.round(channel.left - box.left + 12 + turn[i]! * (channel.width - 24)) + 0.5;
          return { ...l, d: `M${x} ${from}H${at}V${to}H${end}` };
        }),
      );
    };
    measure();
    let gone = false;
    void document.fonts?.ready.then(() => !gone && measure());
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => {
      gone = true;
      ro?.disconnect();
    };
  }, [links]);
  return (
    <svg className={s.wires} ref={svg}>
      {wires.map((w, i) => {
        const on = w.phrase < shown;
        return (
          <g key={i} className={cx(s.wire, s[w.tone], on && s.live)}>
            <path d={w.d} pathLength={1} className={s.lead} />
            <path d={w.d} pathLength={1} className={s.pulse} />
          </g>
        );
      })}
    </svg>
  );
}
