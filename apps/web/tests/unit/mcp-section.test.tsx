// The MCP section of the landing page: true examples, what it says with each switch, and its motion.
import { join } from "node:path";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { z } from "zod";
import { features } from "../../src/features";
import { EXAMPLES, print } from "../../src/landing/mcpExamples";
import { McpExchange, WORKS_WITH } from "../../src/landing/McpExchange";
import { MotionProvider, MotionToggle } from "../../src/landing/motion";
import { setClipboard } from "../clipboard";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

const WRITE = /write|create_monitor|update_monitor|pause_monitor|resume_monitor|acknowledge_incident|undo|20 changes/i;
const ADDRESS = "http://localhost:3000/mcp";

const flag = (name: "mcp" | "mcpWrite", on: boolean) => vi.spyOn(features, name, "get").mockReturnValue(on);

beforeEach(() => {
  localStorage.clear();
  server.use(
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] })),
    http.get(url("/api/v2/accuracy"), () => apiError(503, "UNAVAILABLE")),
    http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
    http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
  );
});

const section = () => document.getElementById("mcp")!;
const loaded = () => screen.findByRole("group", { name: "Question" });

function exhibit() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <MotionProvider>
          <McpExchange />
          <MotionToggle />
        </MotionProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("the example answers", () => {
  let v: Record<string, z.ZodObject>;
  beforeAll(async () => {
    // Not a literal, so that this package's type check doesn't take in the API and its generated client.
    const views = join(import.meta.dirname, "../../../api/src/mcp/views.ts");
    v = (await import(/* @vite-ignore */ views)) as typeof v;
  });
  // Around the views as in apps/api/src/mcp/server.ts.
  const schemas = (): Record<string, z.ZodObject> => ({
    list_monitors: z.object({ monitors: z.array(v.monitorSummary!), total: z.number(), truncated: z.boolean() }),
    list_incidents: z.object({ incidents: z.array(v.incidentSummary!), truncated: z.boolean() }),
    get_incident: z.object({ incident: v.incidentDetail! }),
  });

  it.each(EXAMPLES)("$tool: every field of the API, in its order, and no other", ({ tool, answer }) => {
    // Parsing fails on a missing field and drops an unknown one, at every depth.
    expect(JSON.stringify(schemas()[tool]!.parse(answer))).toBe(JSON.stringify(answer));
  });

  it.each(EXAMPLES)("$tool: prints the whole answer as JSON", (example) => {
    const text = print({ ...example, folded: [] }).flatMap((l) => l.tokens.map((t) => t.text)).join("");
    expect(JSON.parse(text)).toEqual(example.answer);
  });

  it.each(EXAMPLES)("$tool: every phrase comes from fields that are there", ({ answer, phrases }) => {
    for (const p of phrases) {
      for (const path of p.from) {
        const found = path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], answer);
        expect(found, path).toBeDefined();
        if (p.quote) expect(found).toContain(p.quote);
        if (p.aside) expect(p.aside).toBe(`${(found as { ms: number }).ms} ms`);
      }
    }
  });

  it("the times agree with each other", () => {
    const i = (EXAMPLES[1]!.answer.incidents as Record<string, string>[])[0]!;
    const ms = (a: string, b: string) => Date.parse(i[b]!) - Date.parse(i[a]!);
    expect(ms("firstFailureAt", "openedAt")).toBe(i.timeToDetectMs);
    expect(ms("openedAt", "resolvedAt")).toBe(i.durationMs);
  });
});

describe("on the landing page", () => {
  it("stands between Live results and the KeepaliveBot section, with a link to it", async () => {
    flag("mcpWrite", false);
    renderApp("/");
    await loaded();
    const ids = [...document.querySelectorAll("section[id]")].map((x) => x.id);
    expect(ids.slice(ids.indexOf("live"), ids.indexOf("bot") + 1)).toEqual(["live", "mcp", "bot"]);
    for (const link of screen.getAllByRole("link", { name: "MCP" })) expect(link).toHaveAttribute("href", "#mcp");
    expect(section()).toHaveTextContent("five read-only tools");
    expect(section()).toHaveTextContent("Up to 300 requests per 15 minutes per user.");
    expect(section()).toHaveTextContent(ADDRESS);
    expect(within(section()).getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register?next=/app/settings");
  });

  it("is not there with mcp off, and neither are the links", () => {
    flag("mcp", false);
    renderApp("/");
    expect(section()).toBeNull();
    expect(screen.queryByRole("link", { name: "MCP" })).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/\bMCP\b|coding assistant/);
  });

  it("with mcpWrite off nothing is said about writing, whichever question is chosen", async () => {
    flag("mcpWrite", false);
    renderApp("/");
    for (const b of within(await loaded()).getAllByRole("button")) {
      await userEvent.click(b);
      // "Answer written from it" is about the answer's words.
      expect(section().outerHTML.replaceAll("Answer written from it", "").replaceAll(/class="[^"]*"/g, "")).not.toMatch(WRITE);
    }
  });

  it("with mcpWrite on it shows the choice, Read only first, and the limits", async () => {
    flag("mcpWrite", true);
    renderApp("/");
    await loaded();
    const choice = within(screen.getByRole("group", { name: "Access chosen on the Allow page" }));
    expect(choice.getByRole("button", { name: "Read only" })).toHaveAttribute("aria-pressed", "true");
    expect(section()).toHaveTextContent("Not allowed while Read only is chosen.");
    await userEvent.click(choice.getByRole("button", { name: "Read and write" }));
    expect(section()).toHaveTextContent("at most 20 changes an hour per connection");
    for (const t of ["create_monitor", "update_monitor", "pause_monitor", "resume_monitor", "acknowledge_incident"]) {
      expect(within(section()).getByText(t)).toBeInTheDocument();
    }
    expect(section()).not.toHaveTextContent("read-only tools");
    // Such a connection gets no summary and no deploy version. The example shows both, so it says which one it is.
    expect(section()).toHaveTextContent("Example on a read-only connection");
    expect(section()).toHaveTextContent("With write access, answers leave out text written by the monitored site or a deploy.");
  });

  it("sends a member to Settings", async () => {
    server.use(http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })));
    renderApp("/");
    await loaded();
    expect(await screen.findByRole("link", { name: "Set it up in Settings" })).toHaveAttribute("href", "/app/settings");
  });
});

describe("the exhibit", () => {
  const active = (c: HTMLElement) => c.querySelector<HTMLElement>(".exchange.active")!;
  const hidden = (el: HTMLElement) => el.querySelectorAll(".rest, .row:not(.in), .phrase:not(.in)").length;

  function everythingVisible() {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private cb: IntersectionObserverCallback) {}
        observe(target: Element) {
          this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        disconnect() {}
      },
    );
  }

  it("reduced motion: a complete still frame, also after choosing another question", async () => {
    everythingVisible();
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q }));
    const { container } = exhibit();
    expect(active(container)).toHaveTextContent("Which of my monitors are down, and why?");
    expect(hidden(active(container))).toBe(0);
    await userEvent.click(screen.getByRole("button", { name: "Deploy before it" }));
    expect(active(container)).toHaveTextContent("Was there a deploy before it?");
    expect(hidden(active(container))).toBe(0);
    vi.unstubAllGlobals();
  });

  it("plays each question to its end, then the next, and stops at the still frame when paused", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    everythingVisible();
    const { container } = exhibit();
    expect(hidden(active(container))).toBeGreaterThan(10);
    const complete = new Set<string>();
    for (let i = 0; i < 500; i++) {
      act(() => void vi.advanceTimersByTime(100));
      if (hidden(active(container)) === 0) complete.add(active(container).dataset.example!);
    }
    expect([...complete]).toEqual(["list_monitors", "list_incidents", "get_incident"]);
    act(() => screen.getByRole("button", { name: "Pause motion" }).click());
    expect(hidden(active(container))).toBe(0);
    vi.unstubAllGlobals();
  });

  it("works from the keyboard, and has the exchange as text for screen readers", async () => {
    const { container } = exhibit();
    const text = container.querySelector(".vh")!;
    expect(text).toHaveTextContent('Call: list_monitors {"status": "DOWN"}. Answer: Shop checkout is down since 14:06 UTC.');
    await userEvent.tab();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Last incident" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Last incident" })).toHaveAttribute("aria-pressed", "true");
    expect(text).toHaveTextContent("Question: When did the last incident start and end?");
    await userEvent.tab();
    await userEvent.keyboard(" ");
    expect(text).toHaveTextContent("Question: Was there a deploy before it?");
  });

  it("copies the address", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    exhibit();
    act(() => screen.getByRole("button", { name: "Copy address" }).click());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Copied the address."));
    expect(writeText).toHaveBeenCalledWith(ADDRESS);
  });

  it("names assistants only when the list has some", () => {
    const { container } = exhibit();
    expect(container.querySelector("[data-works-with]") !== null).toBe(WORKS_WITH.length > 0);
  });
});
