import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, Link } from "react-router";
import { RouterProvider } from "react-router/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browser, page } from "../../src/app/page";
import { routes } from "../../src/app/router";
import { PageError } from "../../src/pages/PageError";

const gone = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module: /assets/Settings-old.js"));

function open(load: () => Promise<never>, at = "/") {
  const router = createMemoryRouter(
    [{ errorElement: <PageError />, children: [
      { path: "/", element: <Link to="/settings">Settings</Link> },
      { path: "/settings", lazy: page(load) },
      { path: "/broken", Component: () => { throw new Error("secret detail"); } },
    ] }],
    { initialEntries: [at] });
  render(<RouterProvider router={router} />);
  return router;
}

describe("a page that fails", () => {
  let reload: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    sessionStorage.clear();
    reload = vi.spyOn(browser, "reload").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("reloads once at the new address when its code is gone after a deploy", async () => {
    const router = open(gone);
    await userEvent.click(await screen.findByRole("link", { name: "Settings" }));
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(router.state.location.pathname).toBe("/settings");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says so instead of reloading again when the reload didn't help", async () => {
    sessionStorage.setItem("ka:reloaded-at", String(Date.now() - 5_000));
    open(gone, "/settings");
    expect(await screen.findByRole("alert")).toHaveTextContent("This page could not be loaded");
    expect(reload).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Reload the page" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads again for a later deploy", async () => {
    sessionStorage.setItem("ka:reloaded-at", String(Date.now() - 10 * 60_000));
    open(gone, "/settings");
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("doesn't reload while offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    open(gone, "/settings");
    expect(await screen.findByRole("alert")).toHaveTextContent("Check your connection");
    expect(reload).not.toHaveBeenCalled();
  });

  it("doesn't reload for an error in the page itself, and shows no details of it", async () => {
    open(gone, "/broken");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong on this page");
    expect(alert).not.toHaveTextContent("secret detail");
    expect(reload).not.toHaveBeenCalled();
  });

  it("every page of the app has it as its error page", () => {
    expect(routes.every((r) => r.errorElement != null)).toBe(true);
    expect(routes[0]!.children!.every((r) => r.errorElement != null)).toBe(true);
  });
});
