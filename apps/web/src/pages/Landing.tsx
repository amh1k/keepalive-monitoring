import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { api, ApiError } from "../api/client";
import { formMessage } from "../auth/messages";
import { useStartGuest } from "../auth/session";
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

/**
 * "Try it": reuse the session or start a guest one. With a typed URL, open the new-monitor form with
 * it filled in; without one, land on the guest dashboard with the break-it demo (D66).
 */
function useTryIt() {
  const startGuest = useStartGuest();
  const navigate = useNavigate();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<{ from: Source; message: string } | null>(null);

  const tryIt = async (from: Source, target: string) => {
    setStarting(true);
    setError(null);
    try {
      await startGuest();
      await navigate(target ? "/app/monitors/new" : "/app", { state: target ? { target } : null });
    } catch (e) {
      setError({ from, message: formMessage(e) });
      setStarting(false);
    }
  };
  return { starting, error, tryIt };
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
  disabled: boolean;
  starting: boolean;
  onTry(from: Source, target: string): void;
  /** Type example URLs into the placeholder while the form is on screen. */
  animate?: boolean;
};

function TryForm({ from, disabled, starting, onTry, animate }: TryFormProps) {
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const [target, setTarget] = useState("");
  useExhibitMotion(ref, animate ? createPlaceholderMotion : noMotion);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onTry(from, target.trim());
  };
  return (
    <form className={controls.fieldRow} onSubmit={submit} noValidate ref={ref}>
      <label className={styles.vh} htmlFor={id}>
        Website address
      </label>
      <input
        className={controls.url}
        id={id}
        type="url"
        inputMode="url"
        placeholder={PLACEHOLDER}
        autoComplete="url"
        value={target}
        onChange={(e) => setTarget(e.target.value)}
      />
      <button className={`${controls.btn} ${controls.primary}`} type="submit" disabled={disabled || starting}>
        {starting ? "Starting…" : "Check from 3 regions"}
      </button>
    </form>
  );
}

export function Landing() {
  const demo = useDemoAvailable();
  const { starting, error, tryIt } = useTryIt();
  const { hash } = useLocation();
  const down = demo === "down";
  const onTry = (from: Source, target: string) => void tryIt(from, target);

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
          <TryForm from="hero" disabled={down} starting={starting} onTry={onTry} />
        </div>
        <p className={styles.hint}>
          No account needed. The demo lasts 24 hours, then its monitors are removed. Sign up to keep them.
        </p>
        {down && (
          <p className={styles.notice} role="status">
            The live demo is temporarily unavailable.
          </p>
        )}
        {error?.from === "hero" && (
          <p className={styles.error} role="alert">
            {error.message}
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
              never looks like a slow server. Keepalive also tells you what it means, in a sentence.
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

      <section className={styles.sec} id="live">
        <div className={`${styles.wrap} ${styles.split}`}>
          <div>
            <h2 className={styles.display}>Results as they happen</h2>
            <p className={styles.lede}>
              Each round streams into your page the moment the last city answers. When something changes you see what
              it was before, without refreshing or opening anything.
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
            <TryForm from="cta" disabled={down} starting={starting} onTry={onTry} animate />
            {error?.from === "cta" && (
              <p className={styles.error} role="alert">
                {error.message}
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

export default Landing;
