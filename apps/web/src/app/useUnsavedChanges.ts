import { useEffect, useRef } from "react";
import { useBlocker } from "react-router";

/**
 * Asks before unsaved changes are lost by leaving the page, closing the tab or reloading.
 * Call the returned function before a navigation that shouldn't ask, for example after a delete.
 */
export function useUnsavedChanges(unsaved: boolean, question: string): () => void {
  const leaving = useRef(false);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => unsaved && !leaving.current && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    if (window.confirm(question)) blocker.proceed();
    else blocker.reset();
  }, [blocker, question]);

  useEffect(() => {
    if (!unsaved) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [unsaved]);

  return () => {
    leaving.current = true;
  };
}
