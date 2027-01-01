import { useMemo, useState } from "react";
import { Link } from "react-router";
import { usePageTitle } from "../app/usePageTitle";
import { useCityName } from "../components/regions";
import { BreakBand, BreakStep } from "../follow/Breaker";
import { BREAKS, simulate, type Scenario } from "../follow/breaks";
import { Follow, roundTitle } from "../follow/Follow";
import { SAMPLE } from "../follow/sample";
import { usePlace } from "../follow/usePlace";
import controls from "../styles/controls.module.css";
import s from "./HowACheckWorks.module.css";

/** The standards behind the drawings. */
const SOURCES: [string, string, string][] = [
  ["RFC 1034", "how DNS is organised", "https://www.rfc-editor.org/rfc/rfc1034"],
  ["RFC 791", "the IP packet", "https://www.rfc-editor.org/rfc/rfc791"],
  ["RFC 9293", "TCP", "https://www.rfc-editor.org/rfc/rfc9293"],
  ["RFC 9846", "TLS 1.3", "https://www.rfc-editor.org/rfc/rfc9846"],
  ["RFC 9110", "what HTTP messages mean", "https://www.rfc-editor.org/rfc/rfc9110"],
  ["RFC 9113", "HTTP/2", "https://www.rfc-editor.org/rfc/rfc9113"],
];

const CODES = SAMPLE.round.expectedRegions;

/** What is broken, from the page's address: ?break=closed-port&in=fra&nth=2. */
function scenarioFrom(p: URLSearchParams): Scenario | null {
  const b = BREAKS.find((x) => x.id === p.get("break"));
  if (!b) return null;
  const only = p.get("in");
  return { id: b.id, where: only && CODES.includes(only) ? [only] : CODES, earlier: p.get("nth") === "2" ? 1 : 0 };
}

/** The player, with what is broken in the page's address too. */
function Example({ params, first, put, onPlace }: Omit<ReturnType<typeof usePlace>, "visit">) {
  const city = useCityName();
  const [scenario, setScenario] = useState(() => scenarioFrom(params));
  const subject = useMemo(() => (scenario ? simulate(SAMPLE, scenario) : SAMPLE), [scenario]);
  const onBreak = (sc: Scenario | null) => {
    setScenario(sc);
    put({ break: sc?.id ?? null, in: sc?.where.length === 1 ? sc.where[0]! : null, nth: sc && sc.earlier > 0 ? "2" : null });
  };
  const breaker = { scenario, codes: CODES, city, onChange: onBreak };
  return (
    <Follow
      subject={subject}
      scenario={scenario}
      step={first.step}
      region={first.region}
      onPlace={onPlace}
      title={roundTitle(SAMPLE)}
      meta={scenario ? "An example made from this real round" : "A real round, recorded in production"}
      banner={<BreakBand {...breaker} />}
      controls={(step, go) => <BreakStep {...breaker} step={step} go={go} />}
    />
  );
}

/** The public page: one real round of the demo, from its due time to its verdict, with every step opened up. */
export function HowACheckWorks() {
  usePageTitle("How a check works");
  const { visit, ...place } = usePlace();
  return (
    <div className={s.page}>
      <header className={s.intro}>
        <h1>How a check works</h1>
        <p>
          On 25 December 2026, Keepalive requested its demo site from Frankfurt, Virginia and Singapore. All three had their
          answer in less than a second. Here is that second, step by step: how a name becomes an address, how a connection
          opens and is encrypted, and how three answers become one verdict.
        </p>
      </header>
      <Example key={visit} {...place} />

      <div className={s.after}>
        <section>
          <h2>What is measured here, and what is not</h2>
          <ul>
            <li>The round is real. Its times come from our database, in whole milliseconds, rounded down.</li>
            <li>The drawings explain how the protocols work. They are not recordings of this round's packets, which are not stored.</li>
            <li>The address of the demo site isn't shown. The drawings use kalive.dev and the page / as an example.</li>
            <li>"Break it" works out an example in your browser, with the rules Keepalive uses. It sends nothing.</li>
            <li>A probe's clock and our server's clock differ, so their times are never subtracted from each other.</li>
          </ul>
        </section>
        <section>
          <h2>Where to read more</h2>
          <ul>
            {SOURCES.map(([name, about, href]) => (
              <li key={href}>
                <a href={href}>{name}</a>, {about}
              </li>
            ))}
          </ul>
        </section>
        <section className={s.own}>
          <h2>Follow a check of your own site</h2>
          <p>Each finished round of your monitors opens in the same view, from the monitor's page. Rounds are kept for 30 days.</p>
          <Link to="/#try" className={`${controls.btn} ${controls.primary}`}>
            Check a URL
          </Link>
        </section>
      </div>
    </div>
  );
}

export default HowACheckWorks;
