import { fromJsonString } from "@bufbuild/protobuf";
import { API_URL, refreshSession } from "../api/client";
import { LiveUpdateSchema, type LiveUpdate } from "../gen/keepalive/v1/events_pb";

/** The part of EventSource the live client uses, so tests can pass a fake. */
export interface EventSourceLike {
  readonly readyState: number; // 0 connecting, 1 open, 2 closed
  onerror: ((e: Event) => void) | null;
  addEventListener(type: "ready" | "live", fn: (e: MessageEvent<string>) => void): void;
  close(): void;
}

export type LiveOptions = {
  monitorIds: string[];
  onUpdate(u: LiveUpdate): void;
  /** After every (re)connect's `ready`: reload over REST (D25, D26). */
  onReady(): void;
  onSignedOut(): void;
  refresh?: () => Promise<"ok" | "signed-out">;
  open?: (url: string) => EventSourceLike;
};

/** Reopen delays after the stream closes, reset by `ready` (D28). */
export const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];

const CLOSED = 2;

const defaultOpen = (url: string): EventSourceLike =>
  new EventSource(url, { withCredentials: true }) as unknown as EventSourceLike;

/**
 * Opens the live stream for some monitors and keeps it open. While the browser reconnects by
 * itself (readyState 0) nothing happens; `ready` then triggers the REST reload. A stream the
 * browser gave up on (readyState 2, e.g. a 401 once the access token expired) refreshes the
 * session once and reopens with backoff (D28). Returns close().
 */
export function openLive(opts: LiveOptions): () => void {
  const refresh = opts.refresh ?? refreshSession;
  const open = opts.open ?? defaultOpen;
  const url = `${API_URL}/api/v2/live?monitors=${opts.monitorIds.map(encodeURIComponent).join(",")}`;

  let closed = false;
  let attempt = 0;
  let es: EventSourceLike | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const connect = () => {
    if (closed) return;
    const src = open(url);
    es = src;
    src.addEventListener("ready", () => {
      if (closed || es !== src) return;
      attempt = 0;
      opts.onReady();
    });
    src.addEventListener("live", (e) => {
      if (closed || es !== src) return;
      let u: LiveUpdate;
      try {
        u = fromJsonString(LiveUpdateSchema, e.data, { ignoreUnknownFields: true });
      } catch {
        return; // a malformed message is safe to lose: the next REST reload repairs it
      }
      opts.onUpdate(u);
    });
    src.onerror = () => {
      if (closed || es !== src || src.readyState !== CLOSED) return;
      src.close();
      es = null;
      void reopen();
    };
  };

  const reopen = async () => {
    let outcome: "ok" | "signed-out" | "error";
    try {
      outcome = await refresh();
    } catch {
      outcome = "error"; // network trouble says nothing about the session: just retry later
    }
    if (closed) return;
    if (outcome === "signed-out") {
      closed = true;
      opts.onSignedOut();
      return;
    }
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!;
    attempt++;
    timer = setTimeout(connect, delay);
  };

  connect();
  return () => {
    closed = true;
    clearTimeout(timer);
    es?.close();
    es = null;
  };
}
