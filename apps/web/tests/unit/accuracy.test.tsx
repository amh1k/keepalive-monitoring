import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Accuracy } from "../../src/api/accuracy";
import { features } from "../../src/features";
import { renderApp } from "../render";
import { apiError, server, url } from "../server";

const PATH = url("/api/v2/accuracy");
const HEADING = "Measured on our demo site";
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const results = (over: Partial<Accuracy> = {}): Accuracy => ({
  since: daysAgo(89.5), sessions: 37, enough: true,
  outages: { found: 1214, missed: 3, excluded: 41, medianMs: 34_001, slowestMs: 125_000 },
  recovery: { count: 198, medianMs: 28_000 },
  heldBack: 388, falseAlerts: 2, ...over,
});

/** Where the section's place is; jsdom has no layout. */
let top: number;
const answer = (body: () => Response | Promise<Response>) => {
  const calls = vi.fn();
  server.use(http.get(PATH, () => (calls(), body())));
  return calls;
};
const row = (name: string) => within(screen.getByText(name).closest("div")!).getAllByRole("definition")[0];
const settle = () => act(() => new Promise((ok) => setTimeout(ok, 50)));

beforeEach(() => {
  top = window.innerHeight + 500;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ top, width: 0, height: 0 }) as DOMRect);
  server.use(
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] })),
    http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
    http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
  );
});

/** The page's parts in order, without the exhibits: those move by chance. */
const parts = (c: HTMLElement) =>
  Array.from(c.querySelector(".page")!.children, (el) => [el.tagName, el.id, el.querySelector("h1, h2")?.textContent, el.childElementCount]);

describe("accuracy numbers", () => {
  it("shows missed and false alerts too", async () => {
    answer(() => HttpResponse.json(results()));
    renderApp("/");
    await screen.findByRole("heading", { name: HEADING });
    expect(row("Outages found")).toHaveTextContent(/^1,214$/);
    expect(row("Outages missed")).toHaveTextContent(/^3$/);
    expect(row("One city failed, nothing sent")).toHaveTextContent(/^388$/);
    expect(row("False alerts")).toHaveTextContent(/^2$/);
    expect(row("Outages not judged, last 30 days")).toHaveTextContent(/^41$/);
    for (const name of ["Outages missed", "False alerts"]) expect(row(name).className).toBe(row("Outages found").className);
    expect(screen.getByText("1,217 outages in 37 demo sessions")).toBeInTheDocument();
    expect(screen.getByText("last 90 days")).toBeInTheDocument();
    // Rounded up: 34.001 s is not 34 s.
    expect(
      screen.getByText(
        "Outages were typically found after 35 s, the slowest after 2 min 5 s. The end of an outage was typically noticed after 28 s (measured 198 times).",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/A normal monitor needs up to 2 minutes more/)).toBeInTheDocument();
  });

  it("names the first day until 90 days are covered", async () => {
    answer(() => HttpResponse.json(results({ since: daysAgo(12) })));
    renderApp("/");
    await screen.findByRole("heading", { name: HEADING });
    expect(screen.getByText(/^since \d+ \w+ \d{4}$/)).toBeInTheDocument();
    expect(screen.queryByText("last 90 days")).not.toBeInTheDocument();
  });

  it.each([
    ["outages", { found: 6, missed: 1 }, 6, "Not enough demo runs yet (7 of 20)."],
    ["sessions", { found: 30, missed: 1 }, 3, "Not enough demo runs yet (3 of 5 sessions)."],
  ])("shows no results with too few %s", async (_what, n, sessions, text) => {
    const outages = { ...n, excluded: 0, medianMs: null, slowestMs: null };
    answer(() => HttpResponse.json(results({ enough: false, sessions, outages })));
    renderApp("/");
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText("Outages found")).not.toBeInTheDocument();
    expect(screen.queryByText("False alerts")).not.toBeInTheDocument();
  });

  it("the landing page works when the request fails", async () => {
    vi.spyOn(features, "accuracy", "get").mockReturnValue(false);
    const off = answer(() => HttpResponse.json(results()));
    const without = renderApp("/");
    await settle();
    const plain = parts(without.container);
    without.unmount();
    expect(off).not.toHaveBeenCalled();

    vi.spyOn(features, "accuracy", "get").mockReturnValue(true);
    for (const fail of [
      () => apiError(500, "INTERNAL"),
      () => apiError(404, "NOT_FOUND"),
      () => HttpResponse.error(),
      () => HttpResponse.html("<h1>Bad gateway</h1>"),
      () => new Promise<never>(() => {}),
    ]) {
      const calls = answer(fail);
      const { container, unmount } = renderApp("/");
      await settle();
      expect(calls).toHaveBeenCalledTimes(1);
      // One empty div is all the difference.
      expect(parts(container)).toEqual([...plain.slice(0, -1), ["DIV", "", undefined, 0], plain.at(-1)]);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      unmount();
    }
  });

  it("waits while its place is on screen, so the page never jumps", async () => {
    top = window.innerHeight - 1;
    const calls = answer(() => HttpResponse.json(results()));
    const { unmount, router } = renderApp("/");
    await waitFor(() => expect(calls).toHaveBeenCalled());
    await settle();
    expect(screen.queryByRole("heading", { name: HEADING })).not.toBeInTheDocument();
    top = -2000;
    fireEvent.scroll(window);
    expect(screen.queryByRole("heading", { name: HEADING })).not.toBeInTheDocument();
    top = window.innerHeight;
    fireEvent.scroll(window);
    expect(screen.getByRole("heading", { name: HEADING })).toBeInTheDocument();

    // Coming back within the minute: there from the first paint, without a request.
    top = 0;
    await act(() => router.navigate("/bot"));
    await act(() => router.navigate("/"));
    expect(screen.getByRole("heading", { name: HEADING })).toBeInTheDocument();
    expect(calls).toHaveBeenCalledTimes(1);
    unmount();
  });
});
