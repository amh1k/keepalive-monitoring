import { useState } from "react";
import { VERDICT } from "../../components/VerdictBadge";
import ex from "../../landing/exhibit.module.css";
import { cx } from "../../landing/motion";
import { countedRounds, countRound, type Counted, type Verdict } from "../rule";
import { Frame } from "./Frame";
import k from "./keepalive.module.css";
import { useSequence, type SceneProps } from "./scene";
import s from "./scene.module.css";

const LOOK: Record<Verdict, string | undefined> = { UP: ex.ok, DEGRADED: ex.deg, DOWN: ex.fail, UNKNOWN: ex.none };
const SLOTS = 12;

/** Step 11: rounds one after the other, the count of Down rounds, and the incident they open and resolve. */
export function Streak({ subject, moving, onDone }: SceneProps) {
  const { monitor, round } = subject;
  const cfg = { failureThreshold: monitor.failureThreshold, recoveryThreshold: monitor.recoveryThreshold };
  // All of them are counted, the last six are drawn.
  const given = countedRounds(round, cfg).slice(-6);
  const [more, setMore] = useState<Verdict[]>([]);
  const [used, setUsed] = useState(false);
  const seq = useSequence(given.length, { moving, ms: 650, onDone });
  const cells = more.reduce<Counted[]>((list, v) => {
    const { effect, ...after } = countRound(list.at(-1)?.after ?? { down: 0, up: 0, open: false }, cfg, v);
    return [...list, { v, open: after.open || effect === "resolve", effect, after }];
  }, given.slice(0, seq.at));
  const state = cells.at(-1)?.after ?? { down: 0, up: 0, open: false };
  const last = cells.at(-1);
  const shown = cells.slice(-SLOTS);
  const add = (v: Verdict) => {
    seq.pick(given.length);
    setMore((m) => [...m, v]);
  };
  const need = state.open ? cfg.recoveryThreshold : cfg.failureThreshold;
  const have = Math.min(need, state.open ? state.up : state.down);
  return (
    <Frame claim={more.length > 0 ? "Your rounds, counted by the rule Keepalive uses" : "Add rounds to try the rule"} onReplay={more.length > 0 ? () => setMore([]) : undefined}>
      <div className={k.tape} aria-hidden="true">
        {Array.from({ length: SLOTS }, (_, i) => {
          const c = shown[i];
          return (
            <span key={i} data-open={c?.open || undefined} data-effect={c?.effect ?? undefined}>
              <i className={cx(ex.cell, c ? LOOK[c.v] : undefined)} data-now={i === given.length - 1 - (cells.length - shown.length) || undefined} />
              <b />
            </span>
          );
        })}
      </div>
      <p className={k.tapeKey} aria-hidden="true"><span>One square is one round. The marked one is this round.</span><span>Line below: an incident is open.</span></p>
      <div className={k.adds} role="group" aria-label="Add a round" onFocus={() => setUsed(true)}>
        <span>Add a round</span>
        {(["DOWN", "DEGRADED", "UP", "UNKNOWN"] as Verdict[]).map((v) => (
          <button key={v} type="button" onClick={() => add(v)}>
            <i className={cx(ex.cell, LOOK[v])} aria-hidden="true" />
            {VERDICT[v]}
          </button>
        ))}
      </div>
      <div className={k.count} aria-live={used ? "polite" : undefined}>
        <div aria-hidden="true">{Array.from({ length: need }, (_, i) => <i key={i} data-on={i < have || undefined} data-good={state.open || undefined} />)}</div>
        <p>
          {state.open ? `${have} of ${need} rounds in a row that are not Down. Then the incident is resolved.` : `${have} of ${need} Down rounds in a row. Then an incident opens.`}{" "}
          <b>
            {last?.effect === "open" ? "This one opened it, and its alert is saved."
              : last?.effect === "resolve" ? "This one resolved the incident, and a recovery message is saved."
                : last?.v === "UNKNOWN" ? "An Unknown round changes no count."
                  : last?.v === "DEGRADED" && !state.open ? "Degraded isn't Down, so it starts the count again." : ""}
          </b>
        </p>
      </div>
      <p className={cx(s.explain, s.quiet)}>The numbers needed are this monitor's {subject.kind === "own" ? "settings as they are now" : "settings"}: {cfg.failureThreshold} to open, {cfg.recoveryThreshold} to resolve.</p>
    </Frame>
  );
}
