import { act, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEventSource } from "../fakeEventSource";
import { liveJson, MID, MID2, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { guest, member, server, url } from "../server";

function stub(user: object, monitors: object[]) {
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors })),
  );
}

describe("dashboard", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("dashboard shows chips and applies live updates", async () => {
    stub(member, [summary(MID, "Shop"), summary(MID2, "Blog", { pausedAt: "2026-12-15T11:00:00.000Z" })]);
    renderApp("/app");
    const shop = await screen.findByTestId(`monitor-row-${MID}`);
    const blog = screen.getByTestId(`monitor-row-${MID2}`);
    expect(screen.getAllByTestId(/^monitor-row-/)).toHaveLength(2);
    expect(within(shop).getByText("shop.example.com")).toBeInTheDocument();
    expect(within(blog).getByText("Paused")).toBeInTheDocument();
    expect(within(shop).getByTestId("region-chip-iad")).toHaveAttribute("data-state", "up");

    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    expect(FakeEventSource.last.url).toContain(`monitors=${[MID, MID2].sort().join(",")}`);
    const blogBefore = blog.innerHTML;
    act(() => FakeEventSource.last.emit("live", liveJson(MID, "iad", T, "VERDICT_DEGRADED", 0, false)));
    await waitFor(() => expect(within(shop).getByTestId("verdict-badge")).toHaveTextContent("Degraded"));
    expect(within(shop).getByTestId("region-chip-iad")).toHaveAttribute("data-state", "down");
    expect(blog.innerHTML).toBe(blogBefore);
  });

  it("dashboard reloads the list on every ready", async () => {
    let gets = 0;
    stub(member, []);
    server.use(
      http.get(url("/api/v2/monitors"), () => {
        gets++;
        return HttpResponse.json({ monitors: [summary(MID, "Shop")] });
      }),
    );
    renderApp("/app");
    await screen.findByTestId(`monitor-row-${MID}`);
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    const before = gets;
    act(() => FakeEventSource.last.emit("ready"));
    await waitFor(() => expect(gets).toBe(before + 1));
  });

  it("a monitor without results shows pending chips", async () => {
    stub(member, [summary(MID, "Shop", { state: null })]);
    renderApp("/app");
    await screen.findByTestId(`monitor-row-${MID}`);
    expect(await screen.findByTestId("region-chip-sin")).toHaveAttribute("data-state", "pending");
    expect(screen.getByTestId("verdict-badge")).toHaveTextContent("No data");
  });

  it("add monitor is disabled at the guest limit, with the reason", async () => {
    stub(guest, [summary(MID, "A"), summary(MID2, "B"), summary("33333333-3333-4333-8333-333333333333", "C")]);
    renderApp("/app");
    const add = await screen.findByRole("button", { name: "Add monitor" });
    expect(add).toBeDisabled();
    expect(screen.getByText(/Guest accounts can have 3 monitors/)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Guest account" })).toBeInTheDocument();
  });

  it.each([
    [503, "DEMO_BUSY", "The demo has reached its limit of active guest sessions."],
    [429, "DEMO_DAILY_LIMIT", "This network has started its 3 demos for today."],
    [410, "DEMO_ENDED", "Your 24-hour demo has ended and its demo monitors were removed."],
  ])("a guest without a demo sees why (%s %s)", async (status, code, message) => {
    stub(guest, []);
    server.use(http.get(url("/api/v2/demo"), () => HttpResponse.json({ error: { code, message } }, { status })));
    renderApp("/app");
    const note = await screen.findByRole("status", { name: "Demo" });
    expect(note).toHaveTextContent(message);
  });

  it("add monitor is a link below the limit", async () => {
    stub(member, [summary(MID, "A")]);
    renderApp("/app");
    expect(await screen.findByRole("link", { name: "Add monitor" })).toHaveAttribute("href", "/app/monitors/new");
  });
});
