import { screen, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEventSource } from "../fakeEventSource";
import { demoState, isoAt, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { guest, server, url } from "../server";

describe("demo feed", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("demo feed", async () => {
    vi.stubEnv("VITE_DEMO_DISCORD_INVITE", "https://discord.gg/keepalive-demo");
    const demo = demoState({
      feed: [
        { id: "f2", event: "RECOVERED", status: "DELIVERED", createdAt: isoAt(T + 60_000), deliveredAt: isoAt(T + 61_200), summary: "Demo target recovered" },
        { id: "f1", event: "DOWN", status: "PENDING", createdAt: isoAt(T), deliveredAt: null, summary: "Demo target is down in all 3 regions" },
      ],
    });
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "My shop")] })),
      http.get(url("/api/v2/demo"), () => HttpResponse.json({ demo })),
    );
    renderApp("/app");
    const feed = await screen.findByRole("region", { name: "Demo feed" });
    const rows = within(feed).getAllByTestId(/^feed-row-/);
    expect(rows.map((r) => r.dataset.testid)).toEqual(["feed-row-f2", "feed-row-f1"]);
    expect(within(rows[0]!).getByText("RECOVERED")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("12:01:00")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("delivered in 1.2 s")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("DOWN")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Pending")).toBeInTheDocument();
    expect(within(feed).getByRole("link", { name: "Open the public Discord channel" })).toHaveAttribute(
      "href",
      "https://discord.gg/keepalive-demo",
    );
    expect(within(feed).queryByText(/My shop/)).toBeNull();
  });

  it("no Discord link without an invite", async () => {
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
      http.get(url("/api/v2/demo"), () => HttpResponse.json({ demo: demoState() })),
    );
    renderApp("/app");
    const feed = await screen.findByRole("region", { name: "Demo feed" });
    expect(within(feed).getByText("No alerts yet. Break the demo site to get one.")).toBeInTheDocument();
    expect(within(feed).queryByRole("link", { name: "Open the public Discord channel" })).toBeNull();
    expect(within(feed).queryByText(/public Discord channel/)).toBeNull();
  });

  it("an alert that was not sent says so, and nothing is built on a delivery", async () => {
    vi.stubEnv("VITE_DEMO_DISCORD_INVITE", "https://discord.gg/keepalive-demo");
    const demo = demoState({
      feed: [{ id: "f1", event: "DOWN", status: "SKIPPED", skipReason: "demo feed off", createdAt: isoAt(T), deliveredAt: null, summary: "Demo target is down in all 3 regions" }],
    });
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
      http.get(url("/api/v2/demo"), () => HttpResponse.json({ demo })),
    );
    renderApp("/app");
    const feed = await screen.findByRole("region", { name: "Demo feed" });
    expect(within(feed).getByTestId("feed-row-f1")).toHaveTextContent("Not sent");
    expect(within(feed).getByText("The demo's Discord channel is switched off, so alerts are only listed here.")).toBeInTheDocument();
    expect(within(feed).queryByText(/delivered/)).toBeNull();
    expect(within(feed).getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register");
    expect(within(feed).queryByText(/The same alerts go to a public Discord channel/)).toBeNull();
    expect(within(feed).queryByRole("link", { name: "Open the public Discord channel" })).toBeNull();
  });

  it("a delivered alert offers the same for the guest's own site", async () => {
    const down = { id: "f1", event: "DOWN" as const, createdAt: isoAt(T), summary: "Demo target is down in all 3 regions" };
    let demo = demoState({ feed: [{ ...down, status: "PENDING", deliveredAt: null }] });
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
      http.get(url("/api/v2/demo"), () => HttpResponse.json({ demo })),
    );
    const { queryClient } = renderApp("/app");
    const feed = await screen.findByRole("region", { name: "Demo feed" });
    expect(within(feed).queryByRole("link", { name: "Create an account" })).toBeNull();
    demo = demoState({ feed: [{ ...down, status: "DELIVERED", deliveredAt: isoAt(T + 1200) }] });
    await queryClient.invalidateQueries({ queryKey: ["demo"] });
    expect(await within(feed).findByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register");
  });
});
