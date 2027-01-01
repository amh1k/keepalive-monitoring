import { useState } from "react";
import { VERDICT } from "../../components/VerdictBadge";
import ex from "../../landing/exhibit.module.css";
import { cx } from "../../landing/motion";
import { decide } from "../rule";
import { counts } from "../words";
import { laneOf } from "../round";
import { Frame } from "./Frame";
import k from "./keepalive.module.css";
import { useSequence, type SceneProps } from "./scene";

type Cast = "passed" | "failed" | "no vote";
const NEXT: Record<Cast, Cast> = { passed: "failed", failed: "no vote", "no vote": "passed" };

/** Step 10: the votes, the line they must reach, and the verdict. Every vote can be changed to try the rule. */
export function Vote({ subject, city, moving, onDone }: SceneProps) {
  const { expectedRegions: codes, quorum } = subject.round;
  const real = codes.map((c): Cast => {
    const l = laneOf(subject, c);
    return !counts(l) ? "no vote" : l.state === "pass" ? "passed" : "failed";
  });
  const [votes, setVotes] = useState(real);
  /** The verdict is read out once the votes are being changed, and not while it plays. */
  const [used, setUsed] = useState(false);
  const seq = useSequence(codes.length + 1, { moving, ms: 700, onDone });
  const changed = votes.some((v, i) => v !== real[i]);
  const { verdict, reporting, failures } = decide(codes.length, quorum, votes.map((v) => ({ ok: v === "passed", eligible: v !== "no vote" })));
  const shown = seq.at > codes.length;
  return (
    <Frame claim={changed ? "Your votes, judged by the rule Keepalive uses" : "Pick a city to change its vote and try the rule"} onReplay={changed ? () => { setVotes(real); seq.pick(codes.length + 1); } : undefined}>
      <div className={k.ballot} role="group" aria-label="Votes" onFocus={() => setUsed(true)}>
        {codes.map((c, i) => {
          const v = votes[i]!;
          return (
            <button
              key={c}
              type="button"
              aria-label={`${city(c)}: ${v}. Change to ${NEXT[v]}`}
              onClick={() => {
                seq.pick(codes.length + 1);
                setVotes(votes.map((x, n) => (n === i ? NEXT[x] : x)));
              }}
            >
              <i className={cx(ex.cell, i < seq.at ? { passed: ex.ok, failed: ex.fail, "no vote": ex.none }[v] : ex.none)} />
              <b>{city(c)}</b>
              <span>{i < seq.at ? v : ""}</span>
            </button>
          );
        })}
      </div>
      <div className={k.tally} aria-hidden="true">
        <span>Failed votes</span>
        <div>
          {codes.map((c, i) => <i key={c} data-on={(shown && i < failures) || undefined} data-line={i === quorum - 1 || undefined} />)}
        </div>
        <small>{quorum} {quorum === 1 ? "makes" : "make"} it Down</small>
      </div>
      <div className={k.verdict} aria-live={used ? "polite" : undefined}>
        <strong data-verdict={verdict}>{shown ? VERDICT[verdict] : ""}</strong>
        <p>
          {!shown
            ? ""
            : verdict === "UNKNOWN"
              ? `${reporting === 0 ? "No city" : "Only one city"} has a vote. At least ${Math.min(2, codes.length)} are needed to decide, so the round changes nothing.`
              : verdict === "UP"
                ? "No failed vote."
                : verdict === "DEGRADED"
                  ? `${failures} failed, ${quorum} are needed for Down. The round is shown as Degraded and sends no alert.`
                  : `${failures} failed, which reaches the ${quorum} needed for Down.`}
        </p>
      </div>
    </Frame>
  );
}
