import { useState } from "react";
import type { VerdictName } from "../api/types";
import { cx } from "../landing/motion";
import s from "./Verdict.module.css";

export const VERDICT: Record<VerdictName, string> = { UP: "Up", DEGRADED: "Degraded", DOWN: "Down", UNKNOWN: "Unknown" };

/** The verdict before the latest change this page has seen, or null when it hasn't changed. */
export function usePreviousVerdict(verdict: VerdictName | null | undefined): VerdictName | null {
  const now = verdict ?? null;
  const [seen, setSeen] = useState<{ now: VerdictName | null; was: VerdictName | null }>({ now, was: null });
  if (now !== null && now !== seen.now) {
    const next = { now, was: seen.now };
    setSeen(next);
    return next.was;
  }
  return seen.was;
}

type Props = { verdict: VerdictName | null | undefined; testId?: string; className?: string };

/**
 * The verdict as a word, or "No data" before the first closed round. When it changes, the old word rolls out
 * and the new one rolls in. The old word is drawn by CSS, so only the current one is ever in the page's text.
 */
export function VerdictBadge({ verdict, testId = "verdict-badge", className }: Props) {
  const v = verdict ?? null;
  const was = usePreviousVerdict(v);
  return (
    <span className={cx(s.word, className)} data-testid={testId} data-verdict={v ?? "NONE"}>
      <span key={v ?? "none"} className={cx(was && s.roll)} data-was={was ? VERDICT[was] : undefined}>
        <span>{v ? VERDICT[v] : "No data"}</span>
      </span>
    </span>
  );
}
