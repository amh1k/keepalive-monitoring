import { useEffect, useRef } from "react";
import { Link, Outlet, ScrollRestoration, useLocation, useNavigate } from "react-router";
import { EmailBanner } from "../components/EmailBanner";
import { GuestBanner } from "../components/GuestBanner";
import { useMe, useSignOut } from "../auth/session";
import { useIncidents } from "../api/queries";
import { features } from "../features";
import { MotionProvider, MotionToggle, useMotion } from "../landing/motion";
import { Mark, SiteFooter, SiteNav } from "./PublicChrome";
import styles from "./Layout.module.css";

export function Layout() {
  const { pathname } = useLocation();
  return (
    <>
      <ScrollRestoration />
      <MotionProvider>
        {pathname === "/app" || pathname.startsWith("/app/") ? <AppShell /> : <PublicLayout />}
      </MotionProvider>
    </>
  );
}

/** The page's <main>. A new page takes the focus, so the keyboard and screen readers start at its top. */
function Main({ className }: { className: string | undefined }) {
  const { pathname } = useLocation();
  const ref = useRef<HTMLElement>(null);
  const shown = useRef(pathname);
  useEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus({ preventScroll: true });
  }, [pathname]);
  return (
    <main id="main" ref={ref} tabIndex={-1} className={className}>
      <Outlet />
    </main>
  );
}

const SkipLink = () => (
  <a href="#main" className={styles.skip}>
    Skip to the content
  </a>
);

/** Landing, KeepaliveBot and sign-in: the Sodium palette, the site nav and footer. */
function PublicLayout() {
  const me = useMe();
  const { pathname } = useLocation();
  const { paused } = useMotion();
  const user = me.data ?? null;
  return (
    <div className={`${styles.shell} sodium`} data-paused={paused || undefined}>
      <SkipLink />
      <SiteNav user={user} />
      {/* Sign-up says the same as the banner, in full. */}
      {user?.isGuest && pathname !== "/register" && <GuestBanner user={user} />}
      {user && !user.isGuest && user.emailConfirmed === false && (
        <EmailBanner user={user} />
      )}
      <Main className={styles.publicMain} />
      <SiteFooter user={user} motion={pathname === "/" || pathname === "/how-a-check-works"} />
    </div>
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
      <SkipLink />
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
                        {features.statusPages && (
                          <Link
                            to="/app/status-pages"
                            aria-current={here("/app/status-pages") && "page"}
                          >
                            Status pages
                          </Link>
                        )}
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
      <Main className={styles.main} />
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
