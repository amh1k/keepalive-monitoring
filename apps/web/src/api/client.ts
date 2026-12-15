/** The REST client: credentialed, JSON in and out, one shared session refresh (D28). */

export const API_URL: string = (import.meta.env.VITE_API_URL ?? "http://localhost:3000").replace(/\/+$/, "");

export type ErrorDetail = { path: (string | number)[]; message: string };

export class ApiError extends Error {
  /** 0 for network errors and timeouts. */
  status: number;
  /** The API's error.code, "NETWORK" or "TIMEOUT". */
  code: string;
  details?: ErrorDetail[];

  constructor(status: number, code: string, message: string, details?: ErrorDetail[]) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export type ApiInit = RequestInit & { json?: unknown; timeoutMs?: number };

const AUTH_PREFIX = "/api/v2/auth/";

async function errorFrom(res: Response): Promise<ApiError> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  const e = (body as { error?: { code?: unknown; message?: unknown; details?: unknown } } | undefined)?.error;
  const code = typeof e?.code === "string" ? e.code : `HTTP_${res.status}`;
  const message = typeof e?.message === "string" ? e.message : `Request failed with status ${res.status}`;
  const details = Array.isArray(e?.details) ? (e.details as ErrorDetail[]) : undefined;
  return new ApiError(res.status, code, message, details);
}

/** One fetch, with JSON, cookies, a timeout and errors mapped to ApiError. No retry. */
async function send(path: string, init: ApiInit): Promise<Response> {
  const { json, timeoutMs, headers: given, signal: outer, ...rest } = init;
  const headers = new Headers(given);
  headers.set("Accept", "application/json");
  if (json !== undefined) headers.set("Content-Type", "application/json");

  const ctrl = new AbortController();
  const signal = outer ? AbortSignal.any([outer, ctrl.signal]) : ctrl.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout =
    timeoutMs === undefined
      ? undefined
      : new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            ctrl.abort();
            reject(new ApiError(0, "TIMEOUT", "The server took too long to answer"));
          }, timeoutMs);
        });

  const request = fetch(API_URL + path, {
    ...rest,
    headers,
    signal,
    credentials: "include",
    ...(json !== undefined && { body: JSON.stringify(json) }),
  }).catch((err: unknown) => {
    if (outer?.aborted) throw err;
    throw new ApiError(0, "NETWORK", "The server could not be reached");
  });

  try {
    return await (timeout ? Promise.race([request, timeout]) : request);
  } finally {
    clearTimeout(timer);
  }
}

async function parse<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * Calls the API. A 401 UNAUTHENTICATED outside /api/v2/auth/ means the access token has expired:
 * it awaits the shared refresh once and retries once.
 */
export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  let res = await send(path, init);
  if (res.status === 401 && !path.startsWith(AUTH_PREFIX)) {
    const err = await errorFrom(res);
    if (err.code !== "UNAUTHENTICATED") throw err;
    if ((await refreshSession()) === "signed-out") throw err;
    res = await send(path, init);
  }
  if (!res.ok) throw await errorFrom(res);
  return parse<T>(res);
}

let inflight: Promise<"ok" | "signed-out"> | null = null;

/**
 * Rotates the session cookies. Single-flight: concurrent callers share one POST /auth/refresh.
 * REFRESH_RACE means another tab already rotated the token, so the browser holds new cookies (D28).
 * Network errors and 5xx throw: they say nothing about the session.
 */
export function refreshSession(): Promise<"ok" | "signed-out"> {
  inflight ??= (async () => {
    try {
      const res = await send(`${AUTH_PREFIX}refresh`, { method: "POST", timeoutMs: 10_000 });
      if (res.ok) return "ok" as const;
      const err = await errorFrom(res);
      if (err.code === "REFRESH_RACE") return "ok" as const;
      if (res.status === 401 || res.status === 403) return "signed-out" as const;
      throw err;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}
