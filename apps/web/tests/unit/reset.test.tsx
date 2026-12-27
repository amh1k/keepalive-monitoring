import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { StrictMode } from "react";
import { RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppRouter } from "../../src/app/router";
import { features } from "../../src/features";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

const TOKEN = "tok3n.s1gned";
const PASSWORD = "correct horse";
const SENT = "If that address has an account, we've sent a link. It works for 30 minutes.";
const main = () => within(screen.getByRole("main"));

const signedOut = [
  http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
  http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
];

/** The app as main.tsx starts it: the real address bar and StrictMode, which runs effects twice. */
function openInBrowser(path: string) {
  window.history.replaceState(null, "", path);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter();
  const utils = render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return { ...utils, router, queryClient };
}

/** Answers the reset endpoint and records what it was sent. */
function stubReset(answer: () => Response | Promise<Response> = () => new HttpResponse(null, { status: 204 })) {
  const bodies: unknown[] = [];
  server.use(
    http.post(url("/api/v2/auth/reset-password"), async ({ request }) => {
      bodies.push(await request.json());
      return answer();
    }),
  );
  return bodies;
}

const submitPassword = async () => {
  await userEvent.type(await screen.findByLabelText("New password"), PASSWORD);
  await userEvent.click(screen.getByRole("button", { name: "Set new password" }));
};

beforeEach(() => server.use(...signedOut));
afterEach(() => window.history.replaceState(null, "", "/"));

describe("forgot password", () => {
  it("forgot password shows one answer", async () => {
    const bodies: unknown[] = [];
    let release = () => {};
    server.use(
      http.post(url("/api/v2/auth/forgot-password"), async ({ request }) => {
        bodies.push(await request.json());
        await new Promise<void>((r) => (release = r));
        return HttpResponse.json({ sent: true }, { status: 202 });
      }),
    );
    for (const email of ["ada@example.com", "nobody@example.com"]) {
      const { unmount } = renderApp("/forgot-password");
      await userEvent.type(await screen.findByLabelText("Email"), email);
      await userEvent.click(screen.getByRole("button", { name: "Send the link" }));
      expect(await screen.findByRole("button", { name: "Please wait…" })).toBeDisabled();
      await waitFor(() => expect(bodies.at(-1)).toEqual({ email }));
      release();
      const answer = await screen.findByText(SENT);
      expect(answer).toHaveFocus();
      expect(main().getByRole("link", { name: "Sign up again" })).toHaveAttribute("href", "/register");
      expect(screen.getByRole("main")).not.toHaveTextContent(email);
      unmount();
    }
    expect(bodies).toHaveLength(2);
  });

  it("checks the address before sending", async () => {
    renderApp("/forgot-password");
    await userEvent.type(await screen.findByLabelText("Email"), "ada");
    await userEvent.click(screen.getByRole("button", { name: "Send the link" }));
    expect(await screen.findByText("Enter a valid email address")).toBeInTheDocument();
  });

  it("a refused request keeps the address and can be sent again", async () => {
    const answers = [
      () => apiError(429, "RATE_LIMITED"),
      () => HttpResponse.error(),
      () => HttpResponse.json({ sent: true }, { status: 202 }),
    ];
    server.use(http.post(url("/api/v2/auth/forgot-password"), () => answers.shift()!()));
    renderApp("/forgot-password");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    for (const says of ["Too many attempts. Wait a minute and try again.", "The server could not be reached. Try again in a moment."]) {
      await userEvent.click(screen.getByRole("button", { name: "Send the link" }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(says));
      expect(screen.getByRole("alert")).toHaveFocus();
      expect(screen.getByLabelText("Email")).toHaveValue("ada@example.com");
    }
    await userEvent.click(screen.getByRole("button", { name: "Send the link" }));
    expect(await screen.findByText(SENT)).toBeInTheDocument();
  });

  it("sign-in links to it only when the switch is on", async () => {
    const { unmount } = renderApp("/login");
    expect(await screen.findByRole("link", { name: "Forgot your password?" })).toHaveAttribute("href", "/forgot-password");
    unmount();
    vi.spyOn(features, "passwordReset", "get").mockReturnValue(false);
    renderApp("/login");
    await screen.findByRole("heading", { name: "Sign in" });
    expect(screen.queryByRole("link", { name: "Forgot your password?" })).toBeNull();
  });
});

describe("reset password", () => {
  it("opening the link sends nothing", async () => {
    const bodies = stubReset();
    openInBrowser(`/reset-password/${TOKEN}`);
    const password = await screen.findByLabelText("New password");
    expect(password).toHaveAttribute("autocomplete", "new-password");
    await userEvent.type(password, PASSWORD);
    expect(bodies).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Set new password" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
  });

  it("the token leaves the address bar", async () => {
    const logs = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m));
    const bodies = stubReset();
    const { container } = openInBrowser(`/reset-password/${TOKEN}`);
    await screen.findByLabelText("New password");
    expect(window.location.pathname).toBe("/reset-password");
    expect(JSON.stringify(window.history.state)).not.toContain(TOKEN);
    await submitPassword();
    const done = await screen.findByText(/Your password is changed and every device is signed out\./);
    expect(done).toHaveFocus();
    expect(within(done).getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
    expect(bodies).toEqual([{ token: TOKEN, password: PASSWORD }]);
    expect(window.location.pathname).toBe("/reset-password");
    expect(container.innerHTML).not.toContain(TOKEN);
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain(TOKEN);
    expect(JSON.stringify(logs.flatMap((l) => l.mock.calls.map((c) => c.map(String))))).not.toContain(TOKEN);
  });

  it("lists what still gives access", async () => {
    for (const [answer, says] of [
      [{ linked: ["github"], apiTokens: 2 },
        "GitHub is still linked and can sign in to this account. 2 API tokens still work; they can only record deploys."],
      [{ linked: ["github", "google"], apiTokens: 0 }, "GitHub and Google are still linked and can sign in to this account."],
      [{ linked: [], apiTokens: 1 }, "1 API token still works; it can only record deploys."],
      [{ linked: [], apiTokens: 1, readTokens: 1 }, "1 API token still works; it can read your monitors, incidents and deploys."],
      [{ linked: [], apiTokens: 3, readTokens: 1 }, "3 API tokens still work; 1 of them can read your monitors, incidents and deploys."],
    ] as const) {
      stubReset(() => HttpResponse.json(answer));
      const { unmount } = openInBrowser(`/reset-password/${TOKEN}`);
      await submitPassword();
      const more = await screen.findByText(/still/);
      expect(more).toHaveTextContent(`${says} If you don't recognise one of these, sign in and remove it in Settings.`);
      expect(within(more).getByRole("link")).toHaveAttribute("href", "/login?next=%2Fapp%2Fsettings");
      expect(screen.getByText(/every device is signed out/)).toHaveFocus();
      unmount();
    }
  });

  it("lists nothing when nothing is left, or when an older API doesn't say", async () => {
    for (const answer of [() => HttpResponse.json({ linked: [], apiTokens: 0 }), () => new HttpResponse(null, { status: 204 })]) {
      stubReset(answer);
      const { unmount } = openInBrowser(`/reset-password/${TOKEN}`);
      await submitPassword();
      await screen.findByText(/Your password is changed/);
      expect(screen.getByRole("main")).not.toHaveTextContent(/still|Settings/);
      unmount();
    }
  });

  it("an old link offers a new one", async () => {
    for (const [status, code, says] of [
      [410, "LINK_EXPIRED", "This link has expired."],
      [400, "LINK_INVALID", "This link isn't valid any more."],
    ] as const) {
      stubReset(() => apiError(status, code));
      const { unmount } = openInBrowser(`/reset-password/${TOKEN}`);
      await submitPassword();
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(says);
      expect(alert).toHaveFocus();
      expect(within(alert).getByRole("link", { name: "Ask for a new link" })).toHaveAttribute("href", "/forgot-password");
      expect(screen.queryByRole("button", { name: "Set new password" })).toBeNull();
      unmount();
    }
  });

  it("without a token it asks for a new link", async () => {
    openInBrowser("/reset-password");
    expect(await screen.findByRole("link", { name: "Ask for a new link" })).toHaveAttribute("href", "/forgot-password");
    expect(screen.queryByLabelText("New password")).toBeNull();
  });

  it("a refused request keeps the password and can be sent again", async () => {
    const answers = [
      () => apiError(429, "RATE_LIMITED"),
      () => HttpResponse.error(),
      () => new HttpResponse(null, { status: 204 }),
    ];
    const bodies = stubReset(() => answers.shift()!());
    openInBrowser(`/reset-password/${TOKEN}`);
    await submitPassword();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Too many attempts."));
    expect(screen.getByLabelText("New password")).toHaveValue(PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Set new password" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The server could not be reached."));
    await userEvent.click(screen.getByRole("button", { name: "Set new password" }));
    expect(await screen.findByText(/Your password is changed/)).toBeInTheDocument();
    expect(bodies).toEqual(Array(3).fill({ token: TOKEN, password: PASSWORD }));
  });

  it("a short password is refused before sending", async () => {
    const bodies = stubReset();
    openInBrowser(`/reset-password/${TOKEN}`);
    await userEvent.type(await screen.findByLabelText("New password"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Set new password" }));
    expect(await screen.findByText("Use at least 8 characters")).toBeInTheDocument();
    expect(bodies).toEqual([]);
  });

  it("a signed-in visitor can use both pages and is signed out by the reset", async () => {
    let ended = false;
    server.use(http.get(url("/api/v2/auth/me"), () => (ended ? apiError(401, "UNAUTHENTICATED") : HttpResponse.json({ user: member }))));
    stubReset(() => ((ended = true), new HttpResponse(null, { status: 204 })));
    const first = openInBrowser("/forgot-password");
    await screen.findByRole("button", { name: "Sign out" });
    expect(await screen.findByRole("button", { name: "Send the link" })).toBeInTheDocument();
    first.unmount();

    const { queryClient } = openInBrowser(`/reset-password/${TOKEN}`);
    await screen.findByRole("button", { name: "Sign out" });
    queryClient.setQueryData(["monitors"], [{ id: "m1" }]);
    await submitPassword();
    expect(await screen.findByText(/Your password is changed/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull());
    expect(queryClient.getQueryData(["monitors"])).toBeUndefined();
    expect(queryClient.getQueryData(["me"])).toBeNull();
    expect(window.location.pathname).toBe("/reset-password");
  });

  it("a session that ends while the page is open doesn't move it", async () => {
    const { queryClient } = openInBrowser(`/reset-password/${TOKEN}`);
    await userEvent.type(await screen.findByLabelText("New password"), PASSWORD);
    await queryClient.invalidateQueries({ queryKey: ["me"] });
    expect(screen.getByLabelText("New password")).toHaveValue(PASSWORD);
    expect(window.location.pathname).toBe("/reset-password");
  });
});
