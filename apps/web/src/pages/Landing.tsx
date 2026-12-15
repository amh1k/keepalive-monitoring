import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { api, ApiError } from "../api/client";
import { formMessage } from "../auth/messages";
import { useStartGuest } from "../auth/session";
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

export function Landing() {
  const demo = useDemoAvailable();
  const startGuest = useStartGuest();
  const navigate = useNavigate();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tryIt = async () => {
    setStarting(true);
    setError(null);
    try {
      await startGuest();
      await navigate("/app/monitors/new");
    } catch (e) {
      setError(formMessage(e));
      setStarting(false);
    }
  };

  return (
    <div className={styles.page}>
      <section className={styles.hero}>
        <h1>Uptime monitoring that knows a regional blip from a real outage</h1>
        <p className={styles.lede}>
          Keepalive checks your site from Frankfurt, Virginia and Singapore at once. A monitor goes DOWN only when a
          quorum of regions agree, so one flaky network path never pages you at 3 a.m.
        </p>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.cta}
            onClick={() => void tryIt()}
            disabled={demo === "down" || starting}
          >
            {starting ? "Starting…" : "Try it"}
          </button>
          <span className={styles.hint}>No sign-up: a guest session lasts 24 hours.</span>
        </div>
        {demo === "down" && (
          <p className={styles.notice} role="status">
            The live demo is temporarily unavailable.
          </p>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </section>

      <section className={styles.features} aria-label="How it works">
        <article>
          <h2>Three regions, one verdict</h2>
          <p>
            Every check runs as a round in each region. UP, DEGRADED or DOWN comes from a quorum of their votes, and the
            region chips show who saw what.
          </p>
        </article>
        <article>
          <h2>Why is it down?</h2>
          <p>
            Each result records DNS, connect, TLS, first byte and total time, plus a plain error class like{" "}
            <code>TCP_TIMEOUT</code> or <code>TLS_EXPIRED</code>.
          </p>
        </article>
        <article>
          <h2>Live</h2>
          <p>Results stream to the page as they arrive. A new monitor shows its first results within seconds.</p>
        </article>
      </section>

      <p className={styles.footnote}>
        Curious about the traffic? Read about <Link to="/bot">KeepaliveBot</Link>.
      </p>
    </div>
  );
}

export default Landing;
