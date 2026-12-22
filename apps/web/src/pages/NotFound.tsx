import { Link } from "react-router";
import { usePageTitle } from "../app/usePageTitle";
import { useMe } from "../auth/session";
import styles from "./Prose.module.css";

export function NotFound() {
  usePageTitle("Page not found");
  const signedIn = useMe().data != null;
  return (
    <article className={styles.prose}>
      <h1>Page not found</h1>
      <p>
        This page doesn't exist.{" "}
        {signedIn ? <Link to="/app">Go to the dashboard</Link> : <Link to="/">Go to the home page</Link>}
      </p>
    </article>
  );
}

export default NotFound;
