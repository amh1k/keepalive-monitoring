import { useEffect, useRef, useState } from "react";
import type { VerdictName } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { VERDICT } from "./VerdictBadge";

export type Watched = { id: string; name: string; verdict: VerdictName | null | undefined };

/** Tells screen readers when a verdict changes: "Shop is Down. It was Up." The first verdict is not a change. */
export function VerdictAnnouncer({ monitors }: { monitors: Watched[] }) {
  const last = useRef(new Map<string, VerdictName>());
  const [text, setText] = useState("");
  useEffect(() => {
    const changes: string[] = [];
    for (const m of monitors) {
      if (!m.verdict || m.verdict === "UNKNOWN") continue;
      const was = last.current.get(m.id);
      last.current.set(m.id, m.verdict);
      if (was && was !== m.verdict) changes.push(`${m.name} is ${VERDICT[m.verdict]}. It was ${VERDICT[was]}.`);
    }
    if (changes.length) setText(changes.join(" "));
  }, [monitors]);
  return (
    <p className={ex.vh} aria-live="polite" data-testid="verdict-news">
      {text}
    </p>
  );
}
