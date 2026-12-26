/**
 * An app's request is the query of /app/connect. It is long and holds addresses, so it can't travel through sign-in as
 * ?next=…, and the choice about guest monitors would lose it. This tab keeps it meanwhile.
 */
const KEY = "ka-connect";
const KEEP_MS = 30 * 60_000;

export const CONNECT_PATH = "/app/connect";

/** False when the browser has no storage. */
export function keepRequest(query: string): boolean {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ query, at: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

/** The kept query, or "". */
export function keptRequest(): string {
  try {
    const { query, at } = JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as { query?: unknown; at?: unknown };
    return typeof query === "string" && typeof at === "number" && Date.now() - at < KEEP_MS ? query : "";
  } catch {
    return "";
  }
}

export function dropRequest(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}
