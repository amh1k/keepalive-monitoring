import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { delay, http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "../../src/auth/redirect";
import { renderApp } from "../render";
import { apiError, guest, server, url } from "../server";

const signedOut = [
  http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
  http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
];
const providers = (list: string[]) => http.get(url("/api/v2/auth/providers"), () => HttpResponse.json({ providers: list }));

let starts: { provider: string; body: unknown }[];
let go: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  starts = [];
  go = vi.spyOn(browser, "go").mockImplementation(() => {});
  server.use(
    http.post(url("/api/v2/auth/oauth/:p/start"), async ({ params, request }) => {
      starts.push({ provider: params.p as string, body: await request.json() });
      await delay(30);
      return HttpResponse.json({ url: `https://${params.p}.example/authorize?state=s` });
    }),
  );
});
afterEach(() => go.mockRestore());

describe("provider sign-in buttons", () => {
  it("buttons follow the providers", async () => {
    server.use(...signedOut, providers(["github"]));
    renderApp("/login");
    expect(await screen.findByRole("button", { name: "Continue with GitHub" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(screen.getByText("or use email")).toBeInTheDocument();

    server.use(providers(["github", "google"]));
    renderApp("/register");
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
  });

  it("no providers, no buttons", async () => {
    server.use(...signedOut, providers([]));
    renderApp("/login");
    await screen.findByRole("heading", { name: "Sign in" });
    await screen.findByLabelText("Email");
    expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();
    expect(screen.queryByText("or use email")).toBeNull();
  });

  it("a click starts the flow", async () => {
    server.use(...signedOut, providers(["github", "google"]));
    renderApp("/login?next=%2Fapp%2Fincidents");
    const btn = await screen.findByRole("button", { name: "Continue with GitHub" });
    await userEvent.click(btn);
    expect(await screen.findByRole("button", { name: "Opening GitHub…" })).toBeDisabled();
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://github.example/authorize?state=s"));
    expect(starts).toEqual([{ provider: "github", body: { returnTo: "/app/incidents" } }]);
  });

  it("a next outside /app is not sent", async () => {
    server.use(...signedOut, providers(["google"]));
    renderApp("/login?next=%2Fbot");
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(go).toHaveBeenCalled());
    expect(starts[0]!.body).toEqual({});
  });

  it("errors from the callback", async () => {
    server.use(...signedOut, providers(["github"]));
    renderApp("/login?oauth_error=ACCOUNT_EXISTS&provider=github");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "An account with this email already exists. Sign in the way you did before, then link GitHub in Settings.",
    );
  });

  it("an unknown error code gets the generic message", async () => {
    server.use(...signedOut, providers(["github"]));
    renderApp("/login?oauth_error=%3Cscript%3E&provider=google");
    expect(await screen.findByRole("alert")).toHaveTextContent("Google sign-in failed. Try again in a minute.");
  });

  it("a start that fails says so", async () => {
    server.use(...signedOut, providers(["github"]), http.post(url("/api/v2/auth/oauth/:p/start"), () => apiError(429, "RATE_LIMITED", "Too many requests")));
    renderApp("/login");
    await userEvent.click(await screen.findByRole("button", { name: "Continue with GitHub" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many requests");
    expect(screen.getByRole("button", { name: "Continue with GitHub" })).toBeEnabled();
    expect(go).not.toHaveBeenCalled();
  });

  it("guests save with a provider", async () => {
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] })),
      providers(["github"]),
    );
    renderApp("/app");
    await userEvent.click(await screen.findByRole("button", { name: "Save my monitors" }));
    const banner = screen.getByRole("region", { name: "Guest account" });
    await userEvent.click(await within(banner).findByRole("button", { name: "Continue with GitHub" }));
    await waitFor(() => expect(go).toHaveBeenCalled());
    expect(starts[0]!.body).toEqual({ link: true, returnTo: "/app" });
  });
});
