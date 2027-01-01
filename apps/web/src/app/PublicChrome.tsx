import { Link, useLocation, useNavigate } from "react-router";
import type { User } from "../api/types";
import { useSignOut } from "../auth/session";
import { features } from "../features";
import { MotionToggle } from "../landing/motion";
import controls from "../styles/controls.module.css";
import styles from "./PublicChrome.module.css";

/** The Keepalive mark: three regions voting on one target. */
export function Mark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={styles.mark}>
      <path d="M12 3.5V12M3.5 19.5L12 12M20.5 19.5L12 12" stroke="currentColor" strokeWidth="1.5" opacity=".45" />
      <rect x="9.5" y="1" width="5" height="5" fill="currentColor" />
      <rect x="1" y="17" width="5" height="5" fill="currentColor" />
      <rect x="18" y="17" width="5" height="5" fill="currentColor" />
      <rect x="9" y="9" width="6" height="6" fill="var(--accent)" />
    </svg>
  );
}

function Brand({ small }: { small?: boolean }) {
  return (
    <Link to="/" className={styles.brand}>
      <Mark />
      <b className={small ? styles.brandSm : undefined}>keepalive</b>
    </Link>
  );
}

/** A link to a section of the landing page: a plain anchor there, a route link elsewhere. */
function SectionLink({ id, children, className }: { id: string; children: string; className?: string }) {
  const { pathname } = useLocation();
  return pathname === "/" ? (
    <a href={`#${id}`} className={className}>
      {children}
    </a>
  ) : (
    <Link to={`/#${id}`} className={className}>
      {children}
    </Link>
  );
}

/** "How it works": the page that follows one check, or the landing page's section while that page is off. */
function HowLink({ className }: { className?: string }) {
  return features.followRound ? (
    <Link to="/how-a-check-works" className={className}>
      How it works
    </Link>
  ) : (
    <SectionLink id="vote" className={className}>
      How it works
    </SectionLink>
  );
}

export function SiteNav({ user }: { user: User | null }) {
  const signOut = useSignOut();
  const navigate = useNavigate();
  return (
    <header className={styles.nav}>
      <div className={styles.wrap}>
        <Brand />
        <nav aria-label="Main">
          <HowLink className={styles.hideSm} />
          {features.mcp && (
            <SectionLink id="mcp" className={styles.hideSm}>
              MCP
            </SectionLink>
          )}
          <Link to="/bot" className={styles.hideSm}>
            KeepaliveBot
          </Link>
          {user ? (
            <>
              <Link to="/app">Dashboard</Link>
              <button
                type="button"
                className={`${controls.btn} ${controls.line} ${controls.sm}`}
                onClick={() => void signOut().then(() => navigate("/"))}
              >
                Sign out
              </button>
            </>
          ) : (
            <>
              <Link to="/login">Sign in</Link>
              <Link to="/register" className={`${controls.btn} ${controls.line} ${controls.sm} ${styles.cta}`}>
                Create account
              </Link>
            </>
          )}
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter({ user, motion }: { user: User | null; motion: boolean }) {
  return (
    <footer className={styles.foot}>
      <div className={styles.wrap}>
        <Brand small />
        <nav aria-label="Footer">
          <Link to="/bot">KeepaliveBot</Link>
          <HowLink />
          {features.mcp && <SectionLink id="mcp">MCP</SectionLink>}
          {user ? <Link to="/app">Dashboard</Link> : <Link to="/login">Sign in</Link>}
          {motion && <MotionToggle className={styles.linkbtn} />}
        </nav>
      </div>
    </footer>
  );
}
