import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentDetail, RoundRow } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { IID, incidentDetail, isoAt, MID, regions, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

let inc: IncidentDetail;
let acks = 0;
let rounds: RoundRow[];

const round = (at: number, verdict: RoundRow["verdict"]): RoundRow => ({
  scheduledAt: isoAt(at), expectedRegions: ["fra", "iad", "sin"], quorum: 2, verdict, reporting: 3,
  failures: verdict === "UP" ? 0 : 3, closedAt: isoAt(at + 2000), closeReason: "ALL_REPORTED",
});

function stub() {
  acks = 0;
  // Newest first, as the API sends them: one before the incident, three inside it, one after.
  rounds = [round(T + 80_000, "UP"), round(T + 40_000, "DOWN"), round(T + 20_000, "DEGRADED"), round(T, "DOWN"), round(T - 200_000, "UP")];
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url(`/api/v2/incidents/${IID}`), () => HttpResponse.json({ incident: inc })),
    http.post(url(`/api/v2/incidents/${IID}/ack`), () => {
      acks++;
      inc = { ...inc, status: "ACKNOWLEDGED", acknowledgedAt: isoAt(T + 120_000) };
      return HttpResponse.json({ incident: inc });
    }),
    http.get(url(`/api/v2/monitors/${MID}/rounds`), () =>
      HttpResponse.json({ rounds }),
    ),
  );
}

describe("incident page", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T + 60_000);
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("incident page shows the diagnosis, strip and ledger", async () => {
    inc = incidentDetail({ status: "RESOLVED", resolvedAt: isoAt(T + 50_000), durationMs: 50_000 });
    stub();
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(inc.summary!);
    await waitFor(() => expect(screen.getAllByTestId("strip-cell")).toHaveLength(3));
    expect(screen.getAllByTestId("strip-cell").map((c) => c.dataset.verdict)).toEqual(["DOWN", "DEGRADED", "DOWN"]);
    const ledger = screen.getByRole("table", { name: "Events" });
    const rows = within(ledger).getAllByRole("row") as HTMLTableRowElement[];
    expect(rows.map((r) => r.cells[1]!.textContent)).toEqual([
      "Incident opened",
      "Down message queued",
      "Slack accepted the Down message, attempt 2, HTTP 200",
      "Incident acknowledged",
      "Incident acknowledged",
    ]);
    expect(rows.map((r) => r.cells[2]!.textContent)).toEqual(["system", "system", "system", "you", "from a link"]);
  });

  it("the ledger writes every event as a sentence and keeps its facts", async () => {
    // The event data as the evaluator and notifier write it (snake_case).
    const at = isoAt(T);
    const alert = { status: "DELIVERED" as const, attempts: 1, lastError: null, deliveredAt: at, event: "DOWN" as const };
    inc = incidentDetail({
      status: "RESOLVED", resolvedAt: isoAt(T + 50_000), durationMs: 50_000,
      alerts: [
        { id: "a1", channelId: "c1", channelName: "#ops", channelType: "SLACK", ...alert },
        { id: "a2", channelId: "c2", channelName: "On-call", channelType: "EMAIL", ...alert },
      ],
      timeline: [
        { id: "1", at, kind: "OPENED", actor: "system", data: { error_class: "HTTP_5XX", failing_regions: ["fra", "sin"] } },
        { id: "2", at, kind: "ALERT_QUEUED", actor: "system", data: { outbox_id: "a1", channel_id: "c1", event: "DOWN" } },
        { id: "3", at, kind: "ALERT_FAILED", actor: "system",
          data: { channel_id: "c1", channel_type: "SLACK", event_type: "DOWN", attempts: 6, http_status: 404, error: "no_service" } },
        { id: "4", at, kind: "ALERT_DELIVERED", actor: "system",
          data: { channel_id: "c2", channel_type: "EMAIL", event_type: "DOWN", attempts: 1, http_status: 200 } },
        { id: "5", at, kind: "ALERT_FAILED", actor: "system",
          data: { channel_id: "gone", channel_type: "UNKNOWN", event_type: "RECOVERED", attempts: 7, http_status: null, error: "too many attempts" } },
        { id: "6", at, kind: "ALERT_DELIVERED", actor: "system",
          data: { channel_id: "gone", channel_type: "WEBHOOK", event_type: "RECOVERED", attempts: 1, http_status: 204 } },
        { id: "7", at, kind: "RESOLVED", actor: "system", data: {} },
        { id: "8", at, kind: "REGIONS_CHANGED", actor: "system", data: {} },
      ],
    });
    stub();
    renderApp(`/app/incidents/${IID}`);
    const rows = within(await screen.findByRole("table", { name: "Events" })).getAllByRole("row") as HTMLTableRowElement[];
    await waitFor(() => expect(rows[0]!.cells[1]!.textContent).toBe("Incident opened. Frankfurt and Singapore failed with HTTP_5XX"));
    expect(rows.slice(1).map((r) => r.cells[1]!.textContent)).toEqual([
      "Down message queued for Slack (#ops)",
      "The Down message to Slack (#ops) failed, attempt 6, HTTP 404: no_service",
      "The email service accepted the Down message for On-call, HTTP 200",
      "The Recovered message failed, attempt 7: too many attempts",
      "The webhook accepted the Recovered message, HTTP 204",
      "Incident resolved",
      "Regions changed",
    ]);
  });

  it("the page's title says what is down, or that it is resolved", async () => {
    inc = incidentDetail();
    stub();
    const first = renderApp(`/app/incidents/${IID}`);
    await waitFor(() => expect(document.title).toBe("Shop is down | Keepalive"));
    first.unmount();
    inc = incidentDetail({ status: "RESOLVED", resolvedAt: isoAt(T + 50_000), durationMs: 50_000 });
    renderApp(`/app/incidents/${IID}`);
    await waitFor(() => expect(document.title).toBe("Shop incident resolved | Keepalive"));
  });

  it("the facts name cities and the button claims no team", async () => {
    inc = incidentDetail();
    stub();
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByText("This shows everyone who opens the alert that it is being handled.")).toBeInTheDocument();
    expect(await screen.findByText("Frankfurt, Virginia and Singapore")).toBeInTheDocument();
    expect(screen.queryByText(/your team/)).toBeNull();
  });

  it("the time to open counts from the first failed check, and the last good check bounds when it broke", async () => {
    inc = incidentDetail({ firstFailureAt: isoAt(T), openedAt: isoAt(T + 62_000), timeToDetectMs: 62_000 });
    stub();
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByText(/after the first failed check/)).toHaveTextContent("Opened 1 min 2 s after the first failed check");
    expect(screen.getByText("First failed check")).toHaveTextContent("First failed check 12:00:00 UTC");
    expect(await screen.findByText("Last good check")).toHaveTextContent("Last good check 11:56:40 UTC");
    expect(screen.queryByText(/Detected in/)).toBeNull();
  });

  it.each([
    ["not loaded", () => [round(T, "DOWN")]],
    ["only degraded", () => [round(T, "DOWN"), round(T - 60_000, "DEGRADED"), round(T - 120_000, "UP")]],
    ["down before", () => [round(T, "DOWN"), round(T - 60_000, "DOWN"), round(T - 120_000, "UP")]],
  ])("no last good check when the check before is %s", async (_, list) => {
    inc = incidentDetail({ firstFailureAt: isoAt(T) });
    stub();
    rounds = list();
    renderApp(`/app/incidents/${IID}`);
    await screen.findAllByTestId("strip-cell");
    expect(screen.queryByText("Last good check")).toBeNull();
  });

  it("an incident older than the loaded rounds says so instead of showing an empty strip", async () => {
    inc = incidentDetail({ status: "RESOLVED", resolvedAt: isoAt(T + 50_000), durationMs: 50_000 });
    stub();
    vi.setSystemTime(T + 9 * 86_400_000);
    rounds = [round(T + 7_200_000, "UP"), round(T + 7_140_000, "UP")];
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByText(/This incident is older than the rounds this page loads/)).toHaveTextContent("which start on 15 Dec 2026 at 13:59:00 UTC");
    expect(screen.getByText("15 Dec 2026, 12:00:00 to 12:00:50 UTC, 50 s")).toBeInTheDocument();
    expect(screen.queryAllByTestId("strip-cell")).toHaveLength(0);
  });

  it("a strip whose first rounds are not loaded says where it starts", async () => {
    inc = incidentDetail({ openedAt: isoAt(T - 3_600_000) });
    stub();
    rounds = Array.from({ length: 200 }, (_, i) => round(T - i * 1000, "DOWN"));
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByText("The strip starts at 11:56:41 UTC. Earlier rounds are not loaded here.")).toBeInTheDocument();
    expect(screen.getAllByTestId("strip-cell")).toHaveLength(200);
  });

  it("an incident that has just opened shows the failed rounds that opened it", async () => {
    inc = incidentDetail();
    stub();
    rounds = [round(T - 1000, "DOWN"), round(T - 61_000, "DOWN"), round(T - 121_000, "UP")];
    renderApp(`/app/incidents/${IID}`);
    await waitFor(() => expect(screen.getAllByTestId("strip-cell").map((c) => c.dataset.verdict)).toEqual(["DOWN", "DOWN"]));
  });

  it("rounds that can't be loaded say so", async () => {
    inc = incidentDetail();
    stub();
    server.use(http.get(url(`/api/v2/monitors/${MID}/rounds`), () => apiError(500, "INTERNAL")));
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("The rounds could not be loaded.");
  });

  it("acknowledge from the incident page", async () => {
    inc = incidentDetail();
    stub();
    renderApp(`/app/incidents/${IID}`);
    await userEvent.click(await screen.findByRole("button", { name: "Acknowledge" }));
    await waitFor(() => expect(screen.getByTestId("incident-status")).toHaveAttribute("data-status", "ACKNOWLEDGED"));
    expect(acks).toBe(1);
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
    // The button that had the focus is gone: what replaced it takes the focus.
    expect(screen.getByText("Acknowledged at 12:02:00 UTC.")).toHaveFocus();
  });

  it("the alert path shows the rounds that opened it and each channel's message", async () => {
    inc = incidentDetail({
      firstFailureAt: isoAt(T - 63_000),
      alerts: [
        { id: "a1", channelId: "c1", channelName: "#ops", channelType: "SLACK", event: "DOWN", status: "DELIVERED", attempts: 2, lastError: null, deliveredAt: isoAt(T + 7000) },
        { id: "a2", channelId: "c2", channelName: "Bot", channelType: "WEBHOOK", event: "DOWN", status: "FAILED", attempts: 1, lastError: "HTTP 404", deliveredAt: null },
      ],
    });
    stub();
    rounds = [round(T + 57_000, "DOWN"), round(T - 3000, "DOWN"), round(T - 63_000, "DOWN"), round(T - 123_000, "UP")];
    renderApp(`/app/incidents/${IID}`);
    const path = await screen.findByRole("region", { name: "Alert delivery" });
    await waitFor(() => expect(within(path).getByText("Second in a row")).toBeInTheDocument());
    expect(within(path).getByText("11:58:57")).toBeInTheDocument();
    expect(within(path).getByText("11:59:57")).toBeInTheDocument();
    const list = within(path).getByRole("list", { name: "Down message" });
    expect(within(list).getByRole("listitem", { name: "#ops" })).toHaveTextContent("delivered at 12:00:07 on try 2");
    expect(within(list).getByRole("listitem", { name: "Bot" })).toHaveTextContent("HTTP 404");
  });

  it("the path claims no second round when the rounds can't be loaded", async () => {
    inc = incidentDetail();
    stub();
    server.use(http.get(url(`/api/v2/monitors/${MID}/rounds`), () => apiError(500, "INTERNAL")));
    renderApp(`/app/incidents/${IID}`);
    const path = await screen.findByRole("region", { name: "Alert delivery" });
    await screen.findByRole("alert");
    expect(within(path).getByText("First failed round")).toBeInTheDocument();
    expect(within(path).queryByText(/in a row/)).toBeNull();
  });

  it("with no channel to tell the path says so, and tells a deleted channel apart", async () => {
    inc = incidentDetail({ timeline: [{ id: "1", at: isoAt(T), kind: "OPENED", actor: "system", data: {} }] });
    stub();
    const first = renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByText(/This monitor had no alert channels, so no alert was sent/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Choose alert channels" })).toHaveAttribute("href", `/app/monitors/${MID}`);
    first.unmount();
    inc = incidentDetail(); // a message was queued, but its channel is gone
    stub();
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByText("The channels that were alerted have since been deleted.")).toBeInTheDocument();
  });

  it("a live round refetches the incident, so the path moves by itself", async () => {
    inc = incidentDetail();
    stub();
    renderApp(`/app/incidents/${IID}`);
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    expect(FakeEventSource.last.url).toContain(MID);
    inc = incidentDetail({ status: "RESOLVED", resolvedAt: isoAt(T + 50_000), durationMs: 50_000 });
    FakeEventSource.last.emit("live", { monitorId: MID, verdict: "VERDICT_UP", verdictSinceMs: String(T), regions: {}, results: [] });
    await waitFor(() => expect(screen.getByTestId("incident-status")).toHaveAttribute("data-status", "RESOLVED"));
    expect(screen.getByRole("group", { name: "Incident" })).toHaveTextContent("Recovered after 50 s. It was failing with HTTP_5XX.");
  });

  it("a resolved incident has no Acknowledge button", async () => {
    inc = incidentDetail({ status: "RESOLVED", resolvedAt: isoAt(T + 50_000), durationMs: 50_000 });
    stub();
    renderApp(`/app/incidents/${IID}`);
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
  });
});
