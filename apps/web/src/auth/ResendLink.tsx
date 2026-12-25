import { useState } from "react";
import { api } from "../api/client";
import type { Credentials } from "./credentials";
import { formMessage } from "./messages";
import styles from "./ResendLink.module.css";

/**
 * "Send the link again" for the account confirmation email. Signed in, the session says whose; on the
 * sign-in page the typed email and password do.
 */
export function ResendLink({ credentials }: { credentials?: Credentials }) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setState("sending");
    setError(null);
    try {
      await api("/api/v2/auth/confirm-email/resend", { method: "POST", json: credentials ?? {} });
      setState("sent");
    } catch (e) {
      setError(formMessage(e, "We couldn't send the link."));
      setState("idle");
    }
  };
  return (
    <span className={styles.resend}>
      <button type="button" className={styles.button} disabled={state === "sending"} onClick={() => void send()}>
        Send the link again
      </button>
      {state === "sent" && (
        <span role="status" className={styles.note}>
          Sent. The newest link is the one that works.
        </span>
      )}
      {error && (
        <span role="alert" className={styles.err}>
          {error}
        </span>
      )}
    </span>
  );
}
