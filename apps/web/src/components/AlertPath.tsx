import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import s from "./AlertPath.module.css";
import {
  channelColor, createDirector, measure, roundColor,
  type Director, type PathChannel, type PathIncident, type PathModel, type PathRound, type Wires,
} from "./alertPathDirector";

export type { PathChannel, PathIncident, PathModel, PathRound };

export type AlertPathProps = PathModel & {
  /** What to say in place of the channels when there are none. */
  empty?: ReactNode;
  /** Where on the page Acknowledge was pressed: a square flies from there to the incident. */
  pressedAt?: { x: number; y: number } | null;
};

const TITLE: Record<PathIncident["status"], string> = {
  none: "No incident", open: "Incident open", acknowledged: "Acknowledged", resolved: "Recovered",
};
const INCIDENT: Record<PathIncident["status"], string | undefined> = {
  none: undefined, open: s.open, acknowledged: cx(s.open, s.ack), resolved: cx(s.open, s.done),
};
const ROUND: Record<PathRound["look"], string | undefined> = { none: ex.none, fail: ex.fail, deg: ex.deg, ok: ex.ok };
const CHANNEL: Record<PathChannel["status"], string | undefined> = {
  idle: ex.none, waiting: ex.none, sending: ex.wait, delivered: s.sent, failed: ex.fail,
};

const canAnimate = () => typeof Element.prototype.animate === "function";

/** A word that rolls when it changes. The old one is drawn by CSS, so only the current one is in the page's text. */
function Roll({ text, still }: { text: string; still: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const was = useRef(text);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || was.current === text) return;
    el.dataset.was = was.current;
    was.current = text;
    if (still || document.hidden || !canAnimate()) return;
    const old = el.animate([{ opacity: 1 }, { opacity: 1, transform: "translateY(-110%)" }], { duration: 300, easing: "cubic-bezier(0.65, 0, 0.35, 1)", pseudoElement: "::before" });
    const now = el.firstElementChild!.animate([{ transform: "translateY(110%)" }, { transform: "none" }], { duration: 460, delay: 80, fill: "backwards", easing: "cubic-bezier(0.16, 1, 0.3, 1)" });
    return () => {
      old.cancel();
      now.cancel();
    };
  }, [text, still]);
  return (
    <span className={s.roll} ref={ref}>
      <span>{text}</span>
    </span>
  );
}

const line = (pts: [number, number][]) => `M${pts.map((p) => p.map((v) => Math.round(v) + 0.5).join(" ")).join("L")}`;

function Wire({ kind, points, color }: { kind: keyof Wires; points: [number, number][]; color: string }) {
  const d = line(points);
  return (
    <>
      <path className={s.w0} d={d} />
      <path data-wire={kind} d={d} style={color ? { stroke: color } : { visibility: "hidden" }} />
    </>
  );
}

/** What a change is worth saying: the incident's new state, and each message that arrived or failed. */
function newsOf(was: PathModel, now: PathModel): string {
  const parts: string[] = [];
  if (was.incident.status !== now.incident.status) parts.push(`${TITLE[now.incident.status]}.`);
  for (const c of now.channels) {
    const p = was.channels.find((x) => x.id === c.id);
    if ((c.status === "delivered" || c.status === "failed") && (p?.status !== c.status || p.message !== c.message)) parts.push(`${c.name}: ${c.label}.`);
  }
  return parts.join(" ");
}

/**
 * The way an alert takes: the rounds that decided it, the incident, and each channel's message, joined by wires.
 * It shows its props. When they change, the change plays along the wires in the order it happened; the first render,
 * paused motion, a hidden page and a path that is off screen show the current state at once.
 */
export function AlertPath({ id, rounds, incident, channels, caption, ackFrom, empty, pressedAt = null }: AlertPathProps) {
  const { paused } = useMotion();
  const model: PathModel = { id, rounds, incident, channels, caption, ackFrom };
  const sig = JSON.stringify(model);
  const [shown, setShown] = useState(model);
  const [wires, setWires] = useState<Wires>({ rounds: [], channels: [] });
  const [news, setNews] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const director = useRef<Director | null>(null);
  director.current ??= createDirector(shown, setShown);
  const last = useRef({ sig, model });

  useLayoutEffect(() => {
    const d = director.current!;
    d.attach(box.current, layer.current);
    return () => d.stop();
  }, []);

  useLayoutEffect(() => {
    if (last.current.sig === sig) return;
    const was = last.current.model;
    last.current = { sig, model };
    const said = newsOf(was, model);
    if (said) setNews(said);
    const r = box.current!.getBoundingClientRect();
    const onScreen = r.bottom > 0 && r.top < window.innerHeight;
    director.current!.pressedAt(pressedAt && [pressedAt.x, pressedAt.y]);
    director.current!.update(model, !paused && !document.hidden && onScreen && canAnimate());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `sig` stands for the model
  }, [sig]);

  useEffect(() => {
    if (paused) {
      director.current!.settle();
      return;
    }
    const hide = () => {
      if (document.hidden) director.current!.settle();
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [paused]);

  // The wires follow the real boxes: after every change, and when anything is resized.
  const draw = useCallback(() => {
    // The browser can report one last resize after the path has left the page.
    if (!box.current) return;
    const next = measure(box.current);
    setWires((w) => (JSON.stringify(w) === JSON.stringify(next) ? w : next));
  }, []);
  useLayoutEffect(draw, [draw, shown]);
  useEffect(() => {
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(draw);
    [box.current!, ...box.current!.querySelectorAll("[data-box]")].forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  }, [draw]);

  const { status, text } = shown.incident;
  return (
    <div className={s.path} ref={box}>
      <svg className={s.wires} aria-hidden="true">
        {wires.rounds.map((w, i) => (
          <Wire key={`r${i}`} kind="rounds" points={w} color={roundColor(shown.rounds[i])} />
        ))}
        {wires.channels.map((w, i) => (
          <Wire key={`c${i}`} kind="channels" points={w} color={channelColor(shown.channels[i])} />
        ))}
      </svg>
      <ol className={s.rounds} data-box="" aria-label="Rounds">
        {shown.rounds.map((r, i) => (
          <li key={i} className={s.round} data-round={r.look}>
            <i className={cx(ex.cell, ROUND[r.look])} aria-hidden="true" />
            <div>
              <b>{r.label}</b>
              <small>{r.time}</small>
            </div>
          </li>
        ))}
      </ol>
      <div className={cx(s.inc, INCIDENT[status])} data-box="" data-incident={status} role="group" aria-label="Incident">
        <span className={s.strip} data-strip="" aria-hidden="true">
          <i />
        </span>
        <p className={s.title}>
          <Roll text={TITLE[status]} still={paused} />
        </p>
        <p className={s.text}>{text}</p>
      </div>
      <div className={s.channels} data-box="">
        {shown.channels.length === 0 ? (
          <p className={s.empty}>{empty}</p>
        ) : (
          <>
            {shown.caption && <p className={s.caption}>{shown.caption}</p>}
            <ul aria-label={shown.caption ?? "Channels"}>
              {shown.channels.map((c) => (
                <li
                  key={c.id}
                  aria-label={c.name}
                  data-channel={c.status}
                  className={cx(s.ch, c.status === "delivered" && s.ok, c.status === "failed" && s.bad)}
                >
                  <i className={cx(ex.cell, CHANNEL[c.status], c.status === "delivered" && c.recovered && s.back)} aria-hidden="true" />
                  <div>
                    <b title={c.name}>{c.name}</b>
                    <small>{c.type}</small>
                    {c.note && <small className={s.note}>{c.note}</small>}
                  </div>
                  <span className={s.st}>
                    <Roll text={c.label} still={paused} />
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <div ref={layer} className={s.layer} aria-hidden="true" />
      <p className={ex.vh} role="status">
        {news}
      </p>
    </div>
  );
}
