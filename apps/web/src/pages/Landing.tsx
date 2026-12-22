import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { api, ApiError } from "../api/client";
import { keys, useCreateMonitor } from "../api/queries";
import type { User } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { formMessage } from "../auth/messages";
import { startSession, useMe } from "../auth/session";
import { readAddress } from "../landing/address";
import { AlertPathExhibit } from "../landing/AlertPathExhibit";
import { BotRequest } from "../landing/BotRequest";
import { CertCountdown } from "../landing/CertCountdown";
import { Hero } from "../landing/HeroRound";
import { KeywordScan } from "../landing/KeywordScan";
import { LiveStream } from "../landing/LiveStream";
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
          {checking ? "Asking 3 cities" : "Check from 3 cities"}
        </button>
      </div>
      {failure && (
        <p className={styles.error} role="alert" id={`${id}-error`}>
          {failure.message}
        </p>
      )}
      {offerDemo && (
        <button type="button" className={styles.demo} disabled={down || busy !== null} onClick={() => tryIt.openDemo(from)}>
          {opening ? "Opening the demo…" : "Or break our example site and watch the alert"}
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
        <h1 className={styles.display}>Down for everyone, or just Singapore?</h1>
        <p className={styles.sub}>
          Keepalive checks your site from Frankfurt, Virginia and Singapore at the same moment, and calls it down only
          when most of them agree. One bad network path won't wake you at 3&nbsp;a.m.
        </p>
        <div className={styles.heroForm}>
          <TryForm from="hero" {...form} />
        </div>
        <p className={styles.hint}>
          No account needed. Sites you add are kept for 24 hours after your last visit. The demo ends after 24 hours.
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
            <h2 className={styles.display}>One bad network isn't an outage</h2>
            <p className={styles.lede}>
              A monitor in one place can't tell its own broken connection from your site going down. Keepalive asks
              three cities every round, goes with the majority, and alerts after two failed rounds in a row.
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
            <h2 className={styles.display}>See where the time goes</h2>
            <p className={styles.lede}>
              Every request is split into DNS, connect, TLS and first byte, in every city, so a slow lookup in Singapore
              never looks like a slow server. When your site goes down, the message names the step that failed.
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
            <h2 className={styles.display}>Two bad rounds, then one message each</h2>
            <p className={styles.lede}>
              Keepalive opens one incident and tells each of your channels once, not once per failed check. If a channel
              doesn't answer, it tries again after 5 seconds, then 30, up to 8 times.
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
            <h2 className={styles.display}>Results as they happen</h2>
            <p className={styles.lede}>
              Each city's answer lands on the page as it arrives, without refreshing. When something changes, you also
              see what it was before.
            </p>
          </div>
          <LiveStream />
        </div>
      </section>

      <section className={styles.sec} id="bot">
        <div className={`${styles.wrap} ${styles.split} ${styles.flip}`}>
          <BotRequest />
          <div>
            <h2 className={styles.display}>Honest about its traffic</h2>
            <p className={styles.lede}>
              Every request says it's KeepaliveBot and which city sent it. It fetches only the URLs people asked it to
              watch, never keeps page contents, and any site owner can ask to be left out.
            </p>
            <p className={styles.more}>
              <Link to="/bot">How KeepaliveBot behaves</Link>
            </p>
          </div>
        </div>
      </section>

      <section className={styles.cta} id="try">
        <div className={`${styles.wrap} ${styles.ctaGrid}`}>
          <div>
            <h2 className={styles.display}>Check a URL now</h2>
            <p>Three cities, one verdict. No account needed.</p>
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
