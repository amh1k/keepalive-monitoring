import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("headers");
    expect(bodies[0]).not.toHaveProperty("type");
    expect(bodies[0]!.name).toBe("Shop 2");

    // Replacing them sends the new set.
    await userEvent.click(await screen.findByRole("link", { name: "Edit" }));
    await userEvent.click(await screen.findByText("Advanced"));
    await userEvent.click(screen.getByRole("button", { name: "Replace headers" }));
    await userEvent.type(screen.getByLabelText("Headers"), "X-Env: prod");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]!.headers).toEqual({ "X-Env": "prod" });
  });
});
