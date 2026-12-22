import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentDetail, StatusPage } from "../../src/api/types";
import { features } from "../../src/features";
import { FakeEventSource } from "../fakeEventSource";
import { IID, incidentDetail, isoAt, MID, MID2, PID, regions, statusPage, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

const MID3 = "88888888-8888-4888-8888-888888888888";
const ONE = `/api/v2/status-pages/${PID}`;

let pages: StatusPage[];
let patches: unknown[];
let puts: { monitors: { monitorId: string; displayName: string }[] }[];

function stub(user: object = member) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () =>
      HttpResponse.json({ monitors: [summary(MID, "Shop"), summary(MID2, "billing-db-internal"), summary(MID3, "Search")] }),
    ),
    http.get(url("/api/v2/status-pages"), () => HttpResponse.json({ statusPages: pages })),
    http.get(url(ONE), () => (pages[0] ? HttpResponse.json({ statusPage: pages[0] }) : apiError(404, "NOT_FOUND"))),
    http.patch(url(ONE), async ({ request }) => {
      const patch = (await request.json()) as Partial<StatusPage>;
      patches.push(patch);
      pages = [{ ...pages[0]!, ...patch, url: `https://status.example.com/${patch.slug ?? pages[0]!.slug}` }];
      return HttpResponse.json({ statusPage: pages[0] });
    }),
    http.put(url(`${ONE}/monitors`), async ({ request }) => {
      const body = (await request.json()) as (typeof puts)[number];
      puts.push(body);
      pages = [{ ...pages[0]!, monitors: body.monitors.map((m, position) => ({ ...m, position })) }];
      return HttpResponse.json({ statusPage: pages[0] });
    }),
  );
}

const three = () =>
  statusPage({
    monitors: [MID, MID2, MID3].map((monitorId, position) => ({ monitorId, displayName: `Service ${position + 1}`, position })),
  });

async function openEditor() {
  const app = renderApp(`/app/status-pages/${PID}`);
  await screen.findByLabelText("Public name for Shop");
  return app;
}
const order = () => screen.getAllByRole("textbox", { name: /^Public name for/ }).map((i) => (i as HTMLInputElement).value);
const button = (name: string | RegExp) => screen.getByRole("button", { name });

describe("status pages", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    pages = [statusPage()];
    patches = [];
    puts = [];
    stub();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("edits names and order", async () => {
    await openEditor();
    await userEvent.selectOptions(screen.getByLabelText("Add a monitor"), "billing-db-internal");
    await userEvent.click(button("Add"));
    // Never the private name: a neutral one, ready to be replaced.
    const added = screen.getByLabelText("Public name for billing-db-internal");
    expect(added).toHaveValue("Service 2");
    expect(added).toHaveFocus();
    await userEvent.clear(added);
    await userEvent.type(added, "Payments");
    await userEvent.click(button("Move up: billing-db-internal"));
    expect(order()).toEqual(["Payments", "Service 1"]);
    await userEvent.click(button("Save the list"));
    await waitFor(() =>
      expect(puts).toEqual([{ monitors: [{ monitorId: MID2, displayName: "Payments" }, { monitorId: MID, displayName: "Service 1" }] }]),
    );
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(order()).toEqual(["Payments", "Service 1"]);
  });

  it("warns before publishing which names become public", async () => {
    pages = [
      statusPage({
        monitors: [
          { monitorId: MID, displayName: "Shop", position: 0 },
          { monitorId: MID2, displayName: "Payments", position: 1 },
        ],
      }),
    ];
    await openEditor();
    await userEvent.click(button("Publish"));
    const check = await screen.findByRole("group", { name: "This becomes public" });
    expect(check).toHaveFocus();
    expect(patches).toEqual([]);
    expect(check).toHaveTextContent("https://status.example.com/acme");
    const rows = within(check).getAllByRole("row").slice(1);
    expect(rows.map((r) => [...(r as HTMLTableRowElement).cells].map((c) => c.textContent))).toEqual([
      ["Shop", "Shop (the same as your own name)"],
      ["billing-db-internal", "Payments"],
    ]);
    await userEvent.click(within(check).getByRole("button", { name: "Cancel" }));
    expect(patches).toEqual([]);
    expect(button("Publish")).toHaveFocus();

    await userEvent.click(button("Publish"));
    await userEvent.click(await screen.findByRole("button", { name: "Publish the page" }));
    expect(await screen.findByRole("link", { name: "View page" })).toHaveAttribute("href", "https://status.example.com/acme");
    expect(patches).toEqual([{ published: true }]);
  });

  it("shows the names the server has when it asks, not the ones loaded earlier", async () => {
    await openEditor();
    pages = [statusPage({ monitors: [{ monitorId: MID, displayName: "Renamed elsewhere", position: 0 }] })];
    await userEvent.click(button("Publish"));
    expect(await screen.findByRole("group", { name: "This becomes public" })).toHaveTextContent("Renamed elsewhere");
  });

  it("explains that unpublishing takes up to two minutes", async () => {
    pages = [statusPage({ published: true })];
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await openEditor();
    await userEvent.click(button("Unpublish"));
    expect(confirm.mock.calls[0]![0]).toContain("It can take two minutes to disappear");
    expect(patches).toEqual([]);
    confirm.mockReturnValue(true);
    await userEvent.click(button("Unpublish"));
    expect(await screen.findByText(/^Unpublished\. It can take two minutes to disappear/)).toBeInTheDocument();
    expect(patches).toEqual([{ published: false }]);
    expect(screen.queryByRole("link", { name: "View page" })).toBeNull();
  });

  it("guests see why it isn't available", async () => {
    stub(guest);
    for (const path of ["/app/status-pages", `/app/status-pages/${PID}`]) {
      const app = renderApp(path);
      expect(await screen.findByText(/Status pages need an account/)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register");
      expect(screen.queryByRole("textbox")).toBeNull();
      app.unmount();
    }
  });

  it("asks before a new name goes onto a page that is already public", async () => {
    pages = [statusPage({ published: true })];
    await openEditor();
    await userEvent.selectOptions(screen.getByLabelText("Add a monitor"), "Search");
    await userEvent.click(button("Add"));
    await userEvent.click(button("Save the list"));
    const check = await screen.findByRole("group", { name: "These names become public when you save" });
    expect(within(check).getAllByRole("row").slice(1).map((r) => r.textContent)).toEqual(["SearchService 2"]);
    expect(puts).toEqual([]);
    await userEvent.click(within(check).getByRole("button", { name: "Save and make public" }));
    await waitFor(() => expect(puts).toHaveLength(1));
  });

  it("moves with the keyboard, keeps the focus and says the new position", async () => {
    pages = [three()];
    await openEditor();
    expect(button("Move up: Shop")).toBeDisabled();
    expect(button("Move down: Search")).toBeDisabled();
    button("Move down: Shop").focus();
    await userEvent.keyboard("{Enter}");
    expect(button("Move down: Shop")).toHaveFocus();
    expect(screen.getByText("Shop is now 2 of 3.")).toHaveAttribute("role", "status");
    await userEvent.keyboard("{Enter}");
    // The pressed button is off at the end, so its neighbour has the focus.
    expect(button("Move down: Shop")).toBeDisabled();
    expect(button("Move up: Shop")).toHaveFocus();
    expect(order()).toEqual(["Service 2", "Service 3", "Service 1"]);
    await userEvent.click(button("Remove: Search"));
    expect(screen.getByText("Search was removed from the list.")).toBeInTheDocument();
    expect(button("Remove: Shop")).toHaveFocus();
  });

  it("publishing waits for saved changes, and a blank name isn't sent", async () => {
    await openEditor();
    await userEvent.clear(screen.getByLabelText("Public name for Shop"));
    expect(button("Publish")).toBeDisabled();
    expect(screen.getByText(/Save your changes first/)).toBeInTheDocument();
    await userEvent.click(button("Save the list"));
    expect(screen.getByLabelText("Public name for Shop")).toHaveAccessibleDescription(/Enter the name visitors see/);
    expect(screen.getByLabelText("Public name for Shop")).toHaveFocus();
    expect(puts).toEqual([]);
  });

  it("puts each refusal at its field", async () => {
    await openEditor();
    const address = screen.getByLabelText("Address");
    await userEvent.clear(address);
    await userEvent.type(address, "taken");
    expect(screen.getByText(/stays reserved for you for 30 days/)).toBeInTheDocument();
    server.use(http.patch(url(ONE), () => apiError(409, "SLUG_TAKEN")));
    await userEvent.click(button("Save title and address"));
    await waitFor(() => expect(address).toHaveAccessibleDescription(/already taken/));
    expect(address).toHaveValue("taken");
    server.use(http.patch(url(ONE), () => apiError(400, "VALIDATION_FAILED", "x", [{ path: ["slug"], message: "This address is reserved" }])));
    await userEvent.click(button("Save title and address"));
    await waitFor(() => expect(address).toHaveAccessibleDescription(/This address is reserved/));

    server.use(
      http.put(url(`${ONE}/monitors`), () =>
        apiError(400, "VALIDATION_FAILED", "x", [{ path: ["monitors", 0, "displayName"], message: "x" }]),
      ),
    );
    await userEvent.type(screen.getByLabelText("Public name for Shop"), "x");
    await userEvent.click(button("Save the list"));
    await waitFor(() => expect(screen.getByLabelText("Public name for Shop")).toHaveAccessibleDescription(/1 to 100 characters/));
    server.use(http.put(url(`${ONE}/monitors`), () => apiError(403, "DEMO_MONITOR_READONLY")));
    await userEvent.click(button("Save the list"));
    expect(await screen.findByText(/Demo monitors can't be on a status page/)).toBeInTheDocument();
  });

  it("a lost connection is not a save, and the changes stay", async () => {
    await openEditor();
    server.use(http.put(url(`${ONE}/monitors`), () => HttpResponse.error()));
    await userEvent.type(screen.getByLabelText("Public name for Shop"), "00");
    await userEvent.click(button("Save the list"));
    expect(await screen.findByRole("alert")).toHaveTextContent("No answer came");
    expect(screen.queryByText("Saved.")).toBeNull();
    expect(order()).toEqual(["Service 100"]);
  });

  it("a publish that was carried out although the answer got lost is shown as published", async () => {
    await openEditor();
    server.use(
      http.patch(url(ONE), () => {
        pages = [{ ...pages[0]!, published: true }];
        return HttpResponse.error();
      }),
    );
    await userEvent.click(button("Publish"));
    await userEvent.click(await screen.findByRole("button", { name: "Publish the page" }));
    expect(await screen.findByRole("link", { name: "View page" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("group", { name: "This becomes public" })).toBeNull();
  });

  it("an edit closes the question before publishing, and saving doesn't bring it back", async () => {
    await openEditor();
    await userEvent.click(button("Publish"));
    await screen.findByRole("group", { name: "This becomes public" });
    await userEvent.type(screen.getByLabelText("Public name for Shop"), "0");
    expect(screen.queryByRole("group", { name: "This becomes public" })).toBeNull();
    await userEvent.click(button("Save the list"));
    await screen.findByText("Saved.");
    expect(screen.queryByRole("group", { name: "This becomes public" })).toBeNull();
    expect(patches).toEqual([]);
  });

  it("nothing is published when the page can't be read again first", async () => {
    await openEditor();
    server.use(http.get(url(ONE), () => HttpResponse.error()));
    await userEvent.click(button("Publish"));
    expect(await screen.findByRole("alert")).toHaveTextContent("nothing was published");
    expect(screen.queryByRole("group", { name: "This becomes public" })).toBeNull();
  });

  it("asks before unsaved changes are left behind", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { router } = await openEditor();
    await userEvent.type(screen.getByLabelText("Title"), "!");
    const nav = screen.getByRole("navigation", { name: "App" });
    await userEvent.click(within(nav).getByRole("link", { name: "Dashboard" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(router.state.location.pathname).toBe(`/app/status-pages/${PID}`);
    expect(screen.getByLabelText("Title")).toHaveValue("Acme status!");
    confirm.mockReturnValue(true);
    await userEvent.click(within(nav).getByRole("link", { name: "Dashboard" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/app"));
  });

  it("says plainly that this server can't publish", async () => {
    pages = [statusPage({ url: null })];
    await openEditor();
    expect(screen.getByText(/This server has no public address for status pages yet/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish" })).toBeNull();
  });

  it("creates a page, and says when no more fit", async () => {
    pages = [];
    let body: unknown;
    server.use(
      http.post(url("/api/v2/status-pages"), async ({ request }) => {
        body = await request.json();
        if ((body as { slug: string }).slug === "taken") return apiError(409, "SLUG_TAKEN");
        pages = [statusPage({ monitors: [] })];
        return HttpResponse.json({ statusPage: pages[0] }, { status: 201 });
      }),
    );
    const { router } = renderApp("/app/status-pages");
    await userEvent.type(await screen.findByLabelText("Title"), "Acme status");
    await userEvent.type(screen.getByLabelText("Address"), "taken");
    await userEvent.click(button("Create page"));
    await waitFor(() => expect(screen.getByLabelText("Address")).toHaveAccessibleDescription(/already taken/));
    await userEvent.clear(screen.getByLabelText("Address"));
    await userEvent.type(screen.getByLabelText("Address"), "acme");
    await userEvent.click(button("Create page"));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/status-pages/${PID}`));
    expect(body).toEqual({ title: "Acme status", slug: "acme" });
    expect(await screen.findByText(/No monitors on this page yet/)).toBeInTheDocument();

    pages = [statusPage(), statusPage({ id: MID3, slug: "two", title: "Two", published: true })];
    await userEvent.click(within(screen.getByRole("main")).getByRole("link", { name: "Status pages" }));
    expect(await screen.findByText(/An account can have at most 2 status pages/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create page" })).toBeNull();
  });

  it("deletes a page after saying what happens to its address", async () => {
    let deleted = 0;
    server.use(
      http.delete(url(ONE), () => {
        deleted++;
        pages = [];
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { router } = await openEditor();
    await userEvent.type(screen.getByLabelText("Title"), "!");
    await userEvent.click(button("Delete this page"));
    await waitFor(() => expect(router.state.location.pathname).toBe("/app/status-pages"));
    expect(deleted).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]![0]).toContain("30 days");
  });

  it("the menu entry follows the switch and isn't offered to guests", async () => {
    stub(guest);
    const asGuest = renderApp("/app/status-pages");
    await screen.findByText(/Status pages need an account/);
    expect(within(screen.getByRole("navigation", { name: "App" })).queryByRole("link", { name: "Status pages" })).toBeNull();
    asGuest.unmount();
    stub();
    const first = renderApp("/app/status-pages");
    const nav = () => screen.getByRole("navigation", { name: "App" });
    await screen.findByRole("heading", { name: "Status pages" });
    expect(within(nav()).getByRole("link", { name: "Status pages" })).toHaveAttribute("aria-current", "page");
    first.unmount();
    vi.spyOn(features, "statusPages", "get").mockReturnValue(false);
    renderApp("/app/status-pages");
    await screen.findByRole("heading", { name: "Status pages" });
    expect(within(nav()).queryByRole("link", { name: "Status pages" })).toBeNull();
  });
});

describe("public updates on an incident", () => {
  let inc: IncidentDetail;
  let posts: unknown[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T + 60_000);
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    inc = incidentDetail();
    posts = [];
    pages = [statusPage({ published: true })];
    stub();
    server.use(
      http.get(url(`/api/v2/incidents/${IID}`), () => HttpResponse.json({ incident: inc })),
      http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({ rounds: [] })),
      http.post(url(`/api/v2/incidents/${IID}/updates`), async ({ request }) => {
        const { message } = (await request.json()) as { message: string };
        posts.push(message);
        const update = { id: "90", at: isoAt(T + 60_000), kind: "STATUS_UPDATE", actor: "user" as const, data: { body: message } };
        inc = { ...inc, timeline: [...inc.timeline, update] };
        return HttpResponse.json({ update }, { status: 201 });
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const open = async () => {
    renderApp(`/app/incidents/${IID}`);
    return screen.findByLabelText("Message");
  };

  it("posts a public update from an incident", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const field = await open();
    const form = screen.getByRole("region", { name: "Post a public update" });
    expect(form).toHaveTextContent("Everyone with the page's address can read it");
    expect(form).toHaveTextContent("can't be edited or deleted");
    expect(form).toHaveTextContent("Service 1");
    await userEvent.type(field, "We are working on it.");
    await userEvent.click(button("Post update"));
    expect(posts).toEqual([]);
    expect(field).toHaveValue("We are working on it.");
    confirm.mockReturnValue(true);
    await userEvent.dblClick(button("Post update"));
    await waitFor(() => expect(field).toHaveValue(""));
    expect(posts).toEqual(["We are working on it."]);
    expect(confirm.mock.calls[0]![0]).toContain("can't be edited or deleted");
    const ledger = screen.getByRole("table", { name: "Events" });
    expect(await within(ledger).findByText("Public update: We are working on it.")).toBeInTheDocument();
  });

  it("keeps the text when sending fails, and doesn't claim to know what happened", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    server.use(http.post(url(`/api/v2/incidents/${IID}/updates`), () => HttpResponse.error()));
    const field = await open();
    await userEvent.type(field, "Text to keep");
    await userEvent.click(button("Post update"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/No answer came.*look for it under Events/);
    expect(field).toHaveValue("Text to keep");
    server.use(http.post(url(`/api/v2/incidents/${IID}/updates`), () => apiError(409, "STATUS_UPDATE_LIMIT")));
    await userEvent.click(button("Post update"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("at most 20 public updates"));
    expect(field).toHaveValue("Text to keep");
  });

  it("offers no form when the monitor is on no page, and says so", async () => {
    pages = [statusPage({ monitors: [{ monitorId: MID2, displayName: "Service 1", position: 0 }] })];
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByText(/Shop is on none of your status pages/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Message")).toBeNull();
  });

  it("says that a page which isn't published hides the update for now", async () => {
    pages = [statusPage()];
    await open();
    expect(screen.getByText(/Acme status isn't published/)).toBeInTheDocument();
  });

  it("isn't offered while the switch is off", async () => {
    vi.spyOn(features, "statusPages", "get").mockReturnValue(false);
    renderApp(`/app/incidents/${IID}`);
    await screen.findByRole("table", { name: "Events" });
    expect(screen.queryByLabelText("Message")).toBeNull();
    expect(screen.queryByText(/status pages/)).toBeNull();
  });
});
