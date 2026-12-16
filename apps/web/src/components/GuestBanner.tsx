import { lazy, Suspense, useState } from "react";
import type { User } from "../api/types";
import styles from "./GuestBanner.module.css";

/** Lazy so the form libraries (zod, react-hook-form) load only once a guest opens it. */
const UpgradeForm = lazy(async () => ({ default: (await import("../auth/UpgradeForm")).UpgradeForm }));

/** Shown to guests on every page: when the account expires, and the form that keeps its monitors. */
export function GuestBanner({ user }: { user: User }) {
  const [open, setOpen] = useState(false);
  const expires = user.guestExpiresAt ? new Date(user.guestExpiresAt) : null;
  return (
    <div className={styles.banner} role="region" aria-label="Guest account">
      <div className={styles.inner}>
        <p>
          You are using a guest account. Its monitors are deleted 24 hours after your last visit
          {expires ? ` (now ${expires.toLocaleString()})` : ""}.{" "}
          {!open && (
            <button type="button" className={styles.linkButton} onClick={() => setOpen(true)}>
              Save my monitors
            </button>
          )}
        </p>
        {open && (
          <Suspense fallback={<p>Loading…</p>}>
            <UpgradeForm />
          </Suspense>
        )}
      </div>
    </div>
  );
}
