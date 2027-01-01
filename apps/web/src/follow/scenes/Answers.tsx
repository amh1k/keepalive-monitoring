import { useState, type CSSProperties } from "react";
import { cx } from "../../landing/motion";
import { joinCities } from "../../components/regions";
import { formatSeconds, laneOf, outerOf } from "../round";
import { decide } from "../rule";
import { VERDICT } from "../../components/VerdictBadge";
import { Frame } from "./Frame";
import k from "./keepalive.module.css";
import { useSequence, type SceneProps } from "./scene";
import s from "./scene.module.css";

/** How long the scheduler waits for a call beyond its slowest check: Transit in services/scheduler. */
const TRANSIT_MS = 5000;

/** Step 9: when each answer arrived on our server's clock, and what would happen without one of them. */
export function Answers({ subject, lane, city, moving, onDone }: SceneProps) {
  const outer = outerOf(subject);
  const codes = subject.round.expectedRegions;
  const [tab, setTab] = useState<"round" | "silent">("round");
  const seq = useSequence(1, { moving, ms: 2600, onDone });
  if (!outer) return null;
  const silent = lane?.region ?? codes.at(-1)!;
  const gone = (c: string) => tab === "silent" && c === silent;
  const lanes = codes.map((c) => laneOf(subject, c));
  const arrived = (c: string) => outer.arrivals.find((a) => a.region === c)?.ms ?? null;
  const waits = subject.round.closeReason === "DEADLINE" || codes.some((c) => laneOf(subject, c).state === "none");
  const givesUp = subject.monitor.timeoutMs + TRANSIT_MS;
  const end = tab === "silent" ? givesUp : waits ? outer.deadline : Math.max(outer.window, ...outer.arrivals.map((a) => a.ms));
  const votes = lanes.filter((l) => l.result && !gone(l.region) && l.state !== "out").map((l) => ({ ok: l.state === "pass", eligible: !l.result!.late && !l.result!.probeUnhealthy }));
  const out = lanes.filter((l) => l.state === "out");
  const inTime = votes.filter((x) => x.eligible).length;
  const v = decide(codes.length, subject.round.quorum, votes);
  return (
    <Frame
      tabs={[["round", subject.kind === "example" ? "This example" : "This round"], ["silent", `Without ${city(silent)}`]]}
      tab={tab}
      onTab={(t) => { setTab(t); if (moving) seq.replay(); }}
      claim={tab === "silent" ? "An example: one answer taken away" : subject.kind === "example" ? "Worked out, not measured" : "Measured on Keepalive's clock"}
    >
      <div key={tab} className={k.arrive} data-moving={moving || undefined}>
        {codes.map((c) => {
          const ms = gone(c) ? null : arrived(c);
          const at = ms === null ? 100 : Math.min(100, (ms / end) * 100);
          return (
            <div key={c} className={k.planRow}>
              <span>{city(c)}<small>{ms === null ? "no answer" : formatSeconds(ms)}</small></span>
              <div className={k.lane} aria-hidden="true">
                <span className={cx(k.fly, ms === null && k.never)} style={{ "--to": `${at}%`, "--share": at / 100 } as CSSProperties} />
                {ms !== null && <i data-hit="true" className={k.landed} style={{ left: `${at}%`, "--share": at / 100 } as CSSProperties} />}
              </div>
            </div>
          );
        })}
        <div className={cx(k.planRow, k.planAxis)} aria-hidden="true">
          <span />
          <div><span>sent</span><span>{tab === "silent" ? `given up, ${formatSeconds(end)}` : waits ? `deadline, ${formatSeconds(end)}` : formatSeconds(end)}</span></div>
        </div>
      </div>
      <p className={s.explain}>
        {tab === "silent"
          ? `Keepalive waits up to ${formatSeconds(givesUp)} for this city: the check's limit of ${formatSeconds(subject.monitor.timeoutMs)}, and 5 s for the way. A slower check in the same call makes it longer. Then the round is judged on the ${inTime} ${inTime === 1 ? "answer that counts" : "answers that count"}: ${VERDICT[v.verdict]}. A missing answer has no vote. The deadline, ${formatSeconds(outer.deadline)} after sending, is a second limit, for the case that nothing at all is recorded for a city.`
          : waits
          ? `The round stays open until its deadline, ${formatSeconds(outer.deadline)} after it was sent, and is then judged on the ${inTime} ${inTime === 1 ? "answer that counts" : "answers that count"}: ${VERDICT[v.verdict]}. A late or missing answer is not a failed one. It has no vote.`
          : out.length > 0
          ? `The probe in ${joinCities(out.map((l) => city(l.region)))} could not be used, and Keepalive noted that. With the other answers the round was complete and was judged. A missing answer has no vote.`
          : `With the last answer the round is complete and is judged at once. The deadline, ${formatSeconds(outer.deadline)} after sending, was not needed.`}
      </p>
    </Frame>
  );
}
