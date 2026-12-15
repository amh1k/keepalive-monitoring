import { useState } from "react";
import { Link, Outlet, useNavigate } from "react-router";
import type { User } from "../api/types";
import { UpgradeForm } from "../auth/UpgradeForm";
import { useMe, useSignOut } from "../auth/session";
import styles from "./Layout.module.css";

function GuestBanner({ user }: { user: User }) {
  const [open, setOpen] = useState(false);
  const expires = user.guestExpiresAt ? new Date(user.guestExpiresAt) : null;
  return (
    <div className={styles.banner} role="region" aria-label="Guest account">
      <div className={styles.bannerInner}>
        <p>
          You are using a guest account. Its monitors are deleted 24 hours after your last visit
          {expires ? ` (now ${expires.toLocaleString()})` : ""}.{" "}
          {!open && (
            <button type="button" className={styles.linkButton} onClick={() => setOpen(true)}>
              Save my monitors
            </button>
          )}
        </p>
        {open && <UpgradeForm />}
      </div>
    </div>
  );
}

export function Layout() {
  const me = useMe();
  const signOut = useSignOut();
  const navigate = useNavigate();
  const user = me.data ?? null;

  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <div className={styles.bar}>
          <Link to="/" className={styles.brand}>
            Keepalive
          </Link>
          <nav className={styles.nav} aria-label="Main">
            {user ? (
              <>
                <Link to="/app">Dashboard</Link>
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={() => void signOut().then(() => navigate("/"))}
                >
                  Sign out
                </button>
              </>
            ) : (
              <>
                <Link to="/login">Sign in</Link>
                <Link to="/register">Create account</Link>
              </>
            )}
          </nav>
        </div>
      </header>
      {user?.isGuest && <GuestBanner user={user} />}
      <main className={styles.main}>
        <Outlet />
      </main>
      <footer className={styles.footer}>
        <div>
          Keepalive v2 · <Link to="/bot">About KeepaliveBot</Link>
        </div>
      </footer>
    </div>
  );
}
