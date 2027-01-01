import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { API_URL } from "../src/api/client";

/** An absolute API URL for an MSW handler. */
export const url = (path: string) => `${API_URL}${path}`;

export const apiError = (status: number, code: string, message = code, details?: unknown) =>
  HttpResponse.json({ error: details === undefined ? { code, message } : { code, message, details } }, { status });

/**
 * Defaults every test starts with (server.resetHandlers restores them): the app shell asks for the
 * open-incident count and the dashboard for the demo state and the monitors' history on every /app page,
 * a member's incident page for the status pages its monitor is on, and the settings for the API tokens, connected apps and their changes.
 */
export const defaults = [
  http.get(url("/api/v2/incidents"), () => HttpResponse.json({ incidents: [] })),
  http.get(url("/api/v2/monitors/history"), () => HttpResponse.json({ history: {} })),
  http.get(url("/api/v2/monitors/uptime"), () => HttpResponse.json({ uptime: {} })),
  http.get(url("/api/v2/monitors/:id/uptime"), () => HttpResponse.json({ uptime: [] })),
  http.get(url("/api/v2/status-pages"), () => HttpResponse.json({ statusPages: [] })),
  http.get(url("/api/v2/demo"), () => apiError(404, "NOT_FOUND")),
  http.get(url("/api/v2/tokens"), () => HttpResponse.json({ tokens: [] })),
  http.get(url("/api/v2/connections"), () => HttpResponse.json({ connections: [] })),
  http.get(url("/api/v2/app-changes"), () => HttpResponse.json({ changes: [], more: false, unseenRisky: 0 })),
  http.get(url("/api/v2/deploys"), () => HttpResponse.json({ deploys: [] })),
  http.get(url("/api/v2/monitors/:id/regressions"), () => HttpResponse.json({ regressions: [] })),
  http.get(url("/api/v2/auth/providers"), () => HttpResponse.json({ providers: [] })),
];

export const server = setupServer(...defaults);

export const guest = { id: "u-guest", email: null, isGuest: true, guestExpiresAt: "2026-12-16T12:00:00.000Z" };
export const member = { id: "u-guest", email: "ada@example.com", isGuest: false, guestExpiresAt: null };
