import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

const signedOut = [
  http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
  http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
];
const pending = { ...guest, pendingEmail: "ada@example.com" };
const appBasics = [
  http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] })),
  http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
];
const merge = {
  room: 1,
  monitors: [
    { id: "m1", name: "Shop", type: "HTTP", target: "https://shop.example" },
    { id: "m2", name: "Blog", type: "HTTP", target: "https://blog.example" },
  ],
};

describe("email confirmation", () => {
  it("sign-up says to check the inbox and can send the link again", async () => {
    let resent = 0;
    server.use(
      ...signedOut,
      http.post(url("/api/v2/auth/register"), () => HttpResponse.json({ user: pending }, { status: 201 })),
      http.post(url("/api/v2/auth/confirm-email/resend"), () => (resent++, HttpResponse.json({ sent: true }, { status: 202 }))),
    );
    renderApp("/register");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("heading", { name: "Check your inbox" })).toBeInTheDocument();
    expect(document.title).toBe("Check your inbox | Keepalive");
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Send the link again" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Sent. The newest link is the one that works.");
    expect(resent).toBe(1);
  });

  it("password sign-in before confirming offers the link again", async () => {
    let body: unknown;
    server.use(
      ...signedOut,
      http.post(url("/api/v2/auth/login"), () => apiError(403, "EMAIL_NOT_CONFIRMED")),
      http.post(url("/api/v2/auth/confirm-email/resend"), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ sent: true }, { status: 202 });
      }),
    );
    renderApp("/login");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Confirm your email first");
    await userEvent.click(screen.getByRole("button", { name: "Send the link again" }));
    await waitFor(() => expect(body).toEqual({ email: "ada@example.com", password: "correct horse" }));
  });

  it("shows how long a limited account waits, at sign-in and at the resend", async () => {
    const limited = (min: number) =>
      apiError(429, "ACCOUNT_LIMITED", `Too many failed sign-ins for this address. Try again in ${min} minutes, or reset your password.`);
    let tries = 0;
    server.use(
      ...signedOut,
      http.post(url("/api/v2/auth/login"), () => (tries++ ? limited(12) : apiError(403, "EMAIL_NOT_CONFIRMED"))),
      http.post(url("/api/v2/auth/confirm-email/resend"), () => limited(9)),
    );
    renderApp("/login");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await userEvent.click(await screen.findByRole("button", { name: "Send the link again" }));
    expect(await screen.findByText(/Try again in 9 minutes, or reset your password\./)).toHaveAttribute("role", "alert");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/Try again in 12 minutes, or reset your password\./)).toHaveAttribute("role", "alert");
  });

  it("the link page confirms on a press and signs in", async () => {
    let token: unknown;
    let confirmed = false;
    server.use(
      ...appBasics,
      http.get(url("/api/v2/auth/me"), () => (confirmed ? HttpResponse.json({ user: member }) : apiError(401, "UNAUTHENTICATED"))),
      http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
      http.post(url("/api/v2/auth/confirm-email"), async ({ request }) => {
        token = ((await request.json()) as { token: string }).token;
        confirmed = true;
        return HttpResponse.json({ user: { ...member, emailConfirmed: true, pendingMerge: null } });
      }),
    );
    const { router } = renderApp("/confirm-account/abc.def");
    await userEvent.click(await screen.findByRole("button", { name: "Confirm my email" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/app"));
    expect(token).toBe("abc.def");
  });

  it("an expired link says how to get a new one", async () => {
    server.use(...signedOut, http.post(url("/api/v2/auth/confirm-email"), () => apiError(410, "LINK_EXPIRED")));
    renderApp("/confirm-account/abc.def");
    await userEvent.click(await screen.findByRole("button", { name: "Confirm my email" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This link has expired");
  });

  it("a used link says so and leads to the sign-in page, or to the app when signed in", async () => {
    server.use(...signedOut, http.post(url("/api/v2/auth/confirm-email"), () => apiError(409, "ALREADY_CONFIRMED")));
    const { unmount } = renderApp("/confirm-account/abc.def");
    await userEvent.click(await screen.findByRole("button", { name: "Confirm my email" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This address is already confirmed. Sign in");
    expect(within(alert).getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
    unmount();

    for (const [user, name, href] of [[member, "Open the dashboard", "/app"], [guest, "Sign in", "/login"]] as const) {
      server.use(http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })));
      const page = renderApp("/confirm-account/abc.def");
      await userEvent.click(await screen.findByRole("button", { name: "Confirm my email" }));
      expect(within(await screen.findByRole("alert")).getByRole("link", { name })).toHaveAttribute("href", href);
      page.unmount();
    }
  });

  it("a guest waiting on its link sees where it went and can resend", async () => {
    server.use(...appBasics, http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: pending })));
    renderApp("/app");
    const banner = await screen.findByRole("region", { name: "Guest account" });
    expect(within(banner).getByText(/We sent a link to/)).toHaveTextContent("ada@example.com");
    expect(within(banner).getByRole("button", { name: "Send the link again" })).toBeInTheDocument();
  });

  it("a member with an unconfirmed email gets a banner", async () => {
    server.use(...appBasics, http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: { ...member, emailConfirmed: false } })));
    renderApp("/app");
    const banner = await screen.findByRole("region", { name: "Confirm your email" });
    expect(banner).toHaveTextContent("ada@example.com");
  });
});

describe("keeping guest monitors", () => {
  it("a waiting choice takes the member to the screen", async () => {
    server.use(...appBasics, http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: { ...member, pendingMerge: merge } })));
    const { router } = renderApp("/app");
    await waitFor(() => expect(router.state.location.pathname).toBe("/app/keep-monitors"));
    expect(await screen.findByText("Your account has room for 1 more. Pick the guest monitors to keep; the rest will be deleted.")).toBeInTheDocument();
  });

  it("picks at most the room, then lands in the account", async () => {
    let body: unknown;
    let done = false;
    server.use(
      ...appBasics,
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: { ...member, pendingMerge: done ? null : merge } })),
      http.post(url("/api/v2/auth/merge"), async ({ request }) => {
        body = await request.json();
        done = true;
        return HttpResponse.json({ user: { ...member, pendingMerge: null } });
      }),
    );
    const { router } = renderApp("/app/keep-monitors");
    await userEvent.click(await screen.findByRole("checkbox", { name: /Shop/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Blog/ }));
    const submit = screen.getByRole("button", { name: /Keep/ });
    expect(submit).toBeDisabled();
    expect(screen.getByText("2 picked, room for 1.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: /Blog/ }));
    await userEvent.click(screen.getByRole("button", { name: "Keep 1, delete 1" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/app"));
    expect(body).toEqual({ keep: ["m1"] });
  });

  it("deleting every guest monitor takes a second press", async () => {
    let body: unknown;
    server.use(
      ...appBasics,
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: { ...member, pendingMerge: body ? null : merge } })),
      http.post(url("/api/v2/auth/merge"), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ user: { ...member, pendingMerge: null } });
      }),
    );
    renderApp("/app/keep-monitors");
    const n = merge.monitors.length;
    await userEvent.click(await screen.findByRole("button", { name: `Delete all ${n}` }));
    expect(body).toBeUndefined();
    await userEvent.click(screen.getByRole("button", { name: `Yes, delete all ${n}` }));
    await waitFor(() => expect(body).toEqual({ keep: [] }));
  });

  it("only sign out is offered while the choice waits", async () => {
    server.use(...appBasics, http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: { ...member, pendingMerge: merge } })));
    renderApp("/app/keep-monitors");
    await screen.findByText(/Your account has room for 1 more/);
    const nav = screen.getByRole("navigation", { name: "App" });
    expect(within(nav).queryByRole("link", { name: /Dashboard|Incidents|Alerts|Settings/ })).toBeNull();
    expect(within(nav).getByRole("button", { name: "Sign out" })).toBeInTheDocument();
  });
});
