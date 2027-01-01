import type { CSSProperties, RefObject } from "react";
import { failure, ms } from "../components/rounds";
import { VERDICT } from "../components/VerdictBadge";
import { cx } from "../landing/motion";
import { formatSeconds, type Lane, type Outer, paceText, type StepId, STEPS, type Subject, TIMED } from "./round";
import s from "./Scope.module.css";
import { STEP } from "./words";

type Props = {
  subject: Subject;
  lanes: Lane[];
  outer: Outer;
  step: StepId;
  /** The lanes show the stopwatch's position, not the finished round. */
  clock: boolean;
  pace: number;
  region: string;
  onRegion(code: string): void;
  city(code: string): string;
  /** The stopwatch writes --at on it, in percent of the lanes' width. */
  lanesRef: RefObject<HTMLDivElement | null>;
};

/** The end of the lanes' scale: the longest time from sending to receiving, rounded up. */
export function scaleEnd(lanes: Lane[]): number {
  const longest = Math.max(10, ...lanes.map((l) => Math.max(l.total, l.window ?? 0)));
  const unit = 10 ** Math.floor(Math.log10(longest));
  return ([1, 1.2, 1.5, 2, 3, 4, 5, 6, 8].find((k) => k * unit >= longest) ?? 10) * unit;
}

/** Where things stand on the seconds line, in percent. One scale for all of it, except a long wait, which is cut and says so. */
export function layoutOuter(o: Outer) {
  const room = 100;
  const window = Math.max(o.window, 1);
  const cut = o.wait > window * 1.5;
  const wait = cut ? 36 : (o.wait / (o.wait + window)) * room;
  const perMs = (room - wait) / window;
  return { cut, sent: wait, closed: room, perMs };
}

const at = (i: number, step: StepId) => i >= STEPS.indexOf(step);

/** Two clocks: our server's seconds on top, and the part between "sent" and "answers in" opened into the cities' milliseconds. */
export function Scope({ subject, lanes, outer, step, clock, pace, region, onRegion, city, lanesRef }: Props) {
  const { round } = subject;
  const i = STEPS.indexOf(step);
  const end = scaleEnd(lanes);
  const pos = layoutOuter(outer);
  const x = (n: number) => `${(n / end) * 100}%`;
  const opened = round.incident?.openedHere || round.incident?.resolvedHere;
  const timed = (TIMED as readonly string[]).includes(step);

  return (
    <div className={s.scope} data-timed={timed || undefined} data-clock={clock || undefined}>
      <div className={s.row}>
        <div className={s.label}>
          <b>The round</b>
          <span>Keepalive's clock</span>
        </div>
        <div className={s.outer} aria-hidden="true">
          <div className={cx(s.names, s.time)}>
            <span style={{ left: 0 }} data-on={i <= 1 || undefined}>
              {outer.wait === 0 ? "Due and sent" : "Due"}
            </span>
            {outer.wait > 0 && (
              <span style={{ left: `${pos.sent}%` }} data-on={step === "cities" || undefined}>
                Sent
              </span>
            )}
            <span className={s.end} style={{ left: `${pos.closed}%` }} data-on={step === "answers" || step === "vote" || undefined}>
              {round.verdict ? VERDICT[round.verdict] : "Open"}
            </span>
          </div>
          <div className={s.track}>
            <div className={s.time}>
            {outer.wait > 0 && (
              <span className={cx(s.wait, pos.cut && s.cut)} style={{ width: `${pos.sent}%` }} data-on={at(i, "batch") || undefined}>
                <em>{`${formatSeconds(outer.wait)} wait${pos.cut ? ", shortened" : ""}`}</em>
              </span>
            )}
            <span className={s.window} style={{ left: `${pos.sent}%`, width: `${pos.closed - pos.sent}%` }} data-on={at(i, "cities") || undefined}>
              <em>{formatSeconds(outer.window)}</em>
              {outer.arrivals.map((a) => (
                <i key={a.region} style={{ left: `${Math.min(100, (a.ms / Math.max(outer.window, 1)) * 100)}%` }} data-in={at(i, "answers") || undefined} />
              ))}
            </span>
            </div>
            <span className={s.later} data-step="streak" data-on={step === "streak" || undefined} data-reached={round.incident !== null || undefined}>
              {round.incident ? <>Incident<span>{opened ? (round.incident.openedHere ? " opened" : " resolved") : " open"}</span></> : "No incident"}
            </span>
            <span className={s.later} data-step="alert" data-on={step === "alert" || undefined} data-reached={round.alerts.length > 0 || undefined}>
              {round.alerts.length > 0 ? "Alert" : "No alert"}
            </span>
          </div>
        </div>
      </div>

      <div className={s.row} aria-hidden="true">
        <span />
        <div>
          {/* The line above ends at 72% of the width, and at all of it on a phone. */}
          {[0.72, 1].map((k) => (
            <svg key={k} className={cx(s.wedge, k === 1 && s.small)} viewBox="0 0 100 10" preserveAspectRatio="none">
              <path d={`M${pos.sent * k} 0L0 10H100L${pos.closed * k} 0Z`} />
              <path d={`M${pos.sent * k} 0L0 10M${pos.closed * k} 0L100 10`} />
            </svg>
          ))}
        </div>
      </div>

      <div className={s.lanes} ref={lanesRef} style={{ "--at": "100%" } as CSSProperties}>
        {lanes.map((l) => (
          <div key={l.region} className={s.row} data-lane={l.region} data-followed={l.region === region || undefined}>
            <button type="button" className={s.label} aria-pressed={l.region === region} onClick={() => onRegion(l.region)}>
              <b>{city(l.region)}</b>
              <span>{l.state === "none" ? "no answer" : l.state === "out" ? "no check" : l.state === "fail" ? failure(l.result!) : ms(l.total)}</span>
            </button>
            <div aria-hidden="true">
              <div className={s.bar}>
                {[s.ghost, s.lit].map((layer) => (
                  <div key={layer} className={layer}>
                    {l.segs.map((g) => (
                      <i
                        key={g.step}
                        className={cx(s.seg, s[g.step], g.failed && !(g.step === "request" && l.result?.ttfbMs != null) && s.broke)}
                        data-on={g.step === step || undefined}
                        data-tick={g.ms / end < 0.004 || undefined}
                        style={{ left: x(g.start), width: x(g.ms) }}
                      />
                    ))}
                    {l.other > 0 && <i className={s.other} style={{ left: x(l.total), width: x(l.other) }} />}
                  </div>
                ))}
                {l.failedAt && <b className={s.stop} style={{ left: x(l.total) }} />}
              </div>
              <div className={s.numbers}>
                {l.segs.map((g) => (
                  <span key={g.step} data-on={g.step === step || undefined} data-failed={g.failed || undefined}>
                    <i className={s[g.step]} />
                    {STEP[g.step].short} {ms(g.ms)}
                  </span>
                ))}
                {l.other > 0 && (
                  <span data-on={step === "answers" || undefined}>
                    <i className={s.otherKey} />
                    Travel and waiting {ms(l.other)}
                  </span>
                )}
              </div>
            </div>
          </div>
        ))}
        <span className={s.headWrap} aria-hidden="true">
          <i className={s.head} />
        </span>
      </div>
      <div className={s.row} aria-hidden="true">
        <span />
        <div className={s.axis}>
          <span>0</span>
          <span>{(end / 2).toLocaleString("en-US")}</span>
          <span>{ms(end)}</span>
        </div>
      </div>
      <p className={s.key}>
        Each city has its own stopwatch, started with its check. Part of "travel and waiting" came before that; how much isn't recorded. <b>The lanes play {paceText(pace)}.</b>
      </p>
    </div>
  );
}
