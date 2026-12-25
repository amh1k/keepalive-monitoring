import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInMethods } from "../../src/api/types";
import { browser } from "../../src/auth/redirect";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

let methods: SignInMethods;
let deletes: string[];
let starts: unknown[];
let go: ReturnType<typeof vi.spyOn>;

function stub(user: typeof member | typeof guest = member, providers = ["github", "google"]) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/auth/providers"), () => HttpResponse.json({ providers })),
    http.get(url("/api/v2/auth/identities"), () => HttpResponse.json(methods)),
    http.delete(url("/api/v2/auth/identities/:p"), ({ params }) => {
      deletes.push(params.p as string);
      methods = { ...methods, identities: methods.identities.filter((i) => i.provider !== params.p) };
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(url("/api/v2/auth/oauth/:p/start"), async ({ request }) => {
      starts.push(await request.json());
      return HttpResponse.json({ url: "https://google.example/authorize" });
    }),
  );
}

const gh = { provider: "github" as const, email: "ada@users.github.dev", createdAt: "2026-12-18T10:00:00.000Z", lastUsedAt: "2026-12-18T11:30:00.000Z" };

beforeEach(() => {
  deletes = [];
  starts = [];
  methods = { hasPassword: true, identities: [gh] };
  go = vi.spyOn(browser, "go").mockImplementation(() => {});
});
afterEach(() => go.mockRestore());

const row = async (name: string) => within(await screen.findByRole("region", { name: "Sign-in methods" })).findByTestId(`method-${name}`);

describe("settings", () => {
  it("settings lists methods", async () => {
    stub();
    renderApp("/app/settings");
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(document.title).toBe("Settings | Keepalive");
    await waitFor(async () => expect(await row("password")).toHaveTextContent("Set"));
    const g = await row("github");
    expect(g).toHaveTextContent("ada@users.github.dev");
    expect(g).toHaveTextContent("last used 18 Dec, 11:30 UTC");
    expect(within(g).getByRole("button", { name: "Unlink GitHub" })).toBeEnabled();
    expect(within(await row("google")).getByRole("button", { name: "Link Google" })).toBeEnabled();
  });

  it("the last method can't be removed", async () => {
    methods = { hasPassword: false, identities: [gh] };
    stub();
    renderApp("/app/settings");
    await waitFor(async () => expect(await row("password")).toHaveTextContent("Not set"));
    const g = await row("github");
    expect(within(g).getByRole("button", { name: "Unlink GitHub" })).toBeDisabled();
    expect(g).toHaveTextContent("This is your only way to sign in");
  });

  it("unlink", async () => {
    stub();
    renderApp("/app/settings");
    await userEvent.click(within(await row("github")).getByRole("button", { name: "Unlink GitHub" }));
    await waitFor(() => expect(deletes).toEqual(["github"]));
    await waitFor(async () => expect(within(await row("github")).getByRole("button", { name: "Link GitHub" })).toBeInTheDocument());
  });

  it("link starts a link flow back to settings", async () => {
    stub();
    renderApp("/app/settings");
    await userEvent.click(within(await row("google")).getByRole("button", { name: "Link Google" }));
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://google.example/authorize"));
    expect(starts).toEqual([{ link: true, returnTo: "/app/settings" }]);
  });

  it("a provider that's off and unlinked isn't offered", async () => {
    stub(member, ["github"]);
    renderApp("/app/settings");
    await row("github");
    await row("password");
    expect(within(await screen.findByRole("region", { name: "Sign-in methods" })).queryByTestId("method-google")).toBeNull();
  });

  it("linked banner", async () => {
    stub();
    renderApp("/app/settings?linked=github");
    expect(await screen.findByText("GitHub linked.")).toHaveAttribute("role", "status");
  });

  it("link errors", async () => {
    stub();
    renderApp("/app/settings?oauth_error=IDENTITY_IN_USE&provider=github");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This GitHub account is already linked to another Keepalive account.",
    );
  });

  it("an unlink refused by the API shows why", async () => {
    stub();
    server.use(http.delete(url("/api/v2/auth/identities/:p"), () => apiError(409, "LAST_SIGN_IN_METHOD", "This is your only way to sign in")));
    renderApp("/app/settings");
    await userEvent.click(within(await row("github")).getByRole("button", { name: "Unlink GitHub" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This is your only way to sign in");
  });

  it("sign-in methods that can't be loaded offer another try", async () => {
    stub();
    server.use(http.get(url("/api/v2/auth/identities"), () => apiError(500, "INTERNAL")));
    renderApp("/app/settings");
    expect(await screen.findByRole("alert")).toHaveTextContent("Your sign-in methods could not be loaded.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("nav", async () => {
    stub();
    renderApp("/app/settings");
    const nav = await screen.findByRole("navigation", { name: "App" });
    expect(await within(nav).findByRole("link", { name: "Settings" })).toHaveAttribute("href", "/app/settings");
  });

  it("guests see no settings", async () => {
    stub(guest);
    server.use(
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] })),
    );
    renderApp("/app/settings");
    expect(await screen.findByText(/to manage how you sign in/)).toHaveTextContent("Create an account to manage how you sign in.");
    expect(within(screen.getByRole("main")).getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register");
    const nav = screen.getByRole("navigation", { name: "App" });
    expect(within(nav).queryByRole("link", { name: "Settings" })).toBeNull();
  });
});
