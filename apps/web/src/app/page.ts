import type { ComponentType } from "react";

/**
 * The code of a page could not be loaded. Usually the tab was opened before a deploy: every build gives its
 * files new names, and the old ones are gone.
 */
export class PageLoadError extends Error {
  constructor(cause: unknown) {
    super("The page's code could not be loaded", { cause });
    this.name = "PageLoadError";
  }
}

export async function loadPage<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (e) {
    throw new PageLoadError(e);
  }
}

/** A route's `lazy`, for a page that is a chunk of its own. */
export const page = (load: () => Promise<{ default: ComponentType }>) => async () => ({ Component: (await loadPage(load)).default });

const KEY = "ka:reloaded-at";
/** A reload that didn't help must not be followed by another. */
const AGAIN_AFTER_MS = 60_000;

/** Whether to reload the page for its new files. Records the reload; false without session storage, where it can't. */
export function takeReload(now = Date.now()): boolean {
  if (!navigator.onLine) return false;
  try {
    const last = Number(sessionStorage.getItem(KEY));
    if (last && now - last < AGAIN_AFTER_MS) return false;
    sessionStorage.setItem(KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

/** On its own so that a test can replace it. */
export const browser = { reload: () => window.location.reload() };
