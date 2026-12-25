import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { features } from "../../src/features";
import { FakeEventSource } from "../fakeEventSource";
import { channel, CID, CID2, cronDetail, detail, isoAt, MID, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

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

  const open = async (events: string[]) => {
    stub(member);
    server.use(http.get(url(`/api/v2/monitors/${MID}/policies`), () => HttpResponse.json({ policies: [{ channelId: CID2, events }] })));
    renderApp(`/app/monitors/${MID}`);
    const section = await screen.findByRole("region", { name: "Alerts for Shop" });
    const row = (id: string) => within(within(section).getByTestId(`policy-${id}`));
    await within(section).findByTestId(`policy-${CID2}`);
    const click = (id: string, name: string) => userEvent.click(row(id).getByRole("checkbox", { name }));
    const save = () => userEvent.click(within(section).getByRole("button", { name: "Save alerts" }));
    return { row, click, save };
  };

  it("the certificate switch is saved", async () => {
    const { row, click, save } = await open(["DOWN"]);
    await waitFor(() => expect(row(CID2).getByRole("checkbox", { name: "When it goes down" })).toBeChecked());
    expect(row(CID2).getByRole("checkbox", { name: "Certificate expiring" })).not.toBeChecked();
    await click(CID2, "Certificate expiring");
    await save();
    await waitFor(() => expect(puts).toEqual([{ policies: [{ channelId: CID2, events: ["DOWN", "CERT_EXPIRY"] }] }]));
  });

  it("a new policy starts with every event on but the slowdown", async () => {
    const { row, click, save } = await open([]);
    await click(CID, "When it goes down");
    for (const box of row(CID).getAllByRole("checkbox")) {
      if (box === row(CID).getByRole("checkbox", { name: "Slower than usual" })) expect(box).not.toBeChecked();
      else expect(box).toBeChecked();
    }
    await click(CID, "When it is back");
    await save();
    await waitFor(() => expect(puts).toEqual([{ policies: [{ channelId: CID, events: ["DOWN", "CERT_EXPIRY"] }] }]));
  });

  it("a hidden certificate setting survives a change", async () => {
    vi.spyOn(features, "certificates", "get").mockReturnValue(false);
    const { row, click, save } = await open(["DOWN", "RECOVERED", "CERT_EXPIRY"]);
    await waitFor(() => expect(row(CID2).getByRole("checkbox", { name: "When it is back" })).toBeChecked());
    expect(row(CID2).queryByRole("checkbox", { name: "Certificate expiring" })).toBeNull();
    await click(CID2, "When it is back");
    await save();
    await waitFor(() => expect(puts).toEqual([{ policies: [{ channelId: CID2, events: ["DOWN", "CERT_EXPIRY"] }] }]));
    await waitFor(() => expect(screen.getByText("Saved.")).toBeInTheDocument());
    await click(CID2, "When it goes down");
    await save();
    await waitFor(() => expect(puts[1]).toEqual({ policies: [] }));
  });

  it("the slowdown switch is off by default", async () => {
    const { row, click, save } = await open(["DOWN"]);
    await waitFor(() => expect(row(CID2).getByRole("checkbox", { name: "When it goes down" })).toBeChecked());
    expect(row(CID2).getByRole("checkbox", { name: "Slower than usual" })).not.toBeChecked();
    expect(screen.getByText(/at most once in 6 hours, when two cities agree\. Nothing is sent in the first two days/)).toBeInTheDocument();
    await click(CID2, "Slower than usual");
    await save();
    await waitFor(() => expect(puts).toEqual([{ policies: [{ channelId: CID2, events: ["DOWN", "REGRESSION"] }] }]));
    // Asking for it on a channel without a policy turns it on too.
    await click(CID, "Slower than usual");
    expect(row(CID).getByRole("checkbox", { name: "Slower than usual" })).toBeChecked();
  });

  it("a hidden slowdown setting survives a change", async () => {
    vi.spyOn(features, "detection", "get").mockReturnValue(false);
    const { row, click, save } = await open(["DOWN", "RECOVERED", "REGRESSION"]);
    await waitFor(() => expect(row(CID2).getByRole("checkbox", { name: "When it is back" })).toBeChecked());
    expect(screen.queryByText(/Slower than usual/)).toBeNull();
    await click(CID2, "When it is back");
    await save();
    await waitFor(() => expect(puts).toEqual([{ policies: [{ channelId: CID2, events: ["DOWN", "REGRESSION"] }] }]));
  });

  it("the slowdown switch says that one city is not enough, and isn't there for a cron job", async () => {
    stub(member);
    let monitor = detail({ regions: ["fra"] });
    server.use(http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor })));
    const { unmount } = renderApp(`/app/monitors/${MID}`);
    expect(await screen.findByText(/not sent while one city checks this monitor/)).toBeInTheDocument();
    unmount();
    monitor = cronDetail();
    renderApp(`/app/monitors/${MID}`);
    await screen.findByTestId(`policy-${CID}`);
    expect(screen.queryByText(/Slower than usual/)).toBeNull();
  });

  it("policy picker saves the set", async () => {
    vi.spyOn(features, "certificates", "get").mockReturnValue(false);
    stub(member);
    renderApp(`/app/monitors/${MID}`);
    await screen.findByRole("heading", { name: "Shop" });
    const section = await screen.findByRole("region", { name: "Alerts for Shop" });
    const ops = await within(section).findByTestId(`policy-${CID}`);
    const slack = within(section).getByTestId(`policy-${CID2}`);
    expect(within(section).queryByText("Demo")).toBeNull();
    await waitFor(() => expect(within(slack).getByRole("checkbox", { name: "When it goes down" })).toBeChecked());
    await userEvent.click(within(ops).getByRole("checkbox", { name: "When it goes down" }));
    await userEvent.click(within(ops).getByRole("checkbox", { name: "When it is back" }));
    await userEvent.click(within(slack).getByRole("checkbox", { name: "When it goes down" }));
    await userEvent.click(within(section).getByRole("button", { name: "Save alerts" }));
    await waitFor(() => expect(puts).toEqual([{ policies: [{ channelId: CID, events: ["DOWN", "RECOVERED"] }] }]));
  });

  it("a failed load is not shown as no alerts, and cannot be saved over", async () => {
    stub(member);
    let broken = true;
    server.use(http.get(url(`/api/v2/monitors/${MID}/policies`), () => (broken ? apiError(500, "INTERNAL") : undefined)));
    renderApp(`/app/monitors/${MID}`);
    const section = await screen.findByRole("region", { name: "Alerts for Shop" });
    expect(await within(section).findByRole("alert")).toHaveTextContent("could not be loaded");
    expect(within(section).queryByRole("checkbox")).toBeNull();
    expect(within(section).queryByRole("button", { name: "Save alerts" })).toBeNull();
    broken = false;
    await userEvent.click(within(section).getByRole("button", { name: "Try again" }));
    const slack = await within(section).findByTestId(`policy-${CID2}`);
    await waitFor(() => expect(within(slack).getByRole("checkbox", { name: "When it goes down" })).toBeChecked());
  });

  it("hidden for guests", async () => {
    stub(guest);
    renderApp(`/app/monitors/${MID}`);
    await screen.findByRole("heading", { name: "Shop" });
    expect(screen.queryByRole("region", { name: "Alerts for Shop" })).toBeNull();
  });
});
