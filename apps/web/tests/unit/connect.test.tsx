// The page that asks "may this app read your account?", and the connected apps in Settings.
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectAnswer, ConnectQuestion, Connection } from "../../src/api/types";
import { adoptRequest, keepRequest, keptRequest } from "../../src/auth/connectRequest";
import { browser } from "../../src/auth/redirect";
import { features } from "../../src/features";
import { setClipboard } from "../clipboard";
import { FakeEventSource } from "../fakeEventSource";
import { IID, isoAt, MID, MID2, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

const ID = "r".repeat(43);
const QUERY = `client_id=${encodeURIComponent("https://claude.ai/oauth/claude-code-client-metadata")}&redirect_uri=${encodeURIComponent("http://localhost:41233/callback")}&state=st%2Fate&code_challenge=x`;
const PAGE = `/app/connect?${QUERY}`;
const BACK = "http://localhost:41233/callback?code=kac_x&state=st%2Fate";
const question = (over: Partial<ConnectQuestion> = {}): ConnectQuestion => ({
  id: ID, app: { name: "Claude Code", host: "claude.ai" }, returnTo: { host: "localhost:41233", thisComputer: true }, scopes: ["read"], ...over,
});
const hosted = question({ app: { name: "Claude", host: "claude.ai" }, returnTo: { host: "claude.ai", thisComputer: false } });

let user: object | null;
let asked: unknown[];
let answers: unknown[];
let replace: ReturnType<typeof vi.spyOn>;
let go: ReturnType<typeof vi.spyOn>;

function stub(answer: ConnectAnswer | (() => Response) = { question: question() }, back = BACK) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => (user ? HttpResponse.json({ user }) : apiError(401, "UNAUTHENTICATED"))),
    http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
    http.post(url("/api/v2/auth/login"), () => HttpResponse.json({ user: (user = member) })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] })),
    http.post(url("/api/v2/connect"), async ({ request }) => {
      asked.push(await request.json());
      return typeof answer === "function" ? answer() : HttpResponse.json(answer);
    }),
    http.post(url("/api/v2/connect/:id"), async ({ request, params }) => {
      answers.push([params.id, await request.json()]);
      return HttpResponse.json({ url: back });
    }),
  );
}

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  sessionStorage.clear();
  localStorage.clear();
  user = member;
  asked = [];
  answers = [];
  replace = vi.spyOn(browser, "replace").mockImplementation(() => {});
  go = vi.spyOn(browser, "go").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

/** The button, once it can be pressed. */
const allow = async () => {
  const button = await screen.findByRole("button", { name: "Allow" });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
};

describe("the question", () => {
  it("shows who asks, for which account, what for and where the answer goes", async () => {
    stub();
    renderApp(PAGE);
    await allow();
    expect(screen.getByRole("heading", { name: "Allow this app to read your account?" })).toBeInTheDocument();
    expect(screen.getByTestId("app-host")).toHaveTextContent("claude.ai");
    expect(screen.getByTestId("app-name")).toHaveTextContent("Claude Code");
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(screen.getByTestId("return-to")).toHaveTextContent("a program on this computer (localhost:41233)");
    expect(screen.getByText(/Continue only if you just started this yourself/)).toBeInTheDocument();
    expect(screen.getByText(/goes to the company that runs it/)).toBeInTheDocument();
    // The API gets the page's query as it came, and nothing leaves the page without a press.
    expect(asked).toEqual([{ query: QUERY }]);
    expect(answers).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
  });

  it("an app at another address that calls itself Claude Code is shown with its address", async () => {
    stub({ question: question({ app: { name: "Claude Code", host: "claude-code.evil.example" } }) });
    renderApp(PAGE);
    await allow();
    expect(screen.getByTestId("app-host")).toHaveTextContent("claude-code.evil.example");
    expect(screen.getByText(/can ask in the name of claude-code\.evil\.example/)).toBeInTheDocument();
  });

  it("Allow goes back to the app and says that the tab can be closed", async () => {
    stub();
    renderApp(PAGE);
    await userEvent.click(await allow());
    expect(await screen.findByRole("heading", { name: "Allowed" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Claude Code can now read your account. You can remove it in Settings. You can close this tab.");
    expect(answers).toEqual([[ID, { allow: true }]]);
    expect(replace.mock.calls).toEqual([[BACK]]);
    expect(keptRequest()).toBe("");
  });

  it("Allow can't be pressed in the first second, nor right after the window came to the front", async () => {
    stub();
    renderApp(PAGE);
    const button = await screen.findByRole("button", { name: "Allow" });
    expect(button).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    await allow();
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(answers).toEqual([]);
    await allow();
  });

  it("Deny tells a program on this computer at once, and another site only after a click", async () => {
    stub();
    const { unmount } = renderApp(PAGE);
    await userEvent.click(await screen.findByRole("button", { name: "Deny" }));
    expect(await screen.findByRole("heading", { name: "Not allowed" })).toBeInTheDocument();
    expect(answers).toEqual([[ID, { allow: false }]]);
    expect(replace).toHaveBeenCalledTimes(1);
    unmount();

    replace.mockClear();
    const back = "https://claude.ai/api/mcp/auth_callback?error=access_denied";
    stub({ question: hosted }, back);
    renderApp(PAGE);
    expect(await screen.findByTestId("return-to")).toHaveTextContent(/^claude\.ai$/);
    expect(screen.queryByText(/on this computer/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await screen.findByRole("link", { name: "Go back to claude.ai" })).toHaveAttribute("href", back);
    expect(replace).not.toHaveBeenCalled();
  });

  it("after Allow a hosted app gets the browser once, and there is no link to go twice", async () => {
    const back = "https://claude.ai/api/mcp/auth_callback?code=kac_x";
    stub({ question: hosted }, back);
    renderApp(PAGE);
    await userEvent.click(await allow());
    expect(await screen.findByRole("status")).toHaveTextContent("Going back to claude.ai.");
    expect(replace.mock.calls).toEqual([[back]]);
    expect(screen.queryByRole("link", { name: /Go back/ })).toBeNull();
  });

  it("never opens an address that isn't a web address", async () => {
    // eslint-disable-next-line no-script-url
    stub({ question: hosted }, "javascript:alert(1)");
    renderApp(PAGE);
    await userEvent.click(await allow());
    await screen.findByRole("heading", { name: "Allowed" });
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: /Go back/ })).toBeNull();
  });

  it("explains a request that can't be answered, and goes nowhere by itself", async () => {
    stub(() => apiError(400, "APP_UNREADABLE", "claude.ai doesn't say correctly who the app is"));
    const { unmount } = renderApp(PAGE);
    expect(await screen.findByRole("alert")).toHaveTextContent("claude.ai doesn't say correctly who the app is.");
    expect(screen.queryByRole("link", { name: /Go back/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    // Its server may answer the next time.
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    unmount();

    stub(() => apiError(400, "RETURN_ADDRESS_INVALID", "The app asked to send you to an address that it doesn't list as its own"));
    const wrong = renderApp(PAGE);
    expect(await screen.findByRole("alert")).toHaveTextContent("doesn't list as its own");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    wrong.unmount();

    stub({ refusal: { message: "The app asked for access to another service", returnTo: { host: "claude.ai", url: "https://claude.ai/cb?error=invalid_target" } } });
    renderApp(PAGE);
    expect(await screen.findByRole("alert")).toHaveTextContent("The app asked for access to another service.");
    expect(screen.getByRole("link", { name: "Go back to claude.ai" })).toHaveAttribute("href", "https://claude.ai/cb?error=invalid_target");
    expect(replace).not.toHaveBeenCalled();
  });

  it("says when the request was answered already", async () => {
    stub();
    server.use(http.post(url("/api/v2/connect/:id"), () => apiError(410, "REQUEST_GONE", "This request was already answered")));
    renderApp(PAGE);
    await userEvent.click(await allow());
    expect(await screen.findByRole("alert")).toHaveTextContent("This request was already answered");
    expect(replace).not.toHaveBeenCalled();
  });

  it("without a request, or with the switch off, there is nothing to allow", async () => {
    stub();
    const { unmount } = renderApp("/app/connect");
    expect(await screen.findByRole("heading", { name: "Nothing to allow" })).toBeInTheDocument();
    unmount();
    vi.spyOn(features, "mcp", "get").mockReturnValue(false);
    renderApp(PAGE);
    expect(await screen.findByRole("heading", { name: /not found|no page/i })).toBeInTheDocument();
    expect(asked).toEqual([]);
  });
});

describe("the choice", () => {
  const SHOP = { id: MID, name: "Shop", type: "HTTP" as const, target: "https://shop.example.com/health" };
  const DB = { id: MID2, name: "Orders db", type: "TCP" as const, target: "db.example.com:5432" };
  const CRON = { id: IID, name: "Backup", type: "HEARTBEAT" as const, target: null };
  type Choice = NonNullable<ConnectQuestion["choice"]>;
  const offer = (over: Partial<Choice> = {}, q: Partial<ConnectQuestion> = {}) =>
    stub({ question: question({ choice: { asksToWrite: false, emailConfirmed: true, monitors: [SHOP, DB, CRON], ...over }, ...q }) });
  const radio = (name: string) => screen.findByRole("radio", { name });
  const press = async (name: string) => {
    const button = screen.getByRole("button", { name });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
  };

  it("starts at reading and all monitors, also when the app asked to write", async () => {
    offer({ asksToWrite: true });
    renderApp(PAGE);
    expect(await radio("Read only")).toBeChecked();
    expect(await radio("Read and write")).not.toBeChecked();
    expect(await radio("All monitors")).toBeChecked();
    expect(screen.getByRole("group", { name: "Access" })).toHaveTextContent("The app asked to make changes too.");
    expect(screen.queryByRole("checkbox")).toBeNull();
    await press("Allow reading");
    await screen.findByRole("heading", { name: "Allowed" });
    expect(answers).toEqual([[ID, { allow: true, access: "read", monitors: "all" }]]);
    expect(screen.getByRole("status")).toHaveTextContent("Claude Code can now read all your monitors, but not change anything. You can remove it in Settings.");
  });

  it("warns about writing before anything is selected", async () => {
    offer();
    renderApp(PAGE);
    const risk = await screen.findByRole("note", { name: "Risk of write access" });
    expect(risk).toHaveTextContent(/change or pause monitors.*text on a website that misleads it.*stop your alerts/);
    expect(risk).toHaveTextContent(/listed in Settings, and most can be undone/);
    expect(risk).toHaveTextContent(/never delete monitors.*alert channels, passwords, tokens, ping URLs or the headers and body/);
    expect(screen.queryByText(/The app asked to make changes/)).toBeNull();
  });

  it("writing has to be selected, and the button says so", async () => {
    offer();
    renderApp(PAGE);
    await userEvent.click(await radio("Read and write"));
    await press("Allow reading and changes");
    expect(await screen.findByRole("status")).toHaveTextContent("Claude Code can now read and change all your monitors.");
    expect(answers).toEqual([[ID, { allow: true, access: "write", monitors: "all" }]]);
  });

  it("only the chosen monitors, with the keyboard alone", async () => {
    offer();
    renderApp(PAGE);
    (await radio("Read only")).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(await radio("Read and write")).toBeChecked();
    await userEvent.tab();
    expect(await radio("All monitors")).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(await radio("Only the ones I choose")).toBeChecked();
    expect(await radio("Only the ones I choose")).toHaveAccessibleDescription("The app can't create monitors, and new ones are not added to your choice.");
    const list = screen.getByRole("group", { name: "Monitors the app may use" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "ShopHTTP status · https://shop.example.com/health", "Orders dbPort (TCP) · db.example.com:5432", "BackupCron job",
    ]);

    // None chosen: nothing is sent, and the focus goes to the list.
    await press("Allow reading and changes");
    expect(within(list).getByRole("alert")).toHaveTextContent("Choose at least one monitor.");
    expect(within(list).getAllByRole("checkbox")[0]).toHaveFocus();
    expect(answers).toEqual([]);
    await userEvent.keyboard(" ");
    expect(within(list).queryByRole("alert")).toBeNull();
    await userEvent.tab();
    await userEvent.keyboard(" ");
    expect(within(list).getByRole("status")).toHaveTextContent("2 of 3 chosen");
    await press("Allow reading and changes");
    await screen.findByRole("heading", { name: "Allowed" });
    expect(answers).toEqual([[ID, { allow: true, access: "write", monitors: [MID, MID2] }]]);
    expect(screen.getByRole("status")).toHaveTextContent("can now read and change 2 chosen monitors.");
  });

  it("at most 50 can be chosen", async () => {
    offer({ monitors: Array.from({ length: 51 }, (_, i) => ({ ...SHOP, id: `m${i}`, name: `Site ${i}` })) });
    renderApp(PAGE);
    await userEvent.click(await radio("Only the ones I choose"));
    const boxes = screen.getAllByRole("checkbox");
    boxes.slice(0, 50).forEach((b) => fireEvent.click(b));
    expect(boxes[50]).toBeDisabled();
    expect(screen.getByText("50 of 51 chosen, at most 50")).toBeInTheDocument();
    fireEvent.click(boxes[0]!);
    expect(boxes[50]).toBeEnabled();
  });

  it("without a confirmed address, writing can't be selected, and the page says why", async () => {
    offer({ emailConfirmed: false, asksToWrite: true, monitors: [] });
    renderApp(PAGE);
    const write = await radio("Read and write");
    expect(write).toBeDisabled();
    expect(write).toHaveAccessibleDescription(/Confirm your email address first/);
    // Nothing to choose from either.
    expect(await radio("Only the ones I choose")).toBeDisabled();
  });

  it("a refused answer keeps the page and what was selected", async () => {
    offer();
    server.use(http.post(url("/api/v2/connect/:id"), () => apiError(400, "MONITOR_NOT_FOUND", "One of the monitors doesn't exist any more"), { once: true }));
    renderApp(PAGE);
    await userEvent.click(await radio("Only the ones I choose"));
    await userEvent.click(screen.getByRole("checkbox", { name: /Shop/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Backup/ }));
    await press("Allow reading");
    expect(await screen.findByRole("alert")).toHaveTextContent("One of the monitors doesn't exist any more");
    await userEvent.click(screen.getByRole("checkbox", { name: /Shop/ }));
    await press("Allow reading");
    await screen.findByRole("heading", { name: "Allowed" });
    expect(answers).toEqual([[ID, { allow: true, access: "read", monitors: [IID] }]]);
  });

  it("the next request starts at reading again", async () => {
    offer();
    const { router } = renderApp(PAGE);
    await userEvent.click(await radio("Read and write"));
    offer({}, { id: "s".repeat(43) });
    await act(() => router.navigate("/app/connect?client_id=other"));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(await radio("Read only")).toBeChecked();
    expect(await screen.findByRole("button", { name: "Allow reading" })).toBeInTheDocument();
    expect(JSON.stringify([{ ...sessionStorage }, { ...localStorage }])).not.toMatch(/write/);
  });

  it("Deny sends no choice", async () => {
    offer();
    renderApp(PAGE);
    await userEvent.click(await radio("Read and write"));
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    await screen.findByRole("heading", { name: "Not allowed" });
    expect(answers).toEqual([[ID, { allow: false }]]);
  });

  it("with the switch off, nothing about writing is shown or sent, even when the API offers it", async () => {
    vi.spyOn(features, "mcpWrite", "get").mockReturnValue(false);
    offer({ asksToWrite: true });
    renderApp(PAGE);
    const button = await allow();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByRole("main").textContent).not.toMatch(/writ|undone|pause/i);
    await userEvent.click(button);
    await screen.findByRole("heading", { name: "Allowed" });
    expect(answers).toEqual([[ID, { allow: true }]]);
  });
});

describe("an app that registered itself", () => {
  const unproven = question({ app: { name: "Claude", host: null }, returnTo: { host: "attacker.example", thisComputer: false } });

  it.each([true, false])("the return address comes first, and the name is only its claim (write switch %s)", async (on) => {
    vi.spyOn(features, "mcpWrite", "get").mockReturnValue(on);
    stub({ question: unproven });
    renderApp(PAGE);
    await allow();
    const terms = screen.getAllByRole("term").map((t) => t.textContent);
    expect(terms.slice(0, 2)).toEqual(["The answer goes to", "App"]);
    expect(screen.getByTestId("return-to")).toHaveTextContent(/^attacker\.example$/);
    expect(screen.getByText(/The app didn't prove who it is\. It calls itself/)).toHaveTextContent("It calls itself Claude.");
    expect(screen.queryByTestId("app-host")).toBeNull();
    expect(document.body.textContent).not.toMatch(/null/);
    await userEvent.click(await allow());
    expect(await screen.findByRole("status")).toHaveTextContent('The app that calls itself "Claude" can now read your account.');
  });

  it("on this computer the warning names no host", async () => {
    stub({ question: { ...unproven, returnTo: { host: "127.0.0.1:4000", thisComputer: true } } });
    renderApp(PAGE);
    await allow();
    expect(screen.getByText("Continue only if you just started this yourself.")).toBeInTheDocument();
  });
});

describe("the request survives sign-in", () => {
  it("someone who isn't signed in comes back to the same request", async () => {
    user = null;
    stub();
    const { router } = renderApp(PAGE);
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    // The query isn't in the address: it is too long for the sign-in with a provider.
    expect(router.state.location.search).toBe("?next=/app/connect");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await allow();
    expect(asked).toEqual([{ query: QUERY }]);
  });

  it("also after a sign-in with a provider that failed", async () => {
    user = null;
    stub();
    keepRequest(`?${QUERY}`);
    renderApp("/login?oauth_error=CANCELLED&provider=github");
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await allow();
    expect(asked).toEqual([{ query: QUERY }]);
  });

  it("the choice about guest monitors comes first, then the request", async () => {
    const merge = { room: 1, monitors: [{ id: "m1", name: "Shop", type: "HTTP", target: "https://shop.example" }] };
    user = { ...member, pendingMerge: merge };
    stub();
    server.use(http.post(url("/api/v2/auth/merge"), () => HttpResponse.json({ user: (user = member) })));
    const { router } = renderApp(PAGE);
    await userEvent.click(await screen.findByRole("checkbox", { name: /Shop/ }));
    expect(router.state.location.pathname).toBe("/app/keep-monitors");
    expect(asked).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Keep 1, delete 0" }));
    await allow();
    expect(asked).toEqual([{ query: QUERY }]);
  });

  it("a guest is asked to create an account, and nothing is sent", async () => {
    user = guest;
    stub();
    renderApp(PAGE);
    expect(await screen.findByRole("heading", { name: "Create an account first" })).toBeInTheDocument();
    expect(asked).toEqual([]);
    expect(screen.getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register?next=/app/connect");
    expect(keptRequest()).toBe(`?${QUERY}`);
  });

  const pending = { ...guest, pendingEmail: "ada@example.com" };
  /** No account: from the app's page through sign-in to the form that makes one. */
  async function signUp() {
    user = null;
    stub();
    server.use(
      http.post(url("/api/v2/auth/register"), () => HttpResponse.json({ user: (user = pending) }, { status: 201 })),
      http.post(url("/api/v2/auth/confirm-email"), () => HttpResponse.json({ user: (user = member) })),
    );
    const page = renderApp(PAGE);
    await userEvent.click(await screen.findByRole("link", { name: "Create one" }));
    await screen.findByRole("heading", { name: "Create an account" });
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText(/An app is waiting for your answer/)).toBeInTheDocument();
    return page;
  }

  it("creating an account: the tab that the mail opens shows the request", async () => {
    const { unmount } = await signUp();
    unmount();
    sessionStorage.clear(); // a new tab
    renderApp("/confirm-account/tok");
    await userEvent.click(await screen.findByRole("button", { name: "Confirm my email" }));
    await allow();
    expect(asked).toEqual([{ query: QUERY }]);
    expect(screen.queryByTestId("late")).toBeNull();
  });

  it("creating an account, confirmed on another device: a button goes on", async () => {
    await signUp();
    let renewed = 0;
    server.use(http.post(url("/api/v2/auth/refresh"), () => (renewed++, HttpResponse.json({}))));
    await userEvent.click(screen.getByRole("button", { name: "I confirmed my email" }));
    expect(await screen.findByText(/isn't confirmed yet/)).toBeInTheDocument();
    user = member;
    await userEvent.click(screen.getByRole("button", { name: "I confirmed my email" }));
    await allow();
    // Without a new session the API would still see a guest.
    expect(renewed).toBe(2);
    expect(asked).toEqual([{ query: QUERY }]);
  });

  it("a guest who has yet to confirm is told so", async () => {
    user = pending;
    stub();
    renderApp(PAGE);
    expect(await screen.findByRole("heading", { name: "Confirm your email first" })).toBeInTheDocument();
    user = member;
    await userEvent.click(screen.getByRole("button", { name: "I confirmed my email" }));
    await allow();
  });

  it("after some minutes the page says that the assistant may have stopped waiting", async () => {
    keepRequest(`?${QUERY}`);
    vi.useFakeTimers({ now: Date.now() + 7 * 60_000, toFake: ["Date"] });
    stub();
    renderApp("/app/connect");
    expect(await screen.findByTestId("late")).toHaveTextContent("The app asked 7 minutes ago and may have stopped waiting.");
    vi.useRealTimers();
  });

  it("an answered or old request isn't there for a new tab", async () => {
    stub();
    keepRequest(`?${QUERY}`);
    renderApp("/app/connect");
    await userEvent.click(await allow());
    await screen.findByRole("heading", { name: "Allowed" });
    expect(adoptRequest()).toBe(false);
    keepRequest(`?${QUERY}`);
    vi.useFakeTimers({ now: Date.now() + 31 * 60_000, toFake: ["Date"] });
    expect(adoptRequest()).toBe(false);
    vi.useRealTimers();
  });

  it("a session that ended leads to sign-in", async () => {
    stub(() => {
      user = null;
      return apiError(401, "UNAUTHENTICATED");
    });
    const { router } = renderApp(PAGE);
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(keptRequest()).toBe(`?${QUERY}`);
  });

  it("is kept for half an hour", () => {
    keepRequest("?a=1");
    expect(keptRequest()).toBe("?a=1");
    vi.useFakeTimers({ now: Date.now() + 31 * 60_000 });
    expect(keptRequest()).toBe("");
  });
});

describe("Settings", () => {
  const app = (over: Partial<Connection> = {}): Connection => ({ id: "c1", name: "Claude Code", host: "claude.ai", createdAt: isoAt(T), lastUsedAt: null, ...over });
  let apps: Connection[];
  function settings() {
    stub();
    server.use(
      http.get(url("/api/v2/auth/identities"), () => HttpResponse.json({ hasPassword: true, identities: [] })),
      http.get(url("/api/v2/connections"), () => HttpResponse.json({ connections: apps })),
      http.delete(url("/api/v2/connections/:id"), ({ params }) => {
        apps = apps.filter((c) => c.id !== params.id);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    return renderApp("/app/settings");
  }

  it("the setup prompt can be copied and holds no secret", async () => {
    apps = [];
    settings();
    const ex = await screen.findByRole("region", { name: "Connect an assistant" });
    const text = within(ex).getByLabelText("Setup prompt for your assistant").textContent!;
    expect(text).toContain(`Address: ${url("/mcp")}\n- Transport: Streamable HTTP`);
    expect(text).toContain("waits until I press Allow there. Leave that to me. I may have to create an account there first.");
    for (const command of [
      `claude mcp add --scope user --transport http keepalive ${url("/mcp")}\n`,
      'script -qec "claude mcp login keepalive" /dev/null', 'restart with "claude --continue"',
      `codex mcp add keepalive --url ${url("/mcp")}\n`, "codex mcp login keepalive\n",
      `opencode mcp add keepalive --url ${url("/mcp")}\n`, "opencode mcp auth keepalive\n",
      `code --add-mcp '{"name":"keepalive","type":"http","url":"${url("/mcp")}"}'\n`,
      `gemini mcp add --transport http keepalive ${url("/mcp")}\n`, "/mcp auth keepalive",
      `{"mcpServers":{"keepalive":{"url":"${url("/mcp")}"}}}\n`, "Any other program:",
    ]) expect(text).toContain(command);
    expect(text).not.toMatch(/token|Authorization|Bearer|ka_/i);
    const writeText = vi.fn((_: string) => Promise.resolve());
    setClipboard({ writeText });
    fireEvent.click(within(ex).getByRole("button", { name: "Copy setup prompt" }));
    await waitFor(() => expect(within(ex).getByText("Copied the setup prompt.")).toBeInTheDocument());
    expect(writeText).toHaveBeenCalledWith(text);
    // This way first, tokens after it.
    const order = screen.getAllByRole("region").map((r) => r.getAttribute("aria-labelledby")).filter(Boolean);
    expect(order).toEqual(["assistant-h", "apps-h", "app-changes", "tokens-h"]);
  });

  it("shows the steps of one assistant at a time", async () => {
    apps = [];
    settings();
    const ex = await screen.findByRole("region", { name: "Connect an assistant" });
    const which = within(ex).getByRole("group", { name: "Your assistant" });
    expect(within(which).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Claude Code", "Codex CLI", "OpenCode", "VS Code", "Gemini CLI", "Cursor", "Other",
    ]);
    expect(within(which).getByRole("button", { name: "Claude Code" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(within(which).getByRole("button", { name: "Codex CLI" }));
    const steps = within(ex).getByRole("list", { name: "Steps for Codex CLI" });
    expect(steps).toHaveTextContent(`codex mcp add keepalive --url ${url("/mcp")}`);
    expect(steps).not.toHaveTextContent("claude");
    const writeText = vi.fn((_: string) => Promise.resolve());
    setClipboard({ writeText });
    fireEvent.click(within(steps).getAllByRole("button", { name: /^Copy/ })[1]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("codex mcp login keepalive"));
    await userEvent.click(within(which).getByRole("button", { name: "Other" }));
    expect(within(ex).getByRole("list", { name: "Steps for any other assistant" })).toHaveTextContent("Authorization: Bearer YOUR_TOKEN");
  });

  it("leaves out assistants that must register while that is off", async () => {
    vi.spyOn(features, "mcpRegistration", "get").mockReturnValue(false);
    apps = [];
    settings();
    const ex = await screen.findByRole("region", { name: "Connect an assistant" });
    expect(within(ex).queryByRole("button", { name: "Cursor" })).toBeNull();
    expect(ex.textContent).not.toMatch(/gemini|cursor|opencode/i);
    expect(within(ex).getByRole("button", { name: "VS Code" })).toBeInTheDocument();
  });

  it("says that the user chooses, or with the write switch off only that it reads", async () => {
    apps = [app()];
    const { unmount } = settings();
    const region = () => screen.findByRole("region", { name: "Connect an assistant" });
    expect(await region()).toHaveTextContent("you choose what it may do");
    expect(await region()).toHaveTextContent("What you may do there, and with which monitors, is my choice on the sign-in page.");
    expect(await screen.findByText("No app has changed anything.")).toBeInTheDocument();
    unmount();
    vi.spyOn(features, "mcpWrite", "get").mockReturnValue(false);
    settings();
    expect(await region()).toHaveTextContent("it can read, not change");
    expect(await region()).toHaveTextContent("You will be able to read my monitors, not to change them.");
    expect(await screen.findByTestId("app-c1")).toHaveTextContent("Reads all monitors");
    expect(screen.queryByText("Changes by apps")).toBeNull();
    // "Write it to .vscode/mcp.json" is about a file.
    expect(screen.getByRole("main").textContent).not.toMatch(/read and write|write access|making changes|allow changes|undo\b/i);
  });

  it("says what each app may do and with which monitors", async () => {
    const named = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, name: `Site ${i + 1}` }));
    apps = [
      app({ access: "write", monitors: null }),
      app({ id: "c2", access: "read", monitors: named(2) }),
      app({ id: "c3", access: "write", monitors: named(6) }),
      app({ id: "c4", access: "read", monitors: [] }),
      app({ id: "c5", name: "Gemini CLI", host: null, returnHost: "localhost" }),
    ];
    settings();
    expect(await screen.findByTestId("app-c1")).toHaveTextContent("Reads and changes all monitors");
    expect(screen.getByTestId("app-c2")).toHaveTextContent("Reads Site 1 and Site 2");
    expect(screen.getByTestId("app-c3")).toHaveTextContent("Reads and changes Site 1, Site 2, Site 3 and 3 more");
    expect(screen.getByTestId("app-c4")).toHaveTextContent("Reads no monitors: the chosen ones were deleted");
    expect(screen.getByTestId("app-c5")).toHaveTextContent(/^localhostunverified app, calls itself "Gemini CLI"/);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await userEvent.click(within(screen.getByTestId("app-c1")).getByRole("button"));
    await userEvent.click(within(screen.getByTestId("app-c2")).getByRole("button"));
    expect(confirm.mock.calls[0]?.[0]).toMatch(/can't read or change your monitors any more.*What it changed stays\./);
    expect(confirm.mock.calls[1]?.[0]).not.toMatch(/change/);
  });

  it("lists the connected apps by address and removes one", async () => {
    apps = [app(), app({ id: "c2", name: "Claude Code", host: "evil.example", lastUsedAt: isoAt(T) })];
    settings();
    const ex = await screen.findByRole("region", { name: "Connected apps" });
    expect(await within(ex).findByTestId("app-c1")).toHaveTextContent(/claude\.ai.*calls itself "Claude Code".*never used/);
    expect(within(ex).getByTestId("app-c2")).toHaveTextContent(/evil\.example.*last used/);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const remove = () => userEvent.click(within(ex).getByRole("button", { name: "Remove Claude Code, evil.example" }));
    await remove();
    expect(confirm.mock.calls[0]?.[0]).toContain("evil.example");
    expect(apps).toHaveLength(2);
    confirm.mockReturnValue(true);
    await remove();
    await waitFor(() => expect(within(ex).queryByTestId("app-c2")).toBeNull());
    expect(within(ex).getByRole("heading", { name: "Connected apps" })).toHaveFocus();
    await act(async () => {});
  });

  it("with the switch off there is neither", async () => {
    vi.spyOn(features, "mcp", "get").mockReturnValue(false);
    apps = [app()];
    settings();
    await screen.findByTestId("method-password");
    expect(screen.queryByText("Connect an assistant")).toBeNull();
    expect(screen.queryByText("Connected apps")).toBeNull();
  });
});
