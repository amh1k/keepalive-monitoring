import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEventSource } from "../fakeEventSource";
import { incident, IID2, regions } from "../fixtures";
import { renderApp } from "../render";
import { guest, member, server, url } from "../server";

function stub(user: object) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
  );
}

describe("app shell", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("the app shell uses Sodium", async () => {
    stub(member);
    const { container } = renderApp("/app");
    await screen.findByRole("heading", { name: "Add your first monitor" });
    const shell = container.querySelector(".sodium");
    expect(shell).not.toBeNull();
    const pause = screen.getByRole("button", { name: "Pause motion" });
    await userEvent.click(pause);
    expect(shell).toHaveAttribute("data-paused");
  });

  it("the nav counts open incidents and shows Alerts to members", async () => {
    stub(member);
    server.use(
      http.get(url("/api/v2/incidents"), ({ request }) =>
        HttpResponse.json({
          incidents: new URL(request.url).searchParams.get("status") === "open" ? [incident(), incident({ id: IID2 })] : [],
        }),
      ),
    );
    renderApp("/app");
    const nav = await screen.findByRole("navigation", { name: "App" });
    const link = await within(nav).findByRole("link", { name: /Incidents/ });
    await waitFor(() => expect(link).toHaveTextContent("Incidents 2"));
    expect(within(nav).getByRole("link", { name: "Alerts" })).toHaveAttribute("href", "/app/channels");
  });

  it("guests see no Alerts item", async () => {
    stub(guest);
    renderApp("/app");
    const nav = await screen.findByRole("navigation", { name: "App" });
    expect(await within(nav).findByRole("link", { name: /Incidents/ })).toBeInTheDocument();
    expect(within(nav).queryByRole("link", { name: "Alerts" })).toBeNull();
  });
});

it("a new page takes the focus, and a skip link leads to the content", async () => {
  stub(member);
  const { router, container } = renderApp("/bot");
  await screen.findByRole("heading", { name: "KeepaliveBot" });
  expect(screen.getByRole("link", { name: "Skip to the content" })).toHaveAttribute("href", "#main");
  expect(container.querySelector("main")).not.toHaveFocus();
  await router.navigate("/no-such-page");
  await screen.findByRole("heading", { level: 1 });
  await waitFor(() => expect(container.querySelector("main")).toHaveFocus());
});
