import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { api, ApiError } from "../api/client";
import { keys, useCreateMonitor } from "../api/queries";
import type { User } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { formMessage } from "../auth/messages";
import { startSession, useMe } from "../auth/session";
import { features } from "../features";
import { AccuracyNumbers } from "../landing/AccuracyNumbers";
import { readAddress } from "../landing/address";
import { AlertPathExhibit } from "../landing/AlertPathExhibit";
import { BotRequest } from "../landing/BotRequest";
import { CertCountdown } from "../landing/CertCountdown";
import { Hero } from "../landing/HeroRound";
import { KeywordScan } from "../landing/KeywordScan";
import { LiveStream } from "../landing/LiveStream";
import { McpSection } from "../landing/McpSection";
import { makeClock, useExhibitMotion, type ExhibitMotion } from "../landing/motion";
import { RequestAnatomy } from "../landing/RequestAnatomy";
import { VoteTape } from "../landing/VoteTape";
import controls from "../styles/controls.module.css";
import styles from "./Landing.module.css";

export type DemoState = "checking" | "up" | "down";

/**
 * Whether the live demo can be reached: GET /api/v2/regions (public, cheap) with a timeout.
 * A network error, a timeout or a 5xx means down (D29).
 */
export function useDemoAvailable(timeoutMs = 3000): DemoState {
  const [state, setState] = useState<DemoState>("checking");
  useEffect(() => {
    const ctrl = new AbortController();
    api("/api/v2/regions", { timeoutMs, signal: ctrl.signal }).then(
      () => setState("up"),
      (e: unknown) => {
        if (ctrl.signal.aborted) return;
        const down = !(e instanceof ApiError) || e.status === 0 || e.status >= 500;
        setState(down ? "down" : "up");
      },
    );
    return () => ctrl.abort();
  }, [timeoutMs]);
  return state;
}

type Source = "hero" | "cta";
type Action = "check" | "demo";
type Failure = { from: Source; message: string };

/**
 * The two ways in, both on the visitor's session or a new guest one: check an address (creates its monitor with the
 * API's defaults and opens it, where the first round lands), or open the dashboard with the break-it demo (D66).
 */
function useTryIt() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { mutateAsync: createMonitor } = useCreateMonitor();
  const [busy, setBusy] = useState<{ from: Source; action: Action } | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);

  const run = async (from: Source, action: Action, failed: string, work: (signIn: () => void) => Promise<string>) => {
    setBusy({ from, action });
    setFailure(null);
    let user: User | null = null;
    // Showing the guest banner pushes the page down, so the user goes into the cache only on the way out.
    const signIn = () => void (user && qc.setQueryData(keys.me, user));
    try {
      user = await startSession();
      await navigate(await work(signIn));
    } catch (e) {
      signIn();
      setFailure({ from, message: formMessage(e, failed) });
      setBusy(null);
    }
  };

  const check = (from: Source, typed: string) => {
    const address = readAddress(typed);
    if ("error" in address) {
      setFailure({ from, message: address.error });
      return;
    }
    void import("./MonitorPage").catch(() => {});
    void run(from, "check", "The check could not be started.", async (signIn) => {
      const { id } = await createMonitor({ type: "HTTP", ...address });
      signIn();
      return `/app/monitors/${id}`;
    });
  };
  const openDemo = (from: Source) =>
    void run(from, "demo", "The demo could not be opened.", async (signIn) => {
      signIn();
      return "/app";
    });
  return { busy, failure, clearFailure: () => setFailure(null), check, openDemo };
}

const PLACEHOLDER = "https://your-site.com";
const EXAMPLES = [
  "https://shop.example.com",
  "https://api.example.com/health",
  "https://my-portfolio.dev",
  "https://status.example.org",
];

/** Types example URLs into the field's placeholder while the field is empty and not focused. */
function createPlaceholderMotion(form: HTMLElement): ExhibitMotion {
  const input = form.querySelector("input")!;
  const clock = makeClock();
  let e = 0;
  const idle = () => document.activeElement !== input && !input.value;
  function typeOut(s: string, i: number) {
    if (!idle()) {
      clock.after(1500, () => typeOut(s, i));
      return;
    }
    input.placeholder = s.slice(0, i) || " ";
    if (i < s.length) clock.after(45, () => typeOut(s, i + 1));
    else clock.after(1700, () => erase(s, s.length));
  }
  function erase(s: string, i: number) {
    input.placeholder = s.slice(0, i) || " ";
    if (i > 0) clock.after(18, () => erase(s, i - 1));
    else clock.after(300, () => typeOut(EXAMPLES[++e % EXAMPLES.length], 1));
  }
  const rest = () => {
    clock.clear();
    input.placeholder = PLACEHOLDER;
  };
  return {
    start() {
      clock.clear();
      typeOut(EXAMPLES[e % EXAMPLES.length], 1);
    },
    stop: rest,
    still: rest,
  };
}

const noMotion = (): ExhibitMotion => ({ start() {}, stop() {}, still() {} });

type TryFormProps = {
  from: Source;
  /** The demo API is unreachable. */
  down: boolean;
  /** Members have no break-it demo. */
  offerDemo: boolean;
  tryIt: ReturnType<typeof useTryIt>;
  /** Type example URLs into the placeholder while the form is on screen. */
  animate?: boolean;
};

function TryForm({ from, down, offerDemo, tryIt, animate }: TryFormProps) {
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [target, setTarget] = useState("");
  useExhibitMotion(ref, animate ? createPlaceholderMotion : noMotion);
  const { busy } = tryIt;
  const failure = tryIt.failure?.from === from ? tryIt.failure : null;
  const checking = busy?.from === from && busy.action === "check";
  const opening = busy?.from === from && busy.action === "demo";
  // A refused address is the thing to change, so the field takes the focus.
  useEffect(() => {
    if (failure) input.current?.focus();
  }, [failure]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    tryIt.check(from, target);
  };
  return (
    <form onSubmit={submit} noValidate ref={ref}>
      <div className={controls.fieldRow}>
        <label className={styles.vh} htmlFor={id}>
          Website address
        </label>
        <input
          className={`${controls.url} ${styles.address}`}
          id={id}
          ref={input}
          type="url"
          inputMode="url"
          placeholder={PLACEHOLDER}
          autoComplete="url"
          value={target}
          readOnly={checking}
          aria-invalid={failure ? true : undefined}
          aria-describedby={failure ? `${id}-error` : undefined}
          onChange={(e) => {
            setTarget(e.target.value);
            if (failure) tryIt.clearFailure();
          }}
        />
        <button
          className={`${controls.btn} ${controls.primary} ${styles.check} ${checking ? styles.checking : ""}`}
          type="submit"
          disabled={down || busy !== null}
        >
          {checking && (
            <span className={styles.trio} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
          {checking ? "Checking from 3 cities" : "Check from 3 cities"}
        </button>
      </div>
      {failure && (
        <p className={styles.error} role="alert" id={`${id}-error`}>
          {failure.message}
        </p>
      )}
      {offerDemo && (
        <button type="button" className={styles.demo} disabled={down || busy !== null} onClick={() => tryIt.openDemo(from)}>
          {opening ? "Opening the demo…" : "Or try the demo: break our test site and see the alert"}
        </button>
      )}
    </form>
  );
}

export function Landing() {
  usePageTitle("Uptime monitoring from three cities");
  const demo = useDemoAvailable();
  const tryIt = useTryIt();
  const me = useMe();
  const { hash } = useLocation();
  const down = demo === "down";
  const form = { down, tryIt, offerDemo: me.data?.isGuest !== false };

  // Arriving from another page at /#vote: scroll to that section.
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash]);

  return (
    <div className={styles.page}>
      <Hero>
        <h1 className={styles.display}>Uptime monitoring from three cities</h1>
        <p className={styles.sub}>
          Keepalive requests your URL from Frankfurt, Virginia and Singapore every minute. If at least two of them fail twice in a row, it opens an incident and alerts you on Discord, Slack, email or a webhook.
        </p>
        <div className={styles.heroForm}>
          <TryForm from="hero" {...form} />
        </div>
        <p className={styles.hint}>
          You can try it without an account. Guest monitors are deleted 24 hours after your last visit, and the demo ends after 24 hours.
        </p>
        {down && (
          <p className={styles.notice} role="status">
            The live demo is temporarily unavailable.
          </p>
        )}
      </Hero>

      <section className={styles.sec} id="vote">
        <div className={styles.wrap}>
          <div className={styles.secHead}>
            <h2 className={styles.display}>When a site counts as down</h2>
            <p className={styles.lede}>
              All three cities check at the same time. We call that a round. If one city fails, the round is marked Degraded and no alert is sent. If two or three fail, the round is Down, and two Down rounds in a row open an incident.
            </p>
          </div>
          <div className={styles.secBody}>
            <VoteTape />
          </div>
        </div>
      </section>

      <section className={styles.sec} id="time">
        <div className={styles.wrap}>
          <div className={styles.secHead}>
            <h2 className={styles.display}>Timing for each step of a request</h2>
            <p className={styles.lede}>
              Each check records how long DNS, connect, TLS and the first byte took in each city. When a check fails, the alert includes the error, such as a DNS failure, an expired certificate or an HTTP 503.
              {features.followRound && (
                <>
                  {" "}
                  <Link to="/how-a-check-works?step=dns">Follow one real check through every step</Link>.
                </>
              )}
            </p>
          </div>
          <div className={`${styles.secBody} ${styles.grid3}`}>
            <RequestAnatomy />
            <div className={styles.stack}>
              <CertCountdown />
              <KeywordScan />
            </div>
          </div>
        </div>
      </section>

      <section className={styles.sec} id="alert">
        <div className={styles.wrap}>
          <div className={styles.secHead}>
            <h2 className={styles.display}>What happens when a site goes down</h2>
            <p className={styles.lede}>
              Each alert channel gets one message when the incident opens and one when it is resolved. If a message can't be delivered, Keepalive retries after 5 seconds, then 30, for up to 8 attempts in total.
            </p>
          </div>
          <div className={styles.secBody}>
            <AlertPathExhibit />
          </div>
        </div>
      </section>

      <section className={styles.sec} id="live">
        <div className={`${styles.wrap} ${styles.split}`}>
          <div>
            <h2 className={styles.display}>Live results</h2>
            <p className={styles.lede}>
              A monitor's page updates as each city finishes its check, without a refresh. When the status changes, the previous one is shown next to it.
            </p>
          </div>
          <LiveStream />
        </div>
      </section>

      {features.mcp && <McpSection />}

      <section className={styles.sec} id="bot">
        <div className={`${styles.wrap} ${styles.split} ${styles.flip}`}>
          <BotRequest />
          <div>
            <h2 className={styles.display}>Requests your server can identify</h2>
            <p className={styles.lede}>
              Every request has a KeepaliveBot user agent and a header with the city it came from. The bot only requests URLs that users have added, and page contents are not stored. Site owners can ask to be excluded.
            </p>
            <p className={styles.more}>
              <Link to="/bot">About KeepaliveBot</Link>
            </p>
          </div>
        </div>
      </section>

      {features.accuracy && <AccuracyNumbers />}

      <section className={styles.cta} id="try">
        <div className={`${styles.wrap} ${styles.ctaGrid}`}>
          <div>
            <h2 className={styles.display}>Check a URL</h2>
            <p>Enter an address to check it from all three cities. You don't need an account.</p>
          </div>
          <div>
            <TryForm from="cta" {...form} animate />
          </div>
        </div>
      </section>
    </div>
  );
}

export default Landing;
