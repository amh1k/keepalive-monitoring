import { useRef } from "react";
import { features } from "../features";
import ex from "./exhibit.module.css";
import { cx, makeClock, useExhibitMotion, type ExhibitMotion } from "./motion";
import s from "./CertCountdown.module.css";

const DAYS = 90;
const WARN = 14;
const STILL_DAYS = 12;
const SOON = `Coming soon: a warning ${WARN} days before a certificate expires.`;
const WARNS = `Keepalive warns you ${WARN} days before a certificate expires, and again at 3 days and 1 day.`;
const dayFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

/**
 * A certificate's 90 days ticking down, turning red for the last 14, then renewed. While the warning is
 * switched off, the exhibit says "Coming soon" at every moment, and what happens today.
 */
export function CertCountdown() {
  const ref = useRef<HTMLDivElement>(null);
  useExhibitMotion(ref, createCertMotion);
  return (
    <div className={ex.ex} ref={ref}>
      <div className={ex.head}>
        <span className={ex.title}>Certificate expiry warning</span>
        {!features.certificates && (
          <span className={s.soon} data-soon>
            Coming soon
          </span>
        )}
      </div>
      <div className={ex.body}>
        <div className={s.top}>
          <span className={cx(s.n, ex.tnum)} data-days>
            {DAYS}
          </span>
          <p>
            days left, expires <span data-date />
          </p>
        </div>
        <div className={s.grid} aria-hidden="true">
          {Array.from({ length: DAYS }, (_, i) => (
            <i key={i} className={ex.cell} />
          ))}
        </div>
        <p className={s.msg} data-msg>
          <i className={cx(ex.cell, ex.none)} />
          <span>{features.certificates ? WARNS : SOON}</span>
        </p>
        <p className={s.today}>
          {features.certificates ? "An" : "For now, an"} expired certificate fails the check and is shown as the incident's cause.
        </p>
      </div>
    </div>
  );
}

function createCertMotion(root: HTMLElement): ExhibitMotion {
  const cells = Array.from(root.querySelectorAll<HTMLElement>(`.${s.grid} > i`));
  const n = root.querySelector<HTMLElement>("[data-days]")!;
  const date = root.querySelector<HTMLElement>("[data-date]")!;
  const msg = root.querySelector<HTMLElement>("[data-msg]")!;
  const [mark, text] = Array.from(msg.children) as HTMLElement[];
  const clock = makeClock();

  function paint(d: number, renewed = false) {
    const hot = d <= WARN;
    cells.forEach((c, i) => (c.className = i < d ? cx(ex.cell, hot ? ex.fail : ex.ok, !hot && s.dim) : ex.cell));
    n.textContent = String(d);
    n.classList.toggle(s.hot, hot);
    date.textContent = dayFmt.format(new Date(Date.now() + d * 864e5));
    msg.classList.toggle(s.hot, hot);
    mark.className = cx(ex.cell, renewed ? ex.ok : hot ? ex.fail : ex.none);
    text.textContent = renewed
      ? "Renewed. The countdown starts again."
      : features.certificates
        ? WARNS
        : hot
          ? `Coming soon: a warning once ${WARN} days are left.`
          : SOON;
  }

  function step(d: number) {
    paint(d);
    if (d > 9) clock.after(d > 22 ? 55 : 210, () => step(d - 1));
    else
      clock.after(3000, () => {
        paint(DAYS, true);
        clock.after(1800, () => step(DAYS - 1));
      });
  }

  return {
    start() {
      clock.clear();
      step(DAYS);
    },
    stop() {
      clock.clear();
    },
    still() {
      clock.clear();
      paint(STILL_DAYS);
    },
  };
}
