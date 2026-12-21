import { Link, Outlet, useLocation, useNavigate } from "react-router";
import { EmailBanner } from "../components/EmailBanner";
import { GuestBanner } from "../components/GuestBanner";
import { useMe, useSignOut } from "../auth/session";
import { useIncidents } from "../api/queries";
import { MotionProvider, MotionToggle, useMotion } from "../landing/motion";
import { Mark, SiteFooter, SiteNav } from "./PublicChrome";
import styles from "./Layout.module.css";

export function Layout() {
  const { pathname } = useLocation();
  return pathname === "/app" || pathname.startsWith("/app/") ? (
    <AppLayout />
  ) : (
    <MotionProvider>
      <PublicLayout />
    </MotionProvider>
  );
}

/** Landing, KeepaliveBot and sign-in: the Sodium palette, the site nav and footer. */
function PublicLayout() {
  const me = useMe();
  const { pathname } = useLocation();
  const { paused } = useMotion();
  const user = me.data ?? null;
  return (
    <div className={`${styles.shell} sodium`} data-paused={paused || undefined}>
      <SiteNav user={user} />
      {/* Sign-up says the same as the banner, in full. */}
      {user?.isGuest && pathname !== "/register" && <GuestBanner user={user} />}
      {user && !user.isGuest && user.emailConfirmed === false && (
        <EmailBanner user={user} />
      )}
      <main className={styles.publicMain}>
        <Outlet />
      </main>
      <SiteFooter user={user} motion={pathname === "/"} />
    </div>
  );
}

function AppLayout() {
  return (
    <MotionProvider>
      <AppShell />
    </MotionProvider>
  );
}

/** The signed-in app: the Sodium palette (D66), nav with the open-incident count, and "Pause motion". */
function AppShell() {
  const me = useMe();
  const signOut = useSignOut();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { paused } = useMotion();
  const user = me.data ?? null;
  const open = useIncidents({ status: "open" }, user != null);
  const openCount = open.data?.length ?? 0;
  const here = (path: string, exact = false) =>
    (exact ? pathname === path : pathname.startsWith(path)) || undefined;

  return (
    <div className={`${styles.shell} sodium`} data-paused={paused || undefined}>
      <header className={styles.header}>
        <div className={styles.bar}>
          <Link to="/" className={styles.brand}>
            <Mark />
            <b>keepalive</b>
          </Link>
          <nav className={styles.nav} aria-label="App">
            {user ? (
              <>
                {/* While a guest-monitor choice waits, every page leads back to it: offer only Sign out. */}
                {!user.pendingMerge && (
                  <>
                    <Link to="/app" aria-current={here("/app", true) && "page"}>
                      Dashboard
                    </Link>
                    <Link
                      to="/app/incidents"
                      aria-current={here("/app/incidents") && "page"}
                    >
                      Incidents{" "}
                      {openCount > 0 && (
                        <span
                          className={styles.count}
                          aria-label={`${openCount} open`}
                        >
                          {openCount}
                        </span>
                      )}
                    </Link>
                    {!user.isGuest && (
                      <>
                        <Link
                          to="/app/channels"
                          aria-current={here("/app/channels") && "page"}
                        >
                          Alerts
                        </Link>
                        <Link
                          to="/app/settings"
                          aria-current={here("/app/settings") && "page"}
                        >
                          Settings
                        </Link>
                      </>
                    )}
                  </>
                )}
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
      {user && !user.isGuest && user.emailConfirmed === false && (
        <EmailBanner user={user} />
      )}
      <main className={styles.main}>
        <Outlet />
      </main>
      <footer className={styles.footer}>
        <div>
          <span>
            Keepalive v2 · <Link to="/bot">About KeepaliveBot</Link>
          </span>
          <MotionToggle className={styles.linkButton} />
        </div>
      </footer>
    </div>
  );
}
