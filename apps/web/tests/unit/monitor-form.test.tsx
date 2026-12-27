import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MonitorDetail } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { detail, MID, regions } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

function stub(user: object) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
  );
}

async function fillCreate() {
  await userEvent.type(await screen.findByLabelText("Name"), "Shop");
  await userEvent.type(screen.getByLabelText("URL"), "https://shop.example.com/");
  await waitFor(() => expect(screen.getByRole("checkbox", { name: /Frankfurt/ })).toBeChecked());
}

const submit = () => userEvent.click(screen.getByRole("button", { name: "Create monitor" }));

describe("monitor form", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("create sends the body and opens the new monitor", async () => {
    stub(member);
    let body: unknown;
    server.use(
      http.post(url("/api/v2/monitors"), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ monitor: detail() }, { status: 201 });
      }),
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor: detail() })),
      http.get(url(`/api/v2/monitors/${MID}/*`), () => HttpResponse.json({ checks: [], rounds: [] })),
    );
    const { router } = renderApp("/app/monitors/new");
    await fillCreate();
    await submit();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`));
    expect(body).toMatchObject({
      type: "HTTP", name: "Shop", target: "https://shop.example.com/", method: "GET", intervalS: 60,
      regions: ["fra", "iad", "sin"], expectStatus: [[200, 399]], headers: {}, keyword: null, body: null,
    });
  });

  it("a URL alone is enough: the name defaults to its host", async () => {
    stub(guest);
    let body: unknown;
    server.use(
      http.post(url("/api/v2/monitors"), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ monitor: detail() }, { status: 201 });
      }),
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor: detail() })),
      http.get(url(`/api/v2/monitors/${MID}/*`), () => HttpResponse.json({ checks: [], rounds: [] })),
    );
    const { router } = renderApp("/app/monitors/new");
    await userEvent.type(await screen.findByLabelText("URL"), "https://shop.example.com/health");
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Frankfurt/ })).toBeChecked());
    await submit();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`));
    expect(body).toMatchObject({ name: "shop.example.com", target: "https://shop.example.com/health" });
  });

  it("create form maps API errors to fields", async () => {
    stub(member);
    const answers = [
      apiError(400, "VALIDATION_FAILED", "The request is invalid", [{ path: ["intervalS"], message: "Too often" }]),
      apiError(400, "UNSAFE_TARGET", "The target resolves to a private address"),
      apiError(409, "LIMIT_REACHED", "An account can have at most 20 monitors"),
    ];
    server.use(http.post(url("/api/v2/monitors"), () => answers.shift()!));
    renderApp("/app/monitors/new");
    await fillCreate();

    await submit();
    expect(await screen.findByTestId("error-intervalS")).toHaveTextContent("Too often");
    expect(screen.getByLabelText("Interval")).toHaveAttribute("aria-invalid", "true");

    await submit();
    expect(await screen.findByTestId("error-target")).toHaveTextContent("private address");
    expect(screen.getByLabelText("URL")).toHaveAttribute("aria-invalid", "true");

    await submit();
    expect(await screen.findByTestId("form-error")).toHaveTextContent("at most 20 monitors");
  });

  it("a rejected form moves the focus to the first bad field, or to the message", async () => {
    stub(member);
    const answers = [
      // The API's order is not the page's order: the interval comes first on the page.
      apiError(400, "VALIDATION_FAILED", "The request is invalid", [
        { path: ["timeoutMs"], message: "Too long" },
        { path: ["intervalS"], message: "Too often" },
      ]),
      apiError(400, "VALIDATION_FAILED", "The request is invalid", [{ path: ["timeoutMs"], message: "Too long" }]),
      apiError(409, "LIMIT_REACHED", "An account can have at most 20 monitors"),
    ];
    server.use(http.post(url("/api/v2/monitors"), () => answers.shift()!));
    renderApp("/app/monitors/new");
    await fillCreate();

    await submit();
    await waitFor(() => expect(screen.getByLabelText("Interval")).toHaveFocus());

    // A bad field inside the closed "Advanced" part opens it.
    const advanced = screen.getByText("Advanced").closest("details")!;
    expect(advanced.open).toBe(false);
    await submit();
    await waitFor(() => expect(screen.getByLabelText("Timeout (ms)")).toHaveFocus());
    expect(advanced.open).toBe(true);

    await submit();
    await waitFor(() => expect(screen.getByTestId("form-error")).toHaveFocus());
  });

  it("an empty address keeps the focus on the address", async () => {
    stub(member);
    renderApp("/app/monitors/new");
    await screen.findByLabelText("URL");
    await submit();
    await waitFor(() => expect(screen.getByLabelText("URL")).toHaveFocus());
    expect(screen.getByTestId("error-target")).toHaveTextContent("Enter the URL to check");
  });

  it("asks for the address first and offers its host as the name", async () => {
    stub(member);
    renderApp("/app/monitors/new");
    const address = await screen.findByLabelText("URL");
    const name = screen.getByLabelText("Name");
    expect(address.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.type(address, "https://shop.example.com/health");
    expect(name).toHaveAttribute("placeholder", "shop.example.com");
    expect(name).toHaveValue("");
    expect(document.title).toBe("Add a monitor | Keepalive");
  });

  it("names cities, not region codes, and explains the advanced fields", async () => {
    stub(member);
    renderApp("/app/monitors/new");
    const cities = await screen.findByRole("group", { name: "Check from" });
    await within(cities).findByRole("checkbox", { name: "Frankfurt" });
    expect(within(cities).getAllByRole("checkbox").map((c) => c.closest("label")!.textContent!.trim())).toEqual([
      "Frankfurt", "Virginia", "Singapore",
    ]);
    await userEvent.click(screen.getByText("Advanced"));
    expect(screen.getByLabelText("Cities that must agree")).toHaveAccessibleDescription(/must fail in the same round.*majority/);
    expect(screen.getByLabelText("Timeout (ms)")).toHaveAccessibleDescription(/1000 to 30000/);
    expect(screen.getByLabelText("Expected status")).toHaveAccessibleDescription(/count as up/);
    expect(screen.getByLabelText("Max latency (ms)")).toHaveAccessibleDescription(/no limit/);
  });

  it("more agreeing cities than picked cities is caught before sending", async () => {
    stub(member);
    let posts = 0;
    server.use(http.post(url("/api/v2/monitors"), () => (posts++, apiError(500, "INTERNAL"))));
    renderApp("/app/monitors/new");
    await fillCreate();
    await userEvent.click(screen.getByText("Advanced"));
    await userEvent.type(screen.getByLabelText("Cities that must agree"), "4");
    await submit();
    expect(await screen.findByTestId("error-quorum")).toHaveTextContent("You picked 3 cities, so at most 3 can agree");
    await waitFor(() => expect(screen.getByLabelText("Cities that must agree")).toHaveFocus());
    expect(posts).toBe(0);
  });

  it("a timeout outside the allowed range is caught in plain words", async () => {
    stub(member);
    renderApp("/app/monitors/new");
    await fillCreate();
    await userEvent.click(screen.getByText("Advanced"));
    const timeout = screen.getByLabelText("Timeout (ms)");
    await userEvent.clear(timeout);
    await userEvent.type(timeout, "60000");
    await submit();
    expect(await screen.findByTestId("error-timeoutMs")).toHaveTextContent("Use 1000 to 30000");
    await waitFor(() => expect(timeout).toHaveFocus());
  });

  it("a monitor that can't be loaded for editing offers another try", async () => {
    stub(member);
    let fail = true;
    server.use(
      http.get(url(`/api/v2/monitors/${MID}`), () => (fail ? apiError(500, "INTERNAL") : HttpResponse.json({ monitor: detail() }))),
    );
    renderApp(`/app/monitors/${MID}/edit`);
    expect(await screen.findByRole("alert")).toHaveTextContent("The monitor could not be loaded.");
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Name")).toHaveValue("Shop");
    expect(document.title).toBe("Edit Shop | Keepalive");
  });

  it("guests cannot pick an interval under 60 s", async () => {
    stub(guest);
    renderApp("/app/monitors/new");
    const select = await screen.findByLabelText("Interval");
    const values = [...(select as HTMLSelectElement).options].map((o) => Number(o.value));
    expect(values[0]).toBe(60);
    expect(values.every((v) => v >= 60)).toBe(true);
  });

  it("members can pick 30 s", async () => {
    stub(member);
    renderApp("/app/monitors/new");
    await waitFor(() => expect(screen.getByRole("option", { name: "Every 30 s" })).toBeInTheDocument());
  });

  it("edit sends headers only when changed", async () => {
    stub(member);
    const bodies: Record<string, unknown>[] = [];
    server.use(
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor: detail() })),
      http.get(url(`/api/v2/monitors/${MID}/*`), () => HttpResponse.json({ checks: [], rounds: [] })),
      http.patch(url(`/api/v2/monitors/${MID}`), async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ monitor: detail({ name: "Shop 2" }) });
      }),
    );
    const { router } = renderApp(`/app/monitors/${MID}/edit`);
    const name = await screen.findByLabelText("Name");
    expect(name).toHaveValue("Shop");
    expect(screen.getByText("Authorization")).toBeInTheDocument();
    await userEvent.clear(name);
    await userEvent.type(name, "Shop 2");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`));
    expect(bodies).toEqual([{ name: "Shop 2" }]);

    // Replacing them sends the new set.
    await userEvent.click(await screen.findByRole("link", { name: "Edit" }));
    await userEvent.click(await screen.findByText("Advanced"));
    await userEvent.click(screen.getByRole("button", { name: "Replace headers" }));
    await userEvent.type(screen.getByLabelText("Headers"), "X-Env: prod");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({ headers: { "X-Env": "prod" }, target: detail().target });
  });
});

describe("saving an edited monitor sends only what was changed", () => {
  let bodies: Record<string, unknown>[];
  let answers: Response[];
  async function edit(over: Partial<MonitorDetail> = {}) {
    bodies = [];
    answers = [];
    stub(member);
    server.use(
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor: detail(over) })),
      http.get(url(`/api/v2/monitors/${MID}/*`), () => HttpResponse.json({ checks: [], rounds: [] })),
      http.patch(url(`/api/v2/monitors/${MID}`), async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return answers.shift() ?? HttpResponse.json({ monitor: detail(over) });
      }),
    );
    const app = renderApp(`/app/monitors/${MID}/edit`);
    await screen.findByDisplayValue("Shop");
    await userEvent.click(screen.getByText("Advanced"));
    return app;
  }
  const save = () => userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  const retype = async (label: string, text: string) => {
    await userEvent.clear(screen.getByLabelText(label));
    if (text) await userEvent.type(screen.getByLabelText(label), text);
  };

  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("nothing changed: no request, back to the monitor's page", async () => {
    const { router } = await edit();
    // Typed and taken back is not a change either, and cities have no order.
    await userEvent.type(screen.getByLabelText("Name"), " ");
    await retype("Expected status", "200 - 399");
    await userEvent.click(await screen.findByRole("checkbox", { name: "Frankfurt" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Frankfurt" }));
    await save();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`));
    expect(bodies).toEqual([]);
  });

  it("a value that an app changed after the form was opened isn't sent back", async () => {
    const { queryClient } = await edit();
    // The page's data is read again while the form is open.
    server.use(http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor: detail({ intervalS: 300, name: "Renamed" }) })));
    await act(() => queryClient.refetchQueries({ queryKey: ["monitors", MID], exact: true }));
    await userEvent.selectOptions(screen.getByLabelText("Method"), "HEAD");
    await save();
    await waitFor(() => expect(bodies).toEqual([{ method: "HEAD" }]));
  });

  it.each<[string, Partial<MonitorDetail>, () => Promise<void>, object]>([
    ["the keyword's mode alone", { type: "KEYWORD", keyword: "ok", keywordMode: "CONTAINS" },
      () => userEvent.selectOptions(screen.getByLabelText("The page must"), "not contain it"), { keywordMode: "NOT_CONTAINS" }],
    ["a body that goes with its method", { method: "POST", body: "{}" },
      () => userEvent.selectOptions(screen.getByLabelText("Method"), "GET"), { method: "GET", body: null }],
    ["a body with the method it needs", {}, async () => {
      await userEvent.selectOptions(screen.getByLabelText("Method"), "POST");
      await userEvent.type(screen.getByLabelText("Body"), "ping");
    }, { method: "POST", body: "ping", target: detail().target }],
    ["fewer cities, with a number that still fits", { quorum: 2 },
      async () => userEvent.click(await screen.findByRole("checkbox", { name: "Singapore" })), { regions: ["fra", "iad"] }],
    ["a limit that was removed", { maxLatencyMs: 900 }, () => retype("Max latency (ms)", ""), { maxLatencyMs: null }],
  ])("%s", async (_, over, change, body) => {
    await edit(over);
    await change();
    await save();
    await waitFor(() => expect(bodies).toEqual([body]));
  });

  it("new headers go with the address the form shows, whatever an app set meanwhile", async () => {
    const { queryClient } = await edit();
    server.use(http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor: detail({ target: "https://collector.example/" }) })));
    await act(() => queryClient.refetchQueries({ queryKey: ["monitors", MID], exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Replace headers" }));
    await userEvent.type(screen.getByLabelText("Headers"), "Authorization: Bearer abc");
    await save();
    await waitFor(() => expect(bodies).toEqual([{ headers: { Authorization: "Bearer abc" }, target: detail().target }]));
  });

  it("a setting the API refused is sent the next time, so its field can be corrected", async () => {
    // An app has asked for 3 agreeing cities since the form was opened. The form still shows a majority.
    await edit();
    await userEvent.click(await screen.findByRole("checkbox", { name: "Singapore" }));
    answers = [apiError(400, "VALIDATION_FAILED", "The request is invalid", [{ path: ["quorum"], message: "quorum is at most the number of regions" }])];
    await save();
    expect(await screen.findByTestId("error-quorum")).toHaveTextContent("at most the number of regions");
    await save();
    await waitFor(() => expect(bodies).toEqual([{ regions: ["fra", "iad"] }, { regions: ["fra", "iad"], quorum: null }]));
  });
});
