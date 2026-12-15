import { Link } from "react-router";
import styles from "./Prose.module.css";

export function NotFound() {
  return (
    <article className={styles.prose}>
      <h1>Page not found</h1>
      <p>
        There is nothing at this address. <Link to="/">Go to the home page</Link>.
      </p>
    </article>
  );
}

export default NotFound;
