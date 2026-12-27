/**
 * An app's request is the query of /app/connect. It is long and holds addresses, so it can't travel through sign-in as
 * ?next=…, and the choice about guest monitors would lose it. This tab keeps it meanwhile. A copy is there for the tab
 * that a confirmation mail opens, and only that page looks at it (adoptRequest).
 */
const KEY = "ka-connect";
const KEEP_MS = 30 * 60_000;

export const CONNECT_PATH = "/app/connect";

/** False when the browser has no storage. */
export function keepRequest(query: string): boolean {
  try {
    const kept = JSON.stringify({ query, at: Date.now() });
    sessionStorage.setItem(KEY, kept);
    localStorage.setItem(KEY, kept);
    return true;
  } catch {
    return false;
  }
}

function read(storage: () => Storage): { query: string; at: number } | null {
  try {
    const { query, at } = JSON.parse(storage().getItem(KEY) ?? "{}") as { query?: unknown; at?: unknown };
    return typeof query === "string" && typeof at === "number" && Date.now() - at < KEEP_MS ? { query, at } : null;
  } catch {
    return null;
  }
}

/** The kept query, or "". */
export const keptRequest = (): string => read(() => sessionStorage)?.query ?? "";

/** How many minutes ago the kept request came. */
export function keptMinutes(): number {
  const kept = read(() => sessionStorage);
  return kept ? Math.floor((Date.now() - kept.at) / 60_000) : 0;
}

/** Takes over a request that another tab of this browser keeps. False when there is none. */
export function adoptRequest(): boolean {
  const kept = read(() => localStorage);
  if (!kept) return false;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(kept));
    return true;
  } catch {
    return false;
  }
}

export function dropRequest(): void {
  try {
    sessionStorage.removeItem(KEY);
    localStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}
