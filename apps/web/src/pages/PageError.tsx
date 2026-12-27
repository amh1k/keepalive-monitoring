import { useEffect, useState } from "react";
import { useRouteError } from "react-router";
import { browser, PageLoadError, takeReload } from "../app/page";
import { usePageTitle } from "../app/usePageTitle";
import { cx } from "../landing/motion";
import controls from "../styles/controls.module.css";
import styles from "./Prose.module.css";

/** In place of a page that failed. If only its code is missing, it reloads once: the address is already the new page's. */
export function PageError() {
  const error = useRouteError();
  const missing = error instanceof PageLoadError;
  const [failed, setFailed] = useState(!missing);
  useEffect(() => {
    if (!missing) return;
    if (takeReload()) browser.reload();
    else setFailed(true);
  }, [missing, error]);
  return failed ? <Failed missing={missing} /> : <p role="status">Loading…</p>;
}

function Failed({ missing }: { missing: boolean }) {
  usePageTitle(missing ? "Page not loaded" : "Page error");
  return (
    <article className={styles.prose} role="alert">
      <h1>{missing ? "This page could not be loaded" : "Something went wrong on this page"}</h1>
      <p>
        {missing
          ? "Check your connection, then reload the page."
          : "Reload the page to try again. Checks and alerts run separately."}
      </p>
      <p>
        <button type="button" className={cx(controls.btn, controls.primary)} onClick={() => browser.reload()}>Reload the page</button>
      </p>
      <p>
        <a href="/">Go to the home page</a>
      </p>
    </article>
  );
}
