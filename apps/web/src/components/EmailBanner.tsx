import type { User } from "../api/types";
import { ResendLink } from "../auth/ResendLink";
import styles from "./GuestBanner.module.css";

/** For accounts made before email confirmation existed: their address still counts only once it is confirmed. */
export function EmailBanner({ user }: { user: User }) {
  return (
    <div className={styles.banner} role="region" aria-label="Confirm your email">
      <div className={styles.inner}>
        <p>
          Confirm your email, <b className={styles.address}>{user.email}</b>. Until you do, it can be claimed by a
          GitHub or Google sign-in. <ResendLink />
        </p>
      </div>
    </div>
  );
}
