import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Incident } from "../../src/api/types";
import { formatDuration } from "../../src/components/StatusCell";
import { FakeEventSource } from "../fakeEventSource";
import { incident, IID, IID2, isoAt, liveJson, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

let list: Incident[] = [];
let gets = 0;

function stub() {
  gets = 0;
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
    http.get(url("/api/v2/incidents"), ({ request }) => {
      gets++;
      const open = new URL(request.url).searchParams.get("status") === "open";
      return HttpResponse.json({ incidents: open ? list.filter((i) => i.status !== "RESOLVED") : list });
    }),
  );
}

describe("incidents", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("formats durations as minutes and seconds", () => {
    expect(formatDuration(100_000)).toBe("1 min 40 s");
    expect(formatDuration(20_000)).toBe("20 s");
    expect(formatDuration(720_000)).toBe("12 min");
    expect(formatDuration(3_900_000)).toBe("1 h 5 min");
    expect(formatDuration(400)).toBe("0.4 s");
    expect(formatDuration(20)).toBe("less than 0.1 s");
  });

  it("incidents list", async () => {
    list = [
      incident({ id: IID2, status: "RESOLVED", resolvedAt: isoAt(T + 60_000), durationMs: 60_000, openedAt: isoAt(T - 86_400_000) }),
      incident({ id: IID, status: "OPEN" }),
    ];
    stub();
    renderApp("/app/incidents?show=all");
    const rows = await screen.findAllByTestId(/^incident-row-/);
    expect(rows.map((r) => r.dataset.testid)).toEqual([`incident-row-${IID}`, `incident-row-${IID2}`]);
    expect(rows[0]).toHaveAttribute("data-status", "OPEN");
    expect(within(rows[0]).getByText("Open")).toBeInTheDocument();
    expect(within(rows[1]).getByText("Resolved")).toBeInTheDocument();
    expect(within(rows[0]).getByText("1 min 40 s")).toBeInTheDocument();
    expect(within(rows[0]).getByRole("link", { name: /Shop/ })).toHaveAttribute("href", `/app/incidents/${IID}`);
  });

  it("an empty list says No incidents", async () => {
    list = [];
    stub();
    renderApp("/app/incidents");
    expect(await screen.findByText("No incidents")).toBeInTheDocument();
  });

  it("the empty list says when an incident opens", async () => {
    list = [];
    stub();
    renderApp("/app/incidents");
    expect(await screen.findByText(/By default, an incident opens after two failed rounds in a row/)).toBeInTheDocument();
    expect(document.title).toBe("Incidents | Keepalive");
  });

  it("without a summary the row names the cities", async () => {
    list = [incident({ summary: null, failingRegions: ["fra", "sin"] })];
    stub();
    renderApp("/app/incidents");
    const row = await screen.findByTestId(`incident-row-${IID}`);
    expect(await within(row).findByText("Failing from Frankfurt and Singapore")).toBeInTheDocument();
  });

  it("a list that can't be loaded offers another try", async () => {
    list = [incident()];
    stub();
    let fail = true;
    server.use(
      http.get(url("/api/v2/incidents"), () => (fail ? apiError(500, "INTERNAL") : HttpResponse.json({ incidents: list }))),
    );
    renderApp("/app/incidents");
    expect(await screen.findByRole("alert")).toHaveTextContent("The incidents could not be loaded.");
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId(`incident-row-${IID}`)).toBeInTheDocument();
  });

  it("a verdict change refetches incidents", async () => {
    list = [incident()];
    stub();
    renderApp("/app");
    await screen.findByTestId(`monitor-row-${MID}`);
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    await waitFor(() => expect(gets).toBeGreaterThan(0));
    const before = gets;
    act(() => FakeEventSource.last.emit("live", liveJson(MID, "iad", T, "VERDICT_DOWN", 0, false)));
    await waitFor(() => expect(gets).toBe(before + 1));
    // The same verdict again is not a change.
    act(() => FakeEventSource.last.emit("live", liveJson(MID, "fra", T, "VERDICT_DOWN", 0, false)));
    await new Promise((r) => setTimeout(r, 50));
    expect(gets).toBe(before + 1);
  });
});
