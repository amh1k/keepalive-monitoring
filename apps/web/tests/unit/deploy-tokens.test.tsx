import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiToken, MonitorDetail } from "../../src/api/types";
import { features } from "../../src/features";
import { FakeEventSource } from "../fakeEventSource";
import { cronDetail, detail, isoAt, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

const SECRET = `ka_${"Ab3-".repeat(10)}xyz`;
const token = (over: Partial<ApiToken> = {}): ApiToken => ({ id: "t1", name: "CI", tokenPrefix: "ka_Ab3-", createdAt: isoAt(T), lastUsedAt: null, ...over });

let tokens: ApiToken[];
let posts: unknown[];
let deletes: string[];
let gets: number;
let monitor: MonitorDetail;
let patches: Record<string, unknown>[];

function stub(user: object = member) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/auth/identities"), () => HttpResponse.json({ hasPassword: true, identities: [] })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
    http.get(url("/api/v2/tokens"), () => (gets++, HttpResponse.json({ tokens }))),
    http.post(url("/api/v2/tokens"), async ({ request }) => {
      const body = (await request.json()) as { name: string };
      posts.push(body);
      tokens = [...tokens, token({ id: "t9", name: body.name })];
      return HttpResponse.json({ token: tokens.at(-1), secret: SECRET }, { status: 201 });
    }),
    http.delete(url("/api/v2/tokens/:id"), ({ params }) => {
      deletes.push(params.id as string);
      tokens = tokens.filter((t) => t.id !== params.id);
      return new HttpResponse(null, { status: 204 });
    }),
    http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor })),
    http.get(url(`/api/v2/monitors/${MID}/*`), () => HttpResponse.json({ checks: [], rounds: [], policies: [] })),
    http.patch(url(`/api/v2/monitors/${MID}`), async ({ request }) => {
      patches.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ monitor });
    }),
  );
}

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  tokens = [];
  posts = [];
  deletes = [];
  patches = [];
  gets = 0;
  monitor = detail({ services: ["api", "web"] });
});
afterEach(() => vi.unstubAllGlobals());

const panel = () => screen.findByRole("region", { name: "API tokens" });

async function create(name = "GitHub Actions") {
  const app = renderApp("/app/settings");
  const ex = await panel();
  await userEvent.type(await within(ex).findByLabelText("Name of a new token"), name);
  await userEvent.click(within(ex).getByRole("button", { name: "Create token" }));
  const box = await within(ex).findByRole("group", { name: "New API token" });
  return { ...app, ex, box };
}

describe("API tokens", () => {
  it("shows a token once and revokes it", async () => {
    stub();
    const log = (["log", "info", "warn", "error", "debug"] as const).map((k) => vi.spyOn(console, k));
    const { ex, box, router, queryClient, unmount } = await create();
    expect(posts).toEqual([{ name: "GitHub Actions" }]);
    expect(within(box).getByTestId("token-secret")).toHaveTextContent(SECRET);
    expect(box).toHaveFocus();
    expect(await within(ex).findByTestId("token-t9")).toHaveTextContent("GitHub Actions");

    // Nowhere but on the page.
    const kept = JSON.stringify([
      router.state.location,
      queryClient.getQueryCache().getAll().map((q) => [q.queryKey, q.state]),
      queryClient.getMutationCache().getAll().map((m) => m.state),
      { ...localStorage }, { ...sessionStorage }, document.cookie, log.map((l) => l.mock.calls),
    ]);
    expect(kept).not.toContain(SECRET);
    expect(screen.getByLabelText("Command that records a deploy")).not.toHaveTextContent(SECRET);

    // Leaving and coming back.
    await act(() => router.navigate("/app"));
    await screen.findByTestId(`monitor-row-${MID}`);
    await act(() => router.navigate("/app/settings"));
    await within(await panel()).findByTestId("token-t9");
    expect(document.body.textContent).not.toContain(SECRET);

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await userEvent.click(screen.getByRole("button", { name: "Revoke GitHub Actions" }));
    expect(confirm.mock.calls[0]?.[0]).toMatch(/"GitHub Actions".*can't record deploys any more.*already recorded stay/);
    expect(deletes).toEqual([]);
    confirm.mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: "Revoke GitHub Actions" }));
    await waitFor(() => expect(screen.queryByTestId("token-t9")).toBeNull());
    expect(deletes).toEqual(["t9"]);
    expect(await screen.findByText("No tokens yet.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "API tokens" })).toHaveFocus();
    unmount();
  });

  it("revoking the token that was just made takes its secret away", async () => {
    stub();
    const { ex } = await create();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await userEvent.click(await within(ex).findByRole("button", { name: "Revoke GitHub Actions" }));
    await waitFor(() => expect(within(ex).queryByRole("group", { name: "New API token" })).toBeNull());
  });

  it("copies the token, and says what to do when it can't", async () => {
    stub();
    const { box } = await create();
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText }, configurable: true } }));
    fireEvent.click(within(box).getByRole("button", { name: "Copy token" }));
    await waitFor(() => expect(within(box).getByRole("status")).toHaveTextContent("Copied the token."));
    expect(writeText).toHaveBeenCalledWith(SECRET);
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: undefined } }));
    fireEvent.click(within(box).getByRole("button", { name: "Copy token" }));
    await waitFor(() => expect(within(box).getByRole("status")).toHaveTextContent("Copying isn't available here. The token is selected: copy it by hand."));
    expect(getSelection()?.toString()).toBe(SECRET);
  });

  it("says why a token can't be made", async () => {
    stub();
    const answers = [
      () => apiError(409, "TOKEN_LIMIT", "An account can have at most 5 API tokens"),
      () => apiError(400, "VALIDATION_FAILED", "The request is invalid", [{ path: ["name"], message: "Control characters aren't allowed" }]),
      () => HttpResponse.error(),
    ];
    server.use(http.post(url("/api/v2/tokens"), () => answers.shift()!()));
    renderApp("/app/settings");
    const ex = await panel();
    const button = await within(ex).findByRole("button", { name: "Create token" });
    await userEvent.click(button);
    expect(within(ex).getByRole("alert")).toHaveTextContent("Enter a name");
    const input = within(ex).getByLabelText("Name of a new token");
    expect(input).toHaveFocus();
    await userEvent.type(input, "CI");
    for (const text of ["at most 5 API tokens", "Control characters aren't allowed", "may have been created"]) {
      await userEvent.click(button);
      await waitFor(() => expect(within(ex).getByRole("alert")).toHaveTextContent(text));
    }
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveValue("CI");
    // The list is read again: the token may be there.
    await waitFor(() => expect(gets).toBeGreaterThan(3));
  });

  it("with five tokens there is no form", async () => {
    tokens = [1, 2, 3, 4, 5].map((i) => token({ id: `t${i}`, name: `CI ${i}`, lastUsedAt: i === 1 ? isoAt(T) : null }));
    stub();
    renderApp("/app/settings");
    const ex = await panel();
    expect(await within(ex).findByText(/You have 5 tokens, which is the most/)).toBeInTheDocument();
    expect(within(ex).queryByRole("button", { name: "Create token" })).toBeNull();
    expect(within(ex).getByTestId("token-t1")).toHaveTextContent(/last used .*12:00:00 UTC/);
    expect(within(ex).getByTestId("token-t2")).toHaveTextContent("never used");
  });

  it("guests and a closed switch have no tokens", async () => {
    stub(guest);
    const { unmount } = renderApp("/app/settings");
    await screen.findByText(/to manage how you sign in/);
    expect(screen.queryByText("API tokens")).toBeNull();
    unmount();
    vi.spyOn(features, "deploys", "get").mockReturnValue(false);
    stub();
    renderApp("/app/settings");
    await screen.findByTestId("method-password");
    expect(screen.queryByText("API tokens")).toBeNull();
    expect(gets).toBe(0);
  });
});

describe("the services of a monitor", () => {
  const field = () => screen.findByLabelText("Services deployed to this site");
  const save = () => userEvent.click(screen.getByRole("button", { name: "Save changes" }));

  it("saves the services of a monitor", async () => {
    stub();
    const { router } = renderApp(`/app/monitors/${MID}/edit`);
    const input = await field();
    expect(input).toHaveValue("api, web");
    await userEvent.clear(input);
    await userEvent.type(input, "web,  worker_2 , web");
    await save();
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]!.services).toEqual(["web", "worker_2"]);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`));
  });

  it("sends them only when they changed, and an empty field removes them", async () => {
    stub();
    const { unmount } = renderApp(`/app/monitors/${MID}/edit`);
    const input = await field();
    await userEvent.clear(input);
    await userEvent.type(input, "web, api");
    await save();
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).not.toHaveProperty("services");
    unmount();
    renderApp(`/app/monitors/${MID}/edit`);
    await userEvent.clear(await field());
    await save();
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]!.services).toEqual([]);
  });

  it("a cron job has them too", async () => {
    monitor = cronDetail({}, { services: ["backup"] });
    stub();
    renderApp(`/app/monitors/${MID}/edit`);
    await userEvent.type(await field(), ", api");
    await save();
    await waitFor(() => expect(patches).toEqual([{ name: "Nightly backup", periodS: 86_400, graceS: 300, services: ["backup", "api"] }]));
  });

  it("a new monitor sends them", async () => {
    stub();
    let body: Record<string, unknown> = {};
    server.use(http.post(url("/api/v2/monitors"), async ({ request }) => {
      body = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json({ monitor }, { status: 201 });
    }));
    renderApp("/app/monitors/new");
    await userEvent.type(await screen.findByLabelText("URL"), "https://shop.example.com/");
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Frankfurt/ })).toBeChecked());
    await userEvent.type(await field(), "api");
    await userEvent.click(screen.getByRole("button", { name: "Create monitor" }));
    await waitFor(() => expect(body.services).toEqual(["api"]));
  });

  it("says what is wrong with them", async () => {
    stub();
    renderApp(`/app/monitors/${MID}/edit`);
    const input = await field();
    for (const [typed, text] of [
      ["my app", /"my app" can't be a service name\. Use letters, digits/],
      ["a,b,c,d,e,f", /At most 5 services\. You entered 6\./],
    ] as const) {
      await userEvent.clear(input);
      await userEvent.type(input, typed);
      await save();
      await waitFor(() => expect(screen.getByTestId("error-services")).toHaveTextContent(text));
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveFocus();
    }
    expect(patches).toEqual([]);

    await userEvent.clear(input);
    await userEvent.type(input, "api");
    server.use(http.patch(url(`/api/v2/monitors/${MID}`), () =>
      apiError(400, "VALIDATION_FAILED", "The request is invalid", [{ path: ["services", 0], message: "Not this one" }])));
    await save();
    await waitFor(() => expect(screen.getByTestId("error-services")).toHaveTextContent("Not this one"));
  });

  it("with the switch off the field is hidden, and saving keeps what is set", async () => {
    vi.spyOn(features, "deploys", "get").mockReturnValue(false);
    stub();
    renderApp(`/app/monitors/${MID}/edit`);
    await screen.findByDisplayValue("Shop");
    expect(screen.queryByLabelText("Services deployed to this site")).toBeNull();
    await save();
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).not.toHaveProperty("services");
  });
});
