import { HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { API_URL } from "../src/api/client";

export const server = setupServer();

/** An absolute API URL for an MSW handler. */
export const url = (path: string) => `${API_URL}${path}`;

export const apiError = (status: number, code: string, message = code, details?: unknown) =>
  HttpResponse.json({ error: details === undefined ? { code, message } : { code, message, details } }, { status });

export const guest = { id: "u-guest", email: null, isGuest: true, guestExpiresAt: "2026-12-16T12:00:00.000Z" };
export const member = { id: "u-guest", email: "ada@example.com", isGuest: false, guestExpiresAt: null };
