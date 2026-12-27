import { lazy, Suspense, useState } from "react";
import type { User } from "../api/types";
import { loadPage } from "../app/page";
import { ResendLink } from "../auth/ResendLink";
import { cx } from "../landing/motion";
import controls from "../styles/controls.module.css";
import styles from "./GuestBanner.module.css";

/** Lazy so the form libraries (zod, react-hook-form) load only once a guest opens it. */
const UpgradeForm = lazy(async () => ({ default: (await loadPage(() => import("../auth/UpgradeForm"))).UpgradeForm }));

const utc = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });

/** Shown to guests on every page: when the account expires, and the form that keeps its monitors. */
export function GuestBanner({ user }: { user: User }) {
  const [open, setOpen] = useState(false);
  const expires = user.guestExpiresAt ? new Date(user.guestExpiresAt) : null;
  const button = (label: string) => (
    <button type="button" className={cx(controls.btn, controls.line, controls.sm)} onClick={() => setOpen(true)}>
      {label}
    </button>
  );
  return (
    <div className={styles.banner} role="region" aria-label="Guest account">
      <div className={styles.inner}>
        <div className={styles.row}>
          <p>
            You are using a guest account. Its monitors are{" "}
            {expires ? `kept until ${utc.format(expires)} UTC, 24 hours after your last visit` : "deleted 24 hours after your last visit"}.
          </p>
          {!open && !user.pendingEmail && button("Save my monitors")}
        </div>
        {user.pendingEmail && !open && (
          <div className={styles.row}>
            <p>
              We sent a link to <b className={styles.address}>{user.pendingEmail}</b>. Open it to keep your monitors as an
              account. <ResendLink />
            </p>
            {button("Use another address")}
          </div>
        )}
        {open && (
          <Suspense fallback={<p>Loading…</p>}>
            <UpgradeForm onSent={() => setOpen(false)} />
          </Suspense>
        )}
      </div>
    </div>
  );
}
