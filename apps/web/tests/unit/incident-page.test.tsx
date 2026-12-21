import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentDetail, RoundRow } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { IID, incidentDetail, isoAt, MID, regions, T } from "../fixtures";
import { renderApp } from "../render";
import { member, server, url } from "../server";

let inc: IncidentDetail;
let acks = 0;

const round = (at: number, verdict: RoundRow["verdict"]): RoundRow => ({
  scheduledAt: isoAt(at), expectedRegions: ["fra", "iad", "sin"], quorum: 2, verdict, reporting: 3,
  failures: verdict === "UP" ? 0 : 3, closedAt: isoAt(at + 2000), closeReason: "ALL_REPORTED",
});

function stub() {
  acks = 0;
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
      HttpResponse.json({
        // Newest first, as the API sends them: one before the incident, three inside it, one after.
        rounds: [round(T + 80_000, "UP"), round(T + 40_000, "DOWN"), round(T + 20_000, "DEGRADED"), round(T, "DOWN"), round(T - 200_000, "UP")],
      }),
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
    const ledger = screen.getByRole("table", { name: "Ledger" });
    const rows = within(ledger).getAllByRole("row") as HTMLTableRowElement[];
    expect(rows.map((r) => r.cells[1]!.textContent)).toEqual(["OPENED", "ALERT_QUEUED", "ALERT_DELIVERED", "ACKNOWLEDGED", "ACKNOWLEDGED"]);
    expect(rows.map((r) => r.cells[3]!.textContent)).toEqual(["system", "system", "system", "you", "from a link"]);
    // The event data as the evaluator and notifier write it (snake_case).
    expect(rows[1]!.cells[2]!.textContent).toBe("DOWN");
    expect(rows[2]!.cells[2]!.textContent).toBe("Slack · DOWN · HTTP 200 · attempt 2");
  });

  it("acknowledge from the incident page", async () => {
    inc = incidentDetail();
    stub();
    renderApp(`/app/incidents/${IID}`);
    await userEvent.click(await screen.findByRole("button", { name: "Acknowledge" }));
    await waitFor(() => expect(screen.getByTestId("incident-status")).toHaveAttribute("data-status", "ACKNOWLEDGED"));
    expect(acks).toBe(1);
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
  });

  it("a resolved incident has no Acknowledge button", async () => {
    inc = incidentDetail({ status: "RESOLVED", resolvedAt: isoAt(T + 50_000), durationMs: 50_000 });
    stub();
    renderApp(`/app/incidents/${IID}`);
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
  });
});
