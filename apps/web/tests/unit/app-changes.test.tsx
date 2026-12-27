// "Changes by apps" in Settings, and the notice on the dashboard.
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppChange } from "../../src/api/types";
import { changeLines } from "../../src/components/changeWords";
import { features } from "../../src/features";
import { FakeEventSource } from "../fakeEventSource";
import { IID, isoAt, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

const change = (over: Partial<AppChange> = {}): AppChange => ({
  id: "ch1", at: isoAt(T), kind: "UPDATED", monitor: { id: MID, name: "Shop", deleted: false }, app: { name: "Claude Code", host: "claude.ai" },
  incidentId: null, changes: { intervalS: { from: 60, to: 300 } }, risky: true, undoneAt: null, undo: "possible", ...over,
});

let changes: AppChange[];
let unseen: number;
let asked: (string | null)[];
let undos: string[];
let seen: number;
let shownUpTo: unknown[];
let later: number;

function stub(user: object = member) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/auth/identities"), () => HttpResponse.json({ hasPassword: true, identities: [] })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
    http.get(url("/api/v2/app-changes"), ({ request }) => {
      const before = new URL(request.url).searchParams.get("before");
      asked.push(before);
      const from = before ? changes.findIndex((c) => c.id === before) + 1 : 0;
      return HttpResponse.json({ changes: changes.slice(from, from + 2), more: changes.length > from + 2, unseenRisky: unseen });
    }),
    http.post(url("/api/v2/app-changes/seen"), async ({ request }) => {
      seen++;
      shownUpTo.push(await request.json());
      unseen = later;
      return HttpResponse.json({ unseenRisky: unseen });
    }),
    http.post(url("/api/v2/app-changes/:id/undo"), ({ params }) => {
      undos.push(params.id as string);
      changes = changes.map((c) => (c.id === params.id ? { ...c, undo: "done", undoneAt: isoAt(T + 60_000) } : c));
      return HttpResponse.json({ change: changes.find((c) => c.id === params.id) });
    }),
  );
}

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  changes = [change()];
  unseen = 0;
  asked = [];
  undos = [];
  seen = 0;
  shownUpTo = [];
  later = 0;
});
afterEach(() => vi.unstubAllGlobals());

const row = (id = "ch1") => screen.findByTestId(`change-${id}`);

describe("the list", () => {
  it("says when, which app, which monitor and what changed", async () => {
    stub();
    renderApp("/app/settings");
    const r = await row();
    expect(r).toHaveTextContent(/12:00:00 UTC/);
    expect(r).toHaveTextContent('claude.aicalls itself "Claude Code"');
    expect(r).toHaveTextContent("Changed Shop");
    expect(within(r).getByRole("link", { name: "Shop" })).toHaveAttribute("href", `/app/monitors/${MID}`);
    expect(r).toHaveTextContent("Can hide an outage");
    expect(within(r).getByText("Interval")).toBeInTheDocument();
    expect(r).toHaveTextContent(/Every minute → changed to Every 5 minutes/);
  });

  it("tells the kinds apart, and what can be undone", async () => {
    changes = [
      change({ id: "a", kind: "PAUSED", changes: { paused: { from: false, to: true } } }),
      change({ id: "b", kind: "ACKNOWLEDGED", incidentId: IID, changes: {}, risky: false, undo: "never", app: { name: "Gemini CLI", host: null } }),
    ];
    stub();
    const { unmount } = renderApp("/app/settings");
    expect(await row("a")).toHaveTextContent(/Paused Shop.*Undo resumes it\./);
    expect(await row("a")).not.toHaveTextContent("true");
    const b = await row("b");
    expect(b).toHaveTextContent('unverified appcalls itself "Gemini CLI"');
    expect(b).toHaveTextContent(/Acknowledged an incident of Shop.*Can't be undone/);
    expect(b).not.toHaveTextContent("hide an outage");
    expect(within(b).getByRole("link", { name: "open the incident" })).toHaveAttribute("href", `/app/incidents/${IID}`);
    expect(within(b).queryByRole("button")).toBeNull();
    unmount();

    changes = [
      change({ id: "c", kind: "CREATED", risky: false, changes: { target: { from: null, to: "https://a.example/" }, quorum: { from: null, to: null } } }),
      change({ id: "d", undo: "changed", monitor: { id: MID, name: "Old", deleted: true } }),
    ];
    renderApp("/app/settings");
    const c = await row("c");
    expect(c).toHaveTextContent(/Created Shop.*Address.*https:\/\/a\.example\/.*Undo pauses it\./);
    expect(c).not.toHaveTextContent(/none|Majority/);
    const d = await row("d");
    expect(d).toHaveTextContent(/Old \(deleted\).*it was changed again since/);
    expect(within(d).queryByRole("link")).toBeNull();
    expect(within(d).queryByRole("button")).toBeNull();
  });

  it("undoes a change and says so in its place", async () => {
    stub();
    renderApp("/app/settings");
    await userEvent.click(within(await row()).getByRole("button", { name: /^Undo: Changed Shop/ }));
    const said = await within(await row()).findByText(/^Undone .*12:01:00 UTC$/);
    await waitFor(() => expect(said).toHaveFocus());
    expect(within(await row()).queryByRole("button")).toBeNull();
    expect(undos).toEqual(["ch1"]);
  });

  it("a refused Undo is explained at the change, and the list is read again", async () => {
    stub();
    server.use(http.post(url("/api/v2/app-changes/:id/undo"), () => {
      changes = [change({ undo: "changed" })];
      return apiError(409, "CHANGED_SINCE", "The interval was changed since");
    }));
    renderApp("/app/settings");
    await userEvent.click(within(await row()).getByRole("button"));
    expect(await within(await row()).findByRole("alert")).toHaveTextContent("The interval was changed since");
    await waitFor(async () => expect(await row()).toHaveTextContent("it was changed again since"));
    expect(within(await row()).queryByRole("button")).toBeNull();
  });

  it("shows older changes on demand", async () => {
    changes = ["a", "b", "c"].map((id) => change({ id }));
    stub();
    renderApp("/app/settings");
    await row("a");
    expect(screen.queryByTestId("change-c")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show older" }));
    await row("c");
    expect(asked).toEqual([null, "b"]);
    expect(screen.queryByRole("button", { name: "Show older" })).toBeNull();
  });

  it("stays while there are changes after the write switch went off, and not with all of it off", async () => {
    vi.spyOn(features, "mcpWrite", "get").mockReturnValue(false);
    stub();
    const { unmount } = renderApp("/app/settings");
    await row();
    unmount();
    changes = [];
    const none = renderApp("/app/settings");
    await screen.findByText("No connected apps yet.");
    expect(screen.queryByText("Changes by apps")).toBeNull();
    none.unmount();
    vi.spyOn(features, "mcp", "get").mockReturnValue(false);
    asked = [];
    renderApp("/app/settings");
    await screen.findByTestId("method-password");
    expect(asked).toEqual([]);
  });

  it("an older API without the list shows an error only where writing is offered", async () => {
    vi.spyOn(features, "mcpWrite", "get").mockReturnValue(false);
    stub();
    server.use(http.get(url("/api/v2/app-changes"), () => apiError(404, "NOT_FOUND")));
    renderApp("/app/settings");
    await screen.findByText("No connected apps yet.");
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("seen", () => {
  it("counts only once the list is on the screen", async () => {
    let show = () => {};
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        if (target.getAttribute("aria-label") !== "Changes by apps") return;
        show = () => this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
      unobserve() {}
    });
    unseen = 1;
    stub();
    renderApp("/app/settings");
    await row();
    await act(async () => {});
    expect(seen).toBe(0);
    act(() => show());
    await waitFor(() => expect(seen).toBe(1));
  });

  it("the dashboard says how many, links to the list, and stops after it was opened", async () => {
    unseen = 2;
    changes = [change({ id: "new" }), change()];
    stub();
    const { router } = renderApp("/app");
    const notice = await screen.findByRole("status", { name: "Changes by apps" });
    expect(notice).toHaveTextContent("Apps changed 2 settings that can hide an outage.");
    expect(asked).toEqual([null]);
    await userEvent.click(within(notice).getByRole("link", { name: "See the changes" }));
    await row();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Changes by apps" })).toHaveFocus());
    await waitFor(() => expect(shownUpTo).toEqual([{ newest: "new" }]));
    await act(() => router.navigate("/app"));
    await screen.findByTestId(`monitor-row-${MID}`);
    expect(screen.queryByRole("status", { name: "Changes by apps" })).toBeNull();
  });

  it("the notice stays for changes that weren't on the page", async () => {
    // One came after the list was loaded.
    [unseen, later] = [1, 1];
    stub();
    const { router, unmount } = renderApp("/app/settings");
    await row();
    await waitFor(() => expect(seen).toBe(1));
    await act(() => router.navigate("/app"));
    expect(await screen.findByRole("status", { name: "Changes by apps" })).toHaveTextContent("An app changed a setting");
    unmount();
    // More than one page of them: the rest has to be loaded first.
    [unseen, later, seen] = [3, 0, 0];
    changes = [change({ id: "a" }), change({ id: "b" }), change({ id: "c" })];
    renderApp("/app/settings");
    await row("a");
    await act(async () => {});
    expect(seen).toBe(0);
    await userEvent.click(screen.getByRole("button", { name: "Show older" }));
    await waitFor(() => expect(shownUpTo.at(-1)).toEqual({ newest: "a" }));
  });

  it("the dashboard says nothing without such changes, for guests, with the switch off, or when the API doesn't know", async () => {
    stub();
    const quiet = async () => {
      const { unmount } = renderApp("/app");
      await screen.findByTestId(`monitor-row-${MID}`);
      await act(async () => {});
      expect(screen.queryByRole("status", { name: "Changes by apps" })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      unmount();
    };
    await quiet();
    unseen = 2;
    asked = [];
    stub(guest);
    await quiet();
    stub();
    const mcp = vi.spyOn(features, "mcp", "get").mockReturnValue(false);
    await quiet();
    expect(asked).toEqual([]);
    mcp.mockRestore();
    server.use(http.get(url("/api/v2/app-changes"), () => apiError(404, "NOT_FOUND")));
    await quiet();
  });
});

describe("the words of a change", () => {
  const city = (c: string) => ({ fra: "Frankfurt", iad: "Virginia" })[c] ?? c;
  const say = (field: string, from: unknown, to: unknown) => {
    const [l] = changeLines({ [field]: { from, to } }, city);
    return [l!.label, l!.from, l!.to];
  };
  it.each([
    ["regions", ["fra", "iad"], ["fra"], ["Check from", "Frankfurt and Virginia", "Frankfurt"]],
    ["quorum", null, 3, ["Cities that must agree", "Majority", "3"]],
    ["expectStatus", [[200, 399]], [[200, 299], [404, 404]], ["Expected status", "200-399", "200-299, 404"]],
    ["maxLatencyMs", 800, null, ["Max latency", "800 ms", "No limit"]],
    ["timeoutMs", 10_000, 30_000, ["Timeout", "10000 ms", "30000 ms"]],
    ["keywordMode", "CONTAINS", "NOT_CONTAINS", ["The page must", "contain it", "not contain it"]],
    ["periodS", 86_400, 172_800, ["How often it runs", "Every day", "Every 2 days"]],
    ["graceS", 0, 3600, ["How long to wait before alerting", "Don't wait", "1 hour"]],
    ["cronExpr", null, "0 3 * * *", ["Cron expression", "none", "0 3 * * *"]],
    // Nothing is left out, and odd values don't break the page.
    ["somethingNew", { a: 1 }, true, ["somethingNew", '{"a":1}', "true"]],
    ["constructor", 1, 2, ["constructor", "1", "2"]],
    ["regions", "fra", [["x"]], ["Check from", "fra", '["x"]']],
  ])("%s", (field, from, to, words) => expect(say(field, from, to)).toEqual(words));
});
