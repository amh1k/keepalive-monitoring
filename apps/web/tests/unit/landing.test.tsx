import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { renderApp } from "../render";
import { apiError, guest, server, url } from "../server";

const NOTICE = "The live demo is temporarily unavailable.";
const regionsUp = http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] }));
const signedOut = [
  http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
  http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
];

describe("landing", () => {
  it("landing renders without the API", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ["setTimeout", "clearTimeout"] });
    const never = () => new Promise<never>(() => {});
    server.use(http.get(url("/api/v2/regions"), never), http.get(url("/api/v2/auth/me"), never));
    renderApp("/");

    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    const tryIt = screen.getByRole("button", { name: "Try it" });
    expect(tryIt).toBeEnabled();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try it" })).toBeDisabled();
  });

  it("landing shows the notice on a 5xx", async () => {
    server.use(http.get(url("/api/v2/regions"), () => apiError(502, "BAD_GATEWAY")), ...signedOut);
    renderApp("/");
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try it" })).toBeDisabled();
  });

  it("try it reuses an existing session", async () => {
    const guestCalls = vi.fn();
    server.use(
      regionsUp,
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.post(url("/api/v2/auth/guest"), () => {
        guestCalls();
        return HttpResponse.json({ user: guest }, { status: 201 });
      }),
    );
    const { router } = renderApp("/");
    await userEvent.click(screen.getByRole("button", { name: "Try it" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/app/monitors/new"));
    expect(guestCalls).not.toHaveBeenCalled();
  });

  it("try it creates a guest", async () => {
    let created = false;
    const guestCalls = vi.fn();
    server.use(
      regionsUp,
      http.get(url("/api/v2/auth/me"), () =>
        created ? HttpResponse.json({ user: guest }) : apiError(401, "UNAUTHENTICATED"),
      ),
      http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
      http.post(url("/api/v2/auth/guest"), () => {
        guestCalls();
        created = true;
        return HttpResponse.json({ user: guest }, { status: 201 });
      }),
    );
    const { router } = renderApp("/");
    await waitFor(() => expect(screen.getByRole("link", { name: "Sign in" })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Try it" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/app/monitors/new"));
    expect(guestCalls).toHaveBeenCalledTimes(1);
  });
});
