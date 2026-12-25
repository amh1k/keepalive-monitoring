import { useLayoutEffect, useRef, useState } from "react";
import { useAccuracy, type Accuracy } from "../api/accuracy";
import page from "../pages/Landing.module.css";
import ex from "./exhibit.module.css";
import { cx } from "./motion";
import s from "./AccuracyNumbers.module.css";

const MIN_OUTAGES = 20;
const MIN_SESSIONS = 5;
const DAY_MS = 86_400_000;

const count = new Intl.NumberFormat("en-GB");
const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** "34 s", "2 min 5 s". Rounded up, so a time never looks better than it was. */
function duration(ms: number): string {
  const sec = Math.ceil(ms / 1000);
  if (sec < 120) return `${sec} s`;
  return `${Math.floor(sec / 60)} min${sec % 60 ? ` ${sec % 60} s` : ""}`;
}

const outagesIn = (n: number, sessions: number) =>
  `${count.format(n)} ${n === 1 ? "outage" : "outages"} in ${count.format(sessions)} demo ${sessions === 1 ? "session" : "sessions"}`;

/** What is still missing: outages first, then sessions. */
const tooFew = (outages: number, sessions: number) =>
  outages < MIN_OUTAGES
    ? `Not enough demo runs yet (${outages} of ${MIN_OUTAGES}).`
    : `Not enough demo runs yet (${sessions} of ${MIN_SESSIONS} sessions).`;

function Row({ mark, name, note, n }: { mark: string; name: string; note: string; n: number }) {
  return (
    <div className={s.row}>
      <dt>
        <i className={cx(ex.cell, mark)} aria-hidden="true" />
        {name}
      </dt>
      <dd className={cx(s.n, ex.tnum)}>{count.format(n)}</dd>
      <dd className={s.note}>{note}</dd>
    </div>
  );
}

function Results({ data }: { data: Accuracy }) {
  const { outages, recovery } = data;
  const judged = outages.found + outages.missed;
  // Rows are kept for 90 days; until then the period is shorter.
  const young = data.since !== null && Date.now() - Date.parse(data.since) < 89 * DAY_MS;
  return (
    <div className={ex.ex}>
      <div className={ex.head}>
        <span className={ex.title}>On our demo site</span>
        <span className={ex.meta}>{young ? `since ${day.format(new Date(data.since!))}` : "last 90 days"}</span>
      </div>
      {!data.enough ? (
        <p className={s.few}>{tooFew(judged, data.sessions)}</p>
      ) : (
        <>
          <p className={s.sample}>{outagesIn(judged, data.sessions)}</p>
          <dl className={s.rows}>
            <Row mark={ex.ok} name="Outages found" note="An incident was opened." n={outages.found} />
            <Row mark={ex.fail} name="Outages missed" note="Lasted at least 5 minutes and no incident was opened." n={outages.missed} />
            <Row mark={ex.deg} name="One city failed, nothing sent" note="Only one city failed at a time and no incident was opened." n={data.heldBack} />
            <Row mark={ex.fail} name="False alerts" note="An incident was opened without an outage." n={data.falseAlerts} />
            <Row
              mark={ex.none}
              name="Outages not judged, last 30 days"
              note="Not counted above. They ended too soon, began during an earlier incident, or have no result because the demo ended or our checks were behind."
              n={outages.excluded}
            />
          </dl>
          {outages.medianMs !== null && outages.slowestMs !== null && (
            <p className={s.times}>
              Outages were typically found after {duration(outages.medianMs)}, the slowest after {duration(outages.slowestMs)}.
              {recovery.medianMs !== null &&
                ` The end of an outage was typically noticed after ${duration(recovery.medianMs)} (measured ${count.format(recovery.count)} ${recovery.count === 1 ? "time" : "times"}).`}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/**
 * The measured results, once they are there. Render it only while features.accuracy is on: it sends the request.
 * It appears while its place is still below the screen, so nothing a visitor is looking at moves.
 */
export function AccuracyNumbers() {
  const { data } = useAccuracy();
  const place = useRef<HTMLDivElement>(null);
  // Remembered from an earlier visit: part of the page from the start.
  const [shown, setShown] = useState(data !== undefined);
  const waiting = data !== undefined && !shown;

  useLayoutEffect(() => {
    if (!waiting) return;
    const show = () => {
      if (place.current && place.current.getBoundingClientRect().top >= window.innerHeight) setShown(true);
    };
    show();
    window.addEventListener("scroll", show, { passive: true });
    return () => window.removeEventListener("scroll", show);
  }, [waiting]);

  if (!data || !shown) return <div ref={place} />;
  return (
    <section className={page.sec} id="accuracy">
      <div className={`${page.wrap} ${page.split}`}>
        <div>
          <h2 className={page.display}>Measured on our demo site</h2>
          <p className={page.lede}>
            Visitors break our demo site on purpose, so we know when each outage began and ended. We compare that with what Keepalive reported.
          </p>
          <p className={s.limits}>
            Demo outages are planned and clean. Real ones are not. Demo checks run every 10 seconds after a click. A normal monitor needs up to 2 minutes more.
          </p>
        </div>
        <Results data={data} />
      </div>
    </section>
  );
}
