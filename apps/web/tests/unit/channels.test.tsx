import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Alert, Channel } from "../../src/api/types";
import { FakeEventSource } from "../fakeEventSource";
import { AID, alertRow, channel, CID, CID2, delivery, isoAt, regions, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

let channels: Channel[];
let created: unknown[];
let alertGets: number;
let alertSeq: Alert[];
let retries: string[];

function stub() {
  created = [];
  alertGets = 0;
  retries = [];
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/channels"), () => HttpResponse.json({ channels })),
    http.post(url("/api/v2/channels"), async ({ request }) => {
      const body = (await request.json()) as { type: Channel["type"]; name: string; config: { url?: string } };
      created.push(body);
      if (body.config.url?.startsWith("https://discord.example")) {
        return apiError(400, "UNOFFICIAL_HOST", "Use a Discord webhook URL from discord.com");
      }
      const ch = channel({ id: CID2, type: body.type, name: body.name, target: "hooks.example.com/…" });
      channels = [...channels, ch];
      return HttpResponse.json(body.type === "WEBHOOK" ? { channel: ch, signingSecret: "s3cr3t-once" } : { channel: ch }, { status: 201 });
    }),
    http.post(url(`/api/v2/channels/${CID}/test`), () => HttpResponse.json({ alertId: AID }, { status: 202 })),
    http.get(url(`/api/v2/alerts/${AID}`), () => {
      const a = alertSeq[Math.min(alertGets, alertSeq.length - 1)]!;
      alertGets++;
      return HttpResponse.json({ alert: a });
    }),
    http.post(url("/api/v2/alerts/:id/retry"), ({ params }) => {
      retries.push(String(params.id));
      return HttpResponse.json({ alert: alertRow({ id: String(params.id), status: "PENDING" }) });
    }),
    http.get(url(`/api/v2/channels/${CID}/deliveries`), () =>
      HttpResponse.json({
        deliveries: [
          delivery({ id: "d3", outboxId: "a3", at: isoAt(T), delivered: false, httpStatus: 404, latencyMs: 212, error: "404 Not Found" }),
          delivery({ id: "d2", outboxId: "a2", at: isoAt(T - 60_000), latencyMs: 388 }),
          delivery({ id: "d1", outboxId: "a1", at: isoAt(T - 120_000), latencyMs: 1100, httpStatus: 200 }),
        ],
      }),
    ),
    http.get(url(`/api/v2/channels/${CID2}/deliveries`), () => HttpResponse.json({ deliveries: [] })),
  );
}

async function open() {
  renderApp("/app/channels");
  const h = await screen.findByRole("heading", { name: "Alert channels" });
  expect(document.title).toBe("Alert channels | Keepalive");
  return h;
}

describe("channels", () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    channels = [channel()];
    alertSeq = [alertRow()];
  });
  afterEach(() => vi.unstubAllGlobals());

  it("create each channel type", async () => {
    stub();
    await open();
    const form = screen.getByRole("region", { name: "New channel" });
    const type = within(form).getByRole("group", { name: "Type" });
    await userEvent.click(within(type).getByRole("button", { name: "Email" }));
    expect(within(form).getByLabelText("Email address")).toBeInTheDocument();
    await userEvent.click(within(type).getByRole("button", { name: "Slack" }));
    expect(within(form).getByLabelText("Slack incoming webhook URL")).toBeInTheDocument();

    await userEvent.click(within(type).getByRole("button", { name: "Discord" }));
    await userEvent.type(within(form).getByLabelText("Name"), "#ops");
    await userEvent.type(within(form).getByLabelText("Discord webhook URL"), "https://discord.example/api/webhooks/1/x");
    await userEvent.click(within(form).getByRole("button", { name: "Save channel" }));
    expect(await within(form).findByText("Use a Discord webhook URL from discord.com")).toBeInTheDocument();
    expect(created).toEqual([{ type: "DISCORD", name: "#ops", config: { url: "https://discord.example/api/webhooks/1/x" } }]);

    await userEvent.click(within(type).getByRole("button", { name: "Webhook" }));
    const u = within(form).getByLabelText("Webhook URL");
    await userEvent.clear(u);
    await userEvent.type(u, "https://hooks.example.com/k");
    await userEvent.click(within(form).getByRole("button", { name: "Save channel" }));
    expect(await within(form).findByText("s3cr3t-once")).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Copy secret" })).toBeInTheDocument();
    expect(created.at(-1)).toEqual({ type: "WEBHOOK", name: "#ops", config: { url: "https://hooks.example.com/k" } });
  });

  it("a saved channel is named, the fields are cleared, and a second press saves nothing", async () => {
    stub();
    await open();
    const form = screen.getByRole("region", { name: "New channel" });
    await userEvent.click(within(form).getByRole("button", { name: "Webhook" }));
    await userEvent.type(within(form).getByLabelText("Name"), "Bot");
    await userEvent.type(within(form).getByLabelText("Webhook URL"), "https://hooks.example.com/k");
    const save = within(form).getByRole("button", { name: "Save channel" });
    await userEvent.click(save);
    await waitFor(() => expect(within(form).getByRole("status")).toHaveTextContent("Saved the Webhook channel Bot."));
    expect(within(form).getByLabelText("Name")).toHaveValue("");
    expect(within(form).getByLabelText("Webhook URL")).toHaveValue("");
    expect(within(form).getByText("s3cr3t-once")).toBeInTheDocument();
    await userEvent.click(save);
    expect(await within(form).findByText("Enter a name")).toBeInTheDocument();
    expect(within(form).getByLabelText("Name")).toHaveFocus();
    expect(created).toHaveLength(1);
    // The empty press doesn't take away a secret that can't be shown again.
    expect(within(form).getByText("s3cr3t-once")).toBeInTheDocument();
  });

  it("the last allowed channel still shows its signing secret", async () => {
    channels = Array.from({ length: 9 }, (_, i) => channel({ id: `${CID.slice(0, -1)}${i}`, name: `c${i}` }));
    stub();
    server.use(http.get(url("/api/v2/channels/:id/deliveries"), () => HttpResponse.json({ deliveries: [] })));
    await open();
    const form = screen.getByRole("region", { name: "New channel" });
    await userEvent.click(within(form).getByRole("button", { name: "Webhook" }));
    await userEvent.type(within(form).getByLabelText("Name"), "Bot");
    await userEvent.type(within(form).getByLabelText("Webhook URL"), "https://hooks.example.com/k");
    await userEvent.click(within(form).getByRole("button", { name: "Save channel" }));
    expect(await within(form).findByText("s3cr3t-once")).toBeInTheDocument();
    expect(await within(form).findByText(/An account can have 10 channels/)).toBeInTheDocument();
  });

  it("guests get a link to create an account", async () => {
    stub();
    server.use(http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })));
    await open();
    expect(within(screen.getByRole("main")).getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/register");
  });

  it("a delivery log that can't be loaded doesn't claim that nothing was sent", async () => {
    stub();
    server.use(http.get(url(`/api/v2/channels/${CID}/deliveries`), () => apiError(500, "INTERNAL")));
    await open();
    expect(await screen.findByText(/The delivery log could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing sent yet/)).toBeNull();
  });

  it("the signing secret is never shown again after a reload", async () => {
    stub();
    await open();
    const form = screen.getByRole("region", { name: "New channel" });
    await userEvent.click(within(form).getByRole("button", { name: "Webhook" }));
    await userEvent.type(within(form).getByLabelText("Name"), "Bot");
    await userEvent.type(within(form).getByLabelText("Webhook URL"), "https://hooks.example.com/k");
    await userEvent.click(within(form).getByRole("button", { name: "Save channel" }));
    await within(form).findByText("s3cr3t-once");
    screen.getByRole("heading", { name: "Alert channels" }); // still mounted
    // A fresh page load (new cache) has no secret anywhere.
    document.body.innerHTML = "";
    await open();
    await screen.findByText("Bot");
    expect(screen.queryByText("s3cr3t-once")).toBeNull();
  });

  it("send test shows the result", async () => {
    alertSeq = [alertRow(), alertRow({ status: "SENDING" }), alertRow({ status: "DELIVERED", attempts: 1, deliveredAt: isoAt(T + 400) })];
    stub();
    await open();
    const row = await screen.findByTestId(`channel-row-${CID}`);
    await userEvent.click(within(row).getByRole("button", { name: "Send test" }));
    expect(await within(row).findByText("Delivered in 0.4 s", {}, { timeout: 6000 })).toBeInTheDocument();
    const settled = alertGets;
    await new Promise((r) => setTimeout(r, 1300));
    expect(alertGets).toBe(settled); // polling stopped
  }, 10_000);

  it.each([
    ["this API", alertRow({ status: "SKIPPED", attempts: 1, skipReason: "channel disabled" })],
    ["an older API", alertRow({ status: "DELIVERED", attempts: 1, lastError: "skipped: channel disabled", deliveredAt: isoAt(T + 40) })],
  ])("a test that was not sent says why, and polling stops, with %s", async (_, a) => {
    alertSeq = [a];
    stub();
    await open();
    const row = await screen.findByTestId(`channel-row-${CID}`);
    await userEvent.click(within(row).getByRole("button", { name: "Send test" }));
    expect(await within(row).findByText("Not sent")).toBeInTheDocument();
    expect(within(row).getByText("The channel is switched off.")).toBeInTheDocument();
    expect(within(row).queryByText(/Delivered|Sending/)).toBeNull();
    expect(within(row).queryByRole("button", { name: "Retry" })).toBeNull(); // the API retries failed alerts only
    expect(within(row).getByRole("button", { name: "Send test" })).toBeEnabled();
    const settled = alertGets;
    await new Promise((r) => setTimeout(r, 1300));
    expect(alertGets).toBe(settled);
  });

  it("a failed test shows the error and Retry", async () => {
    alertSeq = [alertRow({ status: "FAILED", attempts: 1, lastError: "404 Not Found" })];
    stub();
    await open();
    const row = await screen.findByTestId(`channel-row-${CID}`);
    await userEvent.click(within(row).getByRole("button", { name: "Send test" }));
    expect(await within(row).findByText("404 Not Found")).toBeInTheDocument();
    await userEvent.click(within(row).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(retries).toEqual([AID]));
  });

  it("delivery log and retry", async () => {
    stub();
    await open();
    const log = await screen.findByRole("table", { name: /Delivery log/ });
    const rows = await within(log).findAllByTestId(/^delivery-/);
    expect(rows.map((r) => r.dataset.testid)).toEqual(["delivery-d3", "delivery-d2", "delivery-d1"]);
    expect(within(rows[0]!).getByText("404")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("388 ms")).toBeInTheDocument();
    expect(within(rows[2]!).getByText("1.1 s")).toBeInTheDocument();
    await userEvent.click(within(rows[0]!).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(retries).toEqual(["a3"]));
    expect(await within(log).findByText("Pending")).toBeInTheDocument();
  });

  it("email channels show their verification state", async () => {
    channels = [channel({ type: "EMAIL", name: "On-call inbox", verified: false, target: "a•••@example.com" })];
    stub();
    await open();
    const row = await screen.findByTestId(`channel-row-${CID}`);
    expect(within(row).getByText("Check your inbox")).toBeInTheDocument();
    expect(within(row).getByText(/To get a new link, delete this channel and add the address again/)).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Send test" })).toBeNull();
  });
});
