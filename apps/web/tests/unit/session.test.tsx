import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

describe("session", () => {
  it("RequireUser redirects to sign-in", async () => {
    server.use(
      http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
      http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
    );
    const { router } = renderApp("/app/monitors/x");
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(router.state.location.search).toBe("?next=%2Fapp%2Fmonitors%2Fx");
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("RequireUser keeps a session whose access token expired", async () => {
    let refreshed = false;
    server.use(
      http.get(url("/api/v2/auth/me"), () => (refreshed ? HttpResponse.json({ user: member }) : apiError(401, "UNAUTHENTICATED"))),
      http.post(url("/api/v2/auth/refresh"), () => {
        refreshed = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { router } = renderApp("/app");
    expect(await screen.findByRole("heading", { name: "Your monitors" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/app");
  });

  it("upgrade asks the guest to confirm the email", async () => {
    const waiting = { ...guest, pendingEmail: "ada@example.com" };
    let upgraded = false;
    let body: unknown;
    server.use(
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] })),
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: upgraded ? waiting : guest })),
      http.post(url("/api/v2/auth/upgrade"), async ({ request }) => {
        body = await request.json();
        upgraded = true;
        return HttpResponse.json({ user: waiting });
      }),
    );
    renderApp("/");
    const banner = await screen.findByRole("region", { name: "Guest account" });
    expect(banner).toHaveTextContent("kept until 16 Dec, 12:00 UTC");
    await userEvent.click(screen.getByRole("button", { name: "Save my monitors" }));
    await userEvent.type(await screen.findByLabelText("Email"), "Ada@Example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Save my monitors" }));

    // Still a guest until the link is clicked: the banner says where it went.
    expect(await within(banner).findByText(/We sent a link to/)).toHaveTextContent("ada@example.com");
    expect(body).toEqual({ email: "ada@example.com", password: "correct horse" });
  });
});
