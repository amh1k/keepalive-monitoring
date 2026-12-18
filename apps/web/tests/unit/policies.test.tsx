import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEventSource } from "../fakeEventSource";
import { channel, CID, CID2, detail, isoAt, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { guest, member, server, url } from "../server";

let puts: unknown[];

function stub(user: object) {
  puts = [];
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [summary(MID, "Shop")] })),
    http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor: detail() })),
    http.get(url(`/api/v2/monitors/${MID}/checks`), () => HttpResponse.json({ checks: [] })),
    http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({ rounds: [] })),
    http.get(url("/api/v2/channels"), () =>
      HttpResponse.json({
        channels: [
          channel(),
          channel({ id: CID2, type: "SLACK", name: "Platform team", target: "hooks.slack.com/services/T…/••••", createdAt: isoAt(T) }),
          channel({ id: "88888888-8888-4888-8888-888888888888", name: "Demo", isDemoFeed: true }),
        ],
      }),
    ),
    http.get(url(`/api/v2/monitors/${MID}/policies`), () => HttpResponse.json({ policies: [{ channelId: CID2, events: ["DOWN"] }] })),
    http.put(url(`/api/v2/monitors/${MID}/policies`), async ({ request }) => {
      const body = (await request.json()) as { policies: unknown[] };
      puts.push(body);
      return HttpResponse.json(body);
    }),
  );
}

describe("policies", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("policy picker saves the set", async () => {
    stub(member);
    renderApp(`/app/monitors/${MID}`);
    await screen.findByRole("heading", { name: "Shop" });
    const section = await screen.findByRole("region", { name: "Alerts for Shop" });
    const ops = await within(section).findByTestId(`policy-${CID}`);
    const slack = within(section).getByTestId(`policy-${CID2}`);
    expect(within(section).queryByText("Demo")).toBeNull();
    await waitFor(() => expect(within(slack).getByRole("checkbox", { name: "DOWN" })).toBeChecked());
    await userEvent.click(within(ops).getByRole("checkbox", { name: "DOWN" }));
    await userEvent.click(within(ops).getByRole("checkbox", { name: "RECOVERED" }));
    await userEvent.click(within(slack).getByRole("checkbox", { name: "DOWN" }));
    await userEvent.click(within(section).getByRole("button", { name: "Save alerts" }));
    await waitFor(() => expect(puts).toEqual([{ policies: [{ channelId: CID, events: ["DOWN", "RECOVERED"] }] }]));
  });

  it("hidden for guests", async () => {
    stub(guest);
    renderApp(`/app/monitors/${MID}`);
    await screen.findByRole("heading", { name: "Shop" });
    expect(screen.queryByRole("region", { name: "Alerts for Shop" })).toBeNull();
  });
});
