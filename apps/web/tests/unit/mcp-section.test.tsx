// The MCP section of the landing page: the shared setup prompt, copying it, what it says with each switch, its motion.
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentPrompt } from "../../src/components/assistants";
import { features } from "../../src/features";
import { setClipboard } from "../clipboard";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

const ADDRESS = "http://localhost:3000/mcp";
const flag = (name: "mcp" | "mcpWrite" | "mcpRegistration", on: boolean) => vi.spyOn(features, name, "get").mockReturnValue(on);

beforeEach(() => {
  localStorage.clear();
  flag("mcpWrite", false);
  flag("mcpRegistration", false);
  server.use(
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] })),
    http.get(url("/api/v2/accuracy"), () => apiError(503, "UNAVAILABLE")),
    http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
    http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const section = () => document.getElementById("mcp")!;
const button = (name: string) => within(section()).getByRole("button", { name });
const prompt = () => document.getElementById("mcp-prompt")!;

describe("the section", () => {
  it("stands between Live results and the KeepaliveBot section, with a link to it", () => {
    renderApp("/");
    const ids = [...document.querySelectorAll("section[id]")].map((x) => x.id);
    expect(ids.slice(ids.indexOf("live"), ids.indexOf("bot") + 1)).toEqual(["live", "mcp", "bot"]);
    for (const link of screen.getAllByRole("link", { name: "MCP" })) expect(link).toHaveAttribute("href", "#mcp");
    expect(within(section()).getByRole("heading", { level: 2, name: "MCP server for your uptime monitors" })).toBeInTheDocument();
  });

  it("is not there with mcp off, and neither are the links", () => {
    flag("mcp", false);
    renderApp("/");
    expect(section()).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/\bMCP\b|coding assistant/);
  });

  it("names only assistants that can connect with what is switched on", () => {
    const names = () => within(section()).getAllByRole("listitem").map((li) => li.textContent);
    const { unmount } = renderApp("/");
    expect(names()).toEqual(["Claude Code", "Codex CLI", "Visual Studio Code"]);
    expect(prompt()).not.toHaveTextContent(/OpenCode|Gemini|Cursor/);
    unmount();
    flag("mcpRegistration", true);
    renderApp("/");
    expect(names()).toEqual(["Claude Code", "Codex CLI", "OpenCode", "Visual Studio Code", "Gemini CLI"]);
  });

  it("with mcpWrite off nothing is said about changing anything, and with it on the limits are there", () => {
    const { unmount } = renderApp("/");
    expect(prompt()).toHaveTextContent("You will be able to read my monitors, not to change them.");
    expect(section().textContent!.replace(prompt().textContent!, "")).not.toMatch(/write|change|created|undo/i);
    unmount();
    flag("mcpWrite", true);
    renderApp("/");
    expect(prompt()).toHaveTextContent("is my choice on the sign-in page");
    expect(prompt()).not.toHaveTextContent("not to change them");
    expect(section()).toHaveTextContent("and change monitors if you allow it");
    expect(section()).toHaveTextContent("Read only is selected first.");
    expect(section()).toHaveTextContent("At most 20 changes an hour per connection.");
  });

  it("says that an account is needed, also to a guest, and shows a member the way to Settings", async () => {
    const { unmount } = renderApp("/");
    expect(button("Copy prompt")).toHaveAccessibleDescription(/You need an account first\..*A guest account can't connect\./);
    expect(within(section()).getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register?next=/app/settings");
    unmount();
    let user: object = guest;
    server.use(http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })));
    const second = renderApp("/");
    await waitFor(() => expect(second.queryClient.getQueryState(["me"])?.status ?? "success").toBe("success"));
    expect(section()).toHaveTextContent("You need an account first.");
    second.unmount();
    user = member;
    renderApp("/");
    expect(await within(await screen.findByRole("region", { name: /^MCP/ })).findByRole("link", { name: "Settings" })).toHaveAttribute("href", "/app/settings");
    expect(section()).not.toHaveTextContent("You need an account first.");
  });
});

describe("copying", () => {
  it.each([false, true])("copies the prompt that Settings shows, all of it (write: %s)", async (write) => {
    flag("mcpWrite", write);
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    server.use(http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })));
    const { router } = renderApp("/");
    expect(prompt().textContent).toBe(currentPrompt());
    button("Copy prompt").focus();
    await userEvent.keyboard("{Enter}");
    expect(await within(section()).findByText("Copied the setup prompt. Now paste it into your assistant.")).toHaveAttribute("role", "status");
    expect(writeText.mock.calls).toEqual([[currentPrompt()]]);
    await act(() => router.navigate("/app/settings"));
    expect((await screen.findByLabelText("Setup prompt for your assistant")).textContent).toBe(currentPrompt());
  });

  it("when the browser refuses, the whole prompt is shown, focused and selected", async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error("no")) });
    renderApp("/");
    expect(within(prompt()).getByText(/It is a remote MCP server/)).not.toBeVisible();
    act(() => button("Copy prompt").click());
    expect(await within(section()).findByText("Copying isn't available here. The whole prompt is selected: copy it by hand.")).toBeVisible();
    expect(within(prompt()).getByText(/It is a remote MCP server/)).toBeVisible();
    expect(prompt()).toHaveFocus();
    expect(getSelection()!.toString()).toBe(currentPrompt());
    expect(section()).not.toHaveTextContent(/paste it into your assistant/);
  });

  it("opens and closes the whole prompt", async () => {
    renderApp("/");
    await userEvent.click(button("Show the whole prompt"));
    expect(within(prompt()).getByText(/It is a remote MCP server/)).toBeVisible();
    expect(button("Show less")).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(button("Show less"));
    expect(within(prompt()).getByText(/It is a remote MCP server/)).not.toBeVisible();
  });

  it("copies the server address", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    renderApp("/");
    act(() => button("Copy address").click());
    expect(await within(section()).findByText("Copied the address.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(ADDRESS);
  });
});

describe("motion", () => {
  let show: () => void;
  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        if (target.id === "mcp") show = () => this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
      unobserve() {}
    });
  });
  const waiting = () => section().querySelectorAll(".wait").length;

  it("shows the parts one after another, once, and ends as the still page", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    renderApp("/");
    expect(waiting()).toBe(4);
    act(() => show());
    const seen: number[] = [];
    for (let i = 0; i < 40; i++) {
      act(() => void vi.advanceTimersByTime(100));
      if (seen.at(-1) !== waiting()) seen.push(waiting());
    }
    expect(seen).toEqual([4, 3, 2, 1, 0]);
    expect(section().querySelector(".press")).toBeNull();
    act(() => show());
    expect(waiting()).toBe(0);
  });

  it("reduced motion shows everything at once", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }));
    renderApp("/");
    expect(waiting()).toBe(0);
  });

  it("pausing the page's motion, or going to the prompt by keyboard, shows everything", async () => {
    const { unmount } = renderApp("/");
    expect(waiting()).toBe(4);
    act(() => screen.getAllByRole("button", { name: "Pause motion" })[0]!.click());
    expect(waiting()).toBe(0);
    unmount();
    localStorage.clear();
    renderApp("/");
    expect(waiting()).toBe(4);
    act(() => button("Copy address").focus());
    await userEvent.tab();
    expect(button("Show the whole prompt")).toHaveFocus();
    expect(waiting()).toBe(0);
  });
});
