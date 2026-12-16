import { Link, Outlet, useLocation, useNavigate } from "react-router";
import { GuestBanner } from "../components/GuestBanner";
import { useMe, useSignOut } from "../auth/session";
import { MotionProvider, useMotion } from "../landing/motion";
import { SiteFooter, SiteNav } from "./PublicChrome";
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
      {user?.isGuest && <GuestBanner user={user} />}
      <main className={styles.publicMain}>
        <Outlet />
      </main>
      <SiteFooter user={user} motion={pathname === "/"} />
    </div>
  );
}

function AppLayout() {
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
