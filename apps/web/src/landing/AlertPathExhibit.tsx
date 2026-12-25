import { useCallback, useRef, useState } from "react";
import { AlertPath, type PathChannel, type PathModel, type PathRound } from "../components/AlertPath";
import s from "./AlertPathExhibit.module.css";
import ex from "./exhibit.module.css";
import { makeClock, useExhibitMotion, type ExhibitMotion } from "./motion";

/** One moment of the example, and the sentence under it. */
type Moment = PathModel & { say: string };

const rounds = (kind: "bad" | "good", times: string[]): PathRound[] =>
  [`First ${kind === "bad" ? "failed" : kind} round`, "Second in a row"].map((label, i) => ({
    label,
    time: times[i] ?? "waiting",
    look: times[i] ? (kind === "bad" ? "fail" : "ok") : "none",
  }));

const CHANNELS = [
  { id: "discord", name: "#ops-alerts", type: "Discord", took: "delivered in 0.4 s" },
  { id: "slack", name: "Platform team", type: "Slack", took: "delivered in 0.6 s" },
  { id: "email", name: "On-call inbox", type: "Email", took: "sent in 1.1 s" },
  { id: "hook", name: "Incident bot", type: "Webhook", took: "delivered on try 2" },
];
const channels = (of: (c: (typeof CHANNELS)[number]) => Omit<PathChannel, "id" | "name" | "type">): PathChannel[] =>
  CHANNELS.map((c) => ({ id: c.id, name: c.name, type: c.type, ...of(c) }));

const SUMMARY = "Down in all 3 regions with HTTP_5XX. The server answers, but with 5xx errors: the application is failing.";
const BAD = ["03:12:00", "03:12:30"];

const quiet: Moment = {
  id: null,
  rounds: rounds("bad", []),
  incident: { status: "none", text: "An incident opens after two failed rounds in a row." },
  channels: channels(() => ({ status: "idle", label: "not needed" })),
  say: "No failed rounds.",
};
const once: Moment = {
  ...quiet,
  rounds: rounds("bad", BAD.slice(0, 1)),
  say: "One failed round. An incident opens if the next one fails too.",
};
const opened: Moment = {
  id: "example",
  rounds: rounds("bad", BAD),
  incident: { status: "open", text: SUMMARY },
  channels: channels(() => ({ status: "waiting", label: "queued", message: "down" })),
  say: "Two failed rounds in a row. An incident opens with the error.",
};
// The notifier's own rule: a 5xx answer is tried again after 5 s, then 30 s, up to 8 tries (apps/api/src/notifier/backoff.ts).
const refused: Moment = {
  ...opened,
  channels: channels((c) =>
    c.id === "hook"
      ? { status: "failed", label: "503, next try in 5 s", message: "down" }
      : { status: "delivered", label: c.took, message: "down" },
  ),
  say: "The webhook returned 503. Keepalive retries it after 5 seconds.",
};
const delivered: Moment = {
  ...opened,
  channels: channels((c) => ({ status: "delivered", label: c.took, message: "down" })),
  say: "All four channels have received the alert.",
};
const acknowledged: Moment = {
  ...delivered,
  incident: { status: "acknowledged", text: SUMMARY },
  ackFrom: "slack",
  say: "Someone acknowledged the incident from the Slack message.",
};
const recovered: Moment = {
  ...acknowledged,
  ackFrom: undefined,
  rounds: rounds("good", ["03:15:30", "03:16:00"]),
  incident: { status: "resolved", text: "Recovered after 3 min 30 s. It was failing with HTTP_5XX." },
  channels: channels(() => ({ status: "delivered", label: "recovery sent", message: "up", recovered: true })),
  say: "Two good rounds in a row. The incident is resolved and the same channels get a recovery message.",
};

/** When each moment starts. The path itself plays what lies between two of them. */
const SCRIPT: [number, Moment][] = [
  [0, quiet],
  [700, once],
  [2500, opened],
  [4500, { ...refused, say: "More failed rounds don't send more alerts." }],
  [6400, refused],
  [9000, { ...delivered, say: "5 seconds later, the webhook is tried again." }],
  [10_100, delivered],
  [11_900, acknowledged],
  [14_900, recovered],
];
const LOOP_MS = 19_900;

/** One example incident on its way to four channels, on a loop while it is on screen. */
export function AlertPathExhibit() {
  const ref = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState<Moment>(delivered);
  const create = useCallback((): ExhibitMotion => {
    const clock = makeClock();
    const loop = () => {
      clock.clear();
      for (const [ms, moment] of SCRIPT) clock.after(ms, () => setNow(moment));
      clock.after(LOOP_MS, loop);
    };
    return {
      start: loop,
      stop: () => clock.clear(),
      still() {
        clock.clear();
        setNow(delivered);
      },
    };
  }, []);
  useExhibitMotion(ref, create);
  const { say, ...path } = now;
  return (
    <div className={ex.ex} ref={ref}>
      <div className={ex.head}>
        <span className={ex.title}>Example alert</span>
        <span className={ex.meta}>Shop checkout</span>
      </div>
      <div className={s.path} aria-hidden="true">
        <AlertPath {...path} />
        <p className={s.foot}>{say}</p>
      </div>
      <p className={ex.vh}>
        Example: Shop checkout fails two rounds in a row, at 03:12:00 and 03:12:30. One incident opens, and Discord, Slack,
        email and a webhook each get one message. The webhook answers 503 the first time, so its message is sent again.
      </p>
    </div>
  );
}
