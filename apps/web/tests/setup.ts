import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { server } from "./server";

// The /app pages are lazy chunks that pull in Recharts: give their first load time under a busy test run
// (5 s was missed by ~0.5 s with the dev stack running; the test limit is 15 s).
configure({ asyncUtilTimeout: 10_000 });

// jsdom has no canvas: the landing map draws nothing instead of logging "not implemented".
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;

// jsdom has no layout, so nothing scrolls (ScrollRestoration calls this on every page change).
window.scrollTo = () => {};

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard"); // setClipboard
});
afterAll(() => server.close());
