// Maps HTTP results and transport errors to outcomes (D52).
import type { HttpResult } from "./http.js";
import type { Outcome } from "./types.js";

function retryAfterMs(r: HttpResult): number | undefined {
  const h = r.headers["retry-after"];
  const raw = Array.isArray(h) ? h[0] : h;
  if (raw && /^\d+(\.\d+)?$/.test(raw.trim())) return Math.round(Number(raw) * 1000);
  try {
    const j = JSON.parse(r.body) as { retry_after?: unknown };
    if (typeof j.retry_after === "number" && j.retry_after >= 0) return Math.round(j.retry_after * 1000);
  } catch {
    // not JSON
  }
  return undefined;
}

export function classifyHttp(r: HttpResult): Outcome {
  const s = r.status;
  if (s >= 200 && s < 300) return { kind: "delivered", httpStatus: s, latencyMs: r.latencyMs };
  if (s === 408 || s === 429 || s >= 500) {
    const ra = s === 429 ? retryAfterMs(r) : undefined;
    return { kind: "retry", httpStatus: s, latencyMs: r.latencyMs, error: `HTTP ${s}`, ...(ra != null ? { retryAfterMs: ra } : {}) };
  }
  return { kind: "failed", httpStatus: s, latencyMs: r.latencyMs, error: `HTTP ${s}` };
}

export function classifyError(e: unknown): Outcome {
  const err = e as { name?: string; code?: string; message?: string };
  if (err?.name === "BlockedTargetError" || err?.code === "EUNSAFEURL") {
    return { kind: "failed", error: "blocked address" };
  }
  const what = err?.code ?? err?.name ?? "error";
  return { kind: "retry", error: `${what}: ${err?.message ?? String(e)}`.slice(0, 300) };
}
