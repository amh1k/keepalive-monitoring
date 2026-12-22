import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

const signedOut = [
  http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
  http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
];

describe("pages", () => {
  it("login shows INVALID_CREDENTIALS on the form", async () => {
    server.use(...signedOut, http.post(url("/api/v2/auth/login"), () => apiError(401, "INVALID_CREDENTIALS", "Wrong")));
    const { router } = renderApp("/login?next=%2Fapp");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "wrong-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The email or password is wrong.");
    expect(router.state.location.pathname).toBe("/login");
  });

  it("login goes to next on success", async () => {
    server.use(...signedOut, http.post(url("/api/v2/auth/login"), () => HttpResponse.json({ user: member })));
    const { router } = renderApp("/login?next=%2Fapp%2Fmonitors%2Fx");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "a-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/app/monitors/x"));
  });

  it("register checks the password length before calling the API", async () => {
    server.use(...signedOut);
    renderApp("/register");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("Use at least 8 characters")).toBeInTheDocument();
  });

  it("bot page names the user agent", async () => {
    server.use(...signedOut);
    renderApp("/bot");
    const main = await screen.findByRole("main");
    expect(main).toHaveTextContent(`KeepaliveBot/2 (+${window.location.origin}/bot)`);
    expect(main).not.toHaveTextContent("<domain>");
    expect(document.title).toBe("KeepaliveBot | Keepalive");
    for (const r of ["fra", "iad", "sin"]) expect(main).toHaveTextContent(r);
    expect(screen.getByRole("heading", { name: "How to ask for exclusion" })).toBeInTheDocument();
    expect(main).toHaveTextContent(/denylist/);
  });

  it("unknown paths show not found, with a way home", async () => {
    server.use(...signedOut);
    renderApp("/nope");
    expect(await screen.findByRole("heading", { name: "Page not found" })).toBeInTheDocument();
    expect(screen.getByText(/This page doesn't exist\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to the home page" })).toHaveAttribute("href", "/");
    expect(document.title).toBe("Page not found | Keepalive");
  });

  it("not found leads back to the dashboard when signed in", async () => {
    server.use(http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })));
    renderApp("/nope");
    expect(await screen.findByRole("link", { name: "Go to the dashboard" })).toHaveAttribute("href", "/app");
    expect(screen.queryByRole("link", { name: "Go to the home page" })).not.toBeInTheDocument();
  });

  it("a sign-in the server failed says what failed", async () => {
    server.use(...signedOut, http.post(url("/api/v2/auth/login"), () => apiError(500, "INTERNAL", "Something went wrong")));
    renderApp("/login");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "a-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't sign you in. Try again in a moment.");
    expect(document.title).toBe("Sign in | Keepalive");
  });
});
