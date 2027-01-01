import { useState } from "react";
import { cx } from "../../landing/motion";
import { Frame } from "./Frame";
import k from "./keepalive.module.css";
import { useSequence, type SceneProps } from "./scene";
import s from "./scene.module.css";

type Case = "sent" | "stops";
const SAYS: Record<Case, string[]> = {
  sent: [
    "The round that completes the streak is judged.",
    "The incident and one alert for each of the monitor's active channels are written in one transaction: all of it is saved, or nothing.",
    "The notifier, a program of its own, looks for saved alerts every second, or at once after a signal from the evaluator. It claims the alert for 60 s.",
    "It sends the alert, then marks it delivered. If the channel can't be reached or has an error of its own, the alert is tried again after 5 s, then 30 s, and so on, up to 8 tries. If the channel refuses it, there is no second try.",
  ],
  stops: [
    "The round that completes the streak is judged.",
    "The incident and one alert for each of the monitor's active channels are written in one transaction.",
    "The notifier claims the alert for 60 s, and is stopped before it can send.",
    "When the 60 s are over, the alert is claimed again and sent. If the notifier had stopped just after sending, before it could mark it, the alert could arrive twice. Either way it is still saved.",
  ],
};

/** Step 12: the incident and its alerts saved together, and what happens when the sender stops. */
export function Alert({ moving, onDone }: SceneProps) {
  const [tab, setTab] = useState<Case>("sent");
  const seq = useSequence(4, { moving, ms: 2600, onDone });
  const at = Math.min(seq.at, 3);
  const stopped = tab === "stops" && at === 2;
  const sent = at >= 3;
  return (
    <Frame
      tabs={[["sent", "Saved, then sent"], ["stops", "The sender stops"]]}
      tab={tab}
      onTab={(t) => { setTab(t); if (moving) seq.replay(); }}
      claim="How Keepalive sends alerts"
    >
      <div className={k.outbox} data-at={at} data-moving={moving || undefined} aria-hidden="true">
        <div className={k.part}>
          <b>Evaluator</b>
          <small>judges the round</small>
          <i className={cx(k.block, k.down)} />
        </div>
        <i className={k.pipe} data-on={at >= 1 || undefined} />
        <div className={cx(k.part, k.db)} data-on={at >= 1 || undefined}>
          <b>Database</b>
          <small>one transaction</small>
          <span data-row>Incident<em>{at >= 1 ? "open" : ""}</em></span>
          <span data-row>Alert<em>{at < 1 ? "" : sent ? "delivered" : at >= 2 ? "claimed, 60 s" : "waiting"}</em></span>
        </div>
        <i className={k.pipe} data-on={at >= 2 || undefined} data-broken={stopped || undefined} />
        <div className={k.part} data-stopped={stopped || undefined}>
          <b>Notifier</b>
          <small>{stopped ? "stopped" : "sends alerts"}</small>
          <i className={cx(k.block, at >= 2 && !stopped && k.amber)} />
        </div>
        <i className={k.pipe} data-on={sent || undefined} />
        <div className={k.part}>
          <b>Your channel</b>
          <small>{sent ? "alert received" : "nothing yet"}</small>
          <i className={cx(k.block, sent && k.amber)} />
        </div>
      </div>
      <div className={k.stages} role="group" aria-label="Parts of sending an alert">
        {["Judge", "Save", tab === "stops" ? "Claim and stop" : "Claim", "Send"].map((n, i) => (
          <button key={n} type="button" aria-pressed={i === at} onClick={() => seq.pick(i)}>{n}</button>
        ))}
      </div>
      <p className={s.explain}>{SAYS[tab][at]}</p>
    </Frame>
  );
}
