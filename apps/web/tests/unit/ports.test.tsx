import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LatestResult, MonitorDetail } from "../../src/api/types";
import { hostOf, isIpTarget } from "../../src/components/hostPort";
import { features } from "../../src/features";
import { FakeEventSource } from "../fakeEventSource";
import { channel, CID, detail, IID, incidentDetail, isoAt, latest, MID, MID2, regions, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

let monitor: MonitorDetail;
let posts: Record<string, unknown>[];
let patches: Record<string, unknown>[];

/** What a port check measures: it has no first byte, and only TLS has a handshake. */
const tcpResult = (region: string, over: Partial<LatestResult> = {}) =>
  latest(region, T, { statusCode: null, dnsMs: 12, connectMs: 24, tlsMs: null, ttfbMs: null, totalMs: 37, ...over });

const tcp = (over: Partial<MonitorDetail> = {}) =>
  detail({
    type: "TCP", name: "Orders db", target: "db.example.com:5432", headerNames: [], expectStatus: null,
    latest: ["fra", "iad", "sin"].map((r) => tcpResult(r)), ...over,
  });
const tls = (over: Partial<MonitorDetail> = {}) =>
  tcp({
    type: "TLS", name: "Mail", target: "mail.example.com:993", tlsWarnDays: 30,
    latest: ["fra", "iad", "sin"].map((r) => tcpResult(r, { tlsMs: 40, totalMs: 77 })), ...over,
  });

function stub(user: object = member) {
  posts = [];
  patches = [];
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
    http.get(url("/api/v2/channels"), () => HttpResponse.json({ channels: [channel()] })),
    http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor })),
    http.get(url(`/api/v2/monitors/${MID}/*`), () => HttpResponse.json({ checks: [], rounds: [], policies: [] })),
    http.post(url("/api/v2/monitors"), async ({ request }) => {
      posts.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ monitor }, { status: 201 });
    }),
    http.patch(url(`/api/v2/monitors/${MID}`), async ({ request }) => {
      patches.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ monitor });
    }),
  );
}

const ADDRESS = "Host and port";
const DAYS = "Warn me this many days before";
const press = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const pick = async (type: string) => userEvent.selectOptions(await screen.findByLabelText("Type"), type);
const options = () => within(screen.getByLabelText("Type")).getAllByRole("option").map((o) => o.textContent);
/** userEvent reads [ as the start of a key name. */
const enter = async (text: string) => {
  const box = screen.getByLabelText(ADDRESS);
  await userEvent.clear(box);
  await userEvent.type(box, text.replace(/\[/g, "[["));
};

async function openNew(type: "TCP" | "TLS") {
  const app = renderApp("/app/monitors/new");
  await waitFor(() => expect(options()).toContain("Port (TCP)"));
  await pick(type);
  await waitFor(() => expect(screen.getByRole("checkbox", { name: "Frankfurt" })).toBeChecked());
  return app;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T + 60_000);
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  monitor = tcp();
  stub();
});
afterEach(() => vi.unstubAllGlobals());

describe("creating a port or certificate monitor", () => {
  it("the form asks for host and port", async () => {
    await openNew("TCP");
    expect(screen.getByLabelText(ADDRESS)).toHaveAttribute("placeholder", "db.example.com:5432");
    expect(screen.getByLabelText(ADDRESS)).toHaveAccessibleDescription(/when a connection opens in time.*incomplete startup packet.*normal/);
    for (const gone of ["URL", "Method", "Expected status", "Max latency (ms)", "Headers", "Body", "Keyword", "Follow redirects", DAYS]) {
      expect(screen.queryByLabelText(gone), gone).toBeNull();
    }
    for (const kept of ["Name", "Interval", "Timeout (ms)", "Cities that must agree"]) expect(screen.getByLabelText(kept)).toBeInTheDocument();
    expect(screen.getByLabelText("Timeout (ms)")).toHaveAccessibleDescription(/connection/);
  });

  it("sends exactly what a TCP monitor has", async () => {
    const { router } = await openNew("TCP");
    await enter(" DB.example.com:5432 ");
    await press("Create monitor");
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      type: "TCP", name: "DB.example.com", target: "DB.example.com:5432", timeoutMs: 10_000, intervalS: 60,
      regions: ["fra", "iad", "sin"], quorum: null,
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`));
  });

  it("sends exactly what a TLS monitor has, without a port too", async () => {
    await openNew("TLS");
    expect(screen.getByLabelText(ADDRESS)).toHaveAccessibleDescription(/certificate is valid for this host.*443/);
    expect(screen.getByLabelText(DAYS)).toHaveValue(14);
    await enter("mail.example.com");
    await press("Create monitor");
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      type: "TLS", name: "mail.example.com", target: "mail.example.com", timeoutMs: 10_000, intervalS: 60,
      regions: ["fra", "iad", "sin"], quorum: null, tlsWarnDays: 14,
    });
  });

  it("without the certificate switch the days are neither shown nor sent", async () => {
    vi.spyOn(features, "certificates", "get").mockReturnValue(false);
    await openNew("TLS");
    expect(screen.queryByLabelText(DAYS)).toBeNull();
    await enter("mail.example.com:993");
    await press("Create monitor");
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).not.toHaveProperty("tlsWarnDays");
  });

  it("takes an IPv6 address in brackets", async () => {
    await openNew("TLS");
    await enter("[2606:4700::1111]:443");
    expect(screen.getByLabelText("Name")).toHaveAttribute("placeholder", "2606:4700::1111");
    await press("Create monitor");
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ target: "[2606:4700::1111]:443", name: "2606:4700::1111" });
  });

  it("fields filled in for another type are neither sent nor in the way", async () => {
    renderApp("/app/monitors/new");
    await waitFor(() => expect(options()).toContain("Port (TCP)"));
    await userEvent.type(screen.getByLabelText("URL"), "https://shop.example.com/");
    await pick("KEYWORD");
    await userEvent.type(screen.getByLabelText("Keyword"), "ok");
    await userEvent.selectOptions(screen.getByLabelText("Method"), "POST");
    await userEvent.type(screen.getByLabelText("Body"), "x");
    await userEvent.type(screen.getByLabelText("Headers"), "no colon");
    await userEvent.type(screen.getByLabelText("Expected status"), "nonsense");
    await userEvent.type(screen.getByLabelText("Max latency (ms)"), "99999");
    await userEvent.clear(screen.getByLabelText(DAYS));

    await pick("HEARTBEAT");
    await pick("TCP");
    await enter("db.example.com:5432");
    await press("Create monitor");
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(Object.keys(posts[0]!).sort()).toEqual(["intervalS", "name", "quorum", "regions", "target", "timeoutMs", "type"]);
  });

  it("back on HTTP the form checks and sends a URL again", async () => {
    await openNew("TLS");
    await press("Create monitor");
    expect(await screen.findByTestId("error-target")).toHaveTextContent("Enter the host and port to check");
    await enter("db.example.com:5432");
    await pick("HTTP");
    // An error about a host and port says nothing about a URL.
    expect(screen.queryByTestId("error-target")).toBeNull();
    await press("Create monitor");
    expect(await screen.findByTestId("error-target")).toHaveTextContent("Use an http:// or https:// URL");
    await pick("TCP");
    expect(screen.queryByTestId("error-target")).toBeNull();
    await pick("HTTP");
    await userEvent.clear(screen.getByLabelText("URL"));
    await userEvent.type(screen.getByLabelText("URL"), "http://shop.example.com/");
    await press("Create monitor");
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      type: "HTTP", name: "shop.example.com", target: "http://shop.example.com/", method: "GET", body: null, expectStatus: [[200, 399]],
      keyword: null, keywordMode: null, timeoutMs: 10_000, intervalS: 60, regions: ["fra", "iad", "sin"], quorum: null,
      followRedirects: false, maxLatencyMs: null, headers: {},
    });
  });

  it("says that STARTTLS isn't supported, for its ports only", async () => {
    await openNew("TLS");
    await enter("mail.example.com:587");
    expect(screen.getByLabelText(ADDRESS)).toHaveAccessibleDescription(/Port 587 usually starts without TLS.*STARTTLS.*isn't supported/);
    await enter("mail.example.com:143");
    expect(screen.getByLabelText(ADDRESS)).toHaveAccessibleDescription(/STARTTLS/);
    await enter("mail.example.com:993");
    expect(screen.getByLabelText(ADDRESS)).not.toHaveAccessibleDescription(/STARTTLS/);
    await pick("TCP");
    await enter("mail.example.com:587");
    expect(screen.getByLabelText(ADDRESS)).not.toHaveAccessibleDescription(/STARTTLS/);
  });

  it.each([
    [400, "PORT_NOT_ALLOWED", "Port 25 can't be monitored", "target"],
    [400, "TARGET_DENIED", "This host has asked not to be monitored", "target"],
    [400, "UNSAFE_TARGET", "The target must resolve to a public host", "target"],
    [429, "TARGET_DAILY_LIMIT", "An account can add at most 50 new hosts and ports a day. The count starts again at 00:00 UTC", "target"],
    [503, "TRY_LATER", "This target can't be checked right now, try again shortly", "target"],
    [403, "GUEST_NOT_ALLOWED", "Create an account to monitor a port or a certificate", "type"],
    [403, "TYPE_NOT_AVAILABLE", "Port and certificate monitors are not available", "type"],
  ])("%i %s is shown at its field, which gets the focus", async (status, code, message, field) => {
    server.use(http.post(url("/api/v2/monitors"), () => apiError(status, code, message)));
    await openNew("TCP");
    await enter("db.example.com:5432");
    await press("Create monitor");
    expect(await screen.findByTestId(`error-${field}`)).toHaveTextContent(message);
    await waitFor(() => expect(screen.getByLabelText(field === "type" ? "Type" : ADDRESS)).toHaveFocus());
  });

  it("the API decides what a valid target is", async () => {
    server.use(
      http.post(url("/api/v2/monitors"), () =>
        apiError(400, "VALIDATION_FAILED", "The request is invalid", [{ path: ["target"], message: "Add a port, such as example.com:5432" }]),
      ),
    );
    await openNew("TCP");
    await enter("db.example.com");
    await press("Create monitor");
    expect(await screen.findByTestId("error-target")).toHaveTextContent("Add a port, such as example.com:5432");
  });

  it("is offered to members, with the switch on only", async () => {
    const { unmount } = renderApp("/app/monitors/new");
    await waitFor(() => expect(options()).toEqual(["HTTP status", "Keyword", "Port (TCP)", "Certificate (TLS)", "Cron job"]));
    unmount();
    stub(guest);
    const asGuest = renderApp("/app/monitors/new");
    await screen.findByLabelText("Type");
    await waitFor(() => expect(asGuest.queryClient.isFetching()).toBe(0));
    expect(options()).toEqual(["HTTP status", "Keyword", "Cron job"]);
    asGuest.unmount();
    stub();
    vi.spyOn(features, "ports", "get").mockReturnValue(false);
    const off = renderApp("/app/monitors/new");
    await screen.findByLabelText("Type");
    await waitFor(() => expect(off.queryClient.isFetching()).toBe(0));
    expect(options()).toEqual(["HTTP status", "Keyword", "Cron job"]);
  });
});

describe("editing a port or certificate monitor", () => {
  it("shows and sends only its own fields, with the switch off too", async () => {
    vi.spyOn(features, "ports", "get").mockReturnValue(false);
    renderApp(`/app/monitors/${MID}/edit`);
    expect(await screen.findByLabelText(ADDRESS)).toHaveValue("db.example.com:5432");
    expect(screen.getByLabelText("Type")).toBeDisabled();
    expect(screen.getByLabelText("Type")).toHaveDisplayValue("Port (TCP)");
    await press("Save changes");
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      name: "Orders db", target: "db.example.com:5432", timeoutMs: 10_000, intervalS: 60, regions: ["fra", "iad", "sin"], quorum: null,
    });
  });

  it("a TLS monitor keeps its warning days", async () => {
    monitor = tls();
    renderApp(`/app/monitors/${MID}/edit`);
    expect(await screen.findByLabelText(DAYS)).toHaveValue(30);
    expect(screen.getByLabelText("Type")).toHaveDisplayValue("Certificate (TLS)");
    await press("Save changes");
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      name: "Mail", target: "mail.example.com:993", timeoutMs: 10_000, intervalS: 60, regions: ["fra", "iad", "sin"], quorum: null, tlsWarnDays: 30,
    });
  });

  it("a new target that is refused because the type is off is explained at the target", async () => {
    server.use(
      http.patch(url(`/api/v2/monitors/${MID}`), () => apiError(403, "TYPE_NOT_AVAILABLE", "Port and certificate monitors are not available")),
    );
    renderApp(`/app/monitors/${MID}/edit`);
    await screen.findByLabelText(ADDRESS);
    await enter("db2.example.com:5432");
    await press("Save changes");
    expect(await screen.findByTestId("error-target")).toHaveTextContent("Port and certificate monitors are not available");
    await waitFor(() => expect(screen.getByLabelText(ADDRESS)).toHaveFocus());
  });
});

describe("a port or certificate monitor's page", () => {
  const openPage = async (name: string) => {
    const app = renderApp(`/app/monitors/${MID}`);
    await screen.findByRole("heading", { level: 1, name });
    await screen.findByTestId("waterfall-fra");
    return app;
  };
  const phases = (region: string) =>
    [...screen.getByTestId(`waterfall-${region}`).querySelectorAll("[data-track] [data-phase]")].map((p) => p.getAttribute("data-phase"));

  it("phases that don't exist aren't drawn", async () => {
    monitor = tcp({ latest: [tcpResult("fra"), tcpResult("iad", { dnsMs: null, connectMs: 24, totalMs: 24 }), tcpResult("sin")] });
    const { unmount } = await openPage("Orders db");
    // The total is rounded on its own, so it can be more than its parts. That is not a transfer.
    expect(phases("fra")).toEqual(["dns", "connect"]);
    expect(screen.getByTestId("waterfall-fra")).toHaveTextContent(/^Frankfurt 37 msDNS 12 ms, Connect 24 ms$/);
    expect(phases("iad")).toEqual(["connect"]);
    expect(screen.getByTestId("waterfall-iad")).not.toHaveTextContent(/DNS|TLS|First byte|Transfer/);
    unmount();

    monitor = tls();
    await openPage("Mail");
    expect(phases("fra")).toEqual(["dns", "connect", "tls"]);
    expect(screen.getByTestId("waterfall-fra")).toHaveTextContent(/^Frankfurt 77 msDNS 12 ms, Connect 24 ms, TLS 40 ms$/);
  });

  it("an IP address has no DNS phase, whatever the probe reports", async () => {
    for (const target of ["192.0.2.10:5432", "[2001:db8::1]:5432"]) {
      monitor = tcp({ target, latest: ["fra", "iad", "sin"].map((r) => tcpResult(r, { dnsMs: 0, totalMs: 24 })) });
      const { unmount } = await openPage("Orders db");
      expect(phases("fra")).toEqual(["connect"]);
      expect(screen.getByTestId("waterfall-fra")).not.toHaveTextContent(/DNS|\b0 ms/);
      unmount();
    }
  });

  it("a refused connection says so and how far it got", async () => {
    monitor = tcp({
      latest: ["fra", "iad", "sin"].map((r) => tcpResult(r, { ok: false, connectMs: null, totalMs: 14, errorClass: "TCP_REFUSED", errorDetail: "connection refused" })),
    });
    await openPage("Orders db");
    expect(phases("fra")).toEqual(["failed", "dns"]);
    expect(screen.getByTestId("waterfall-fra")).toHaveTextContent("refusedDNS 12 ms, Failed at 14 msTCP_REFUSED connection refused");
  });

  it("the target is text, not a link", async () => {
    await openPage("Orders db");
    const target = screen.getByText("Port (TCP), db.example.com:5432");
    expect(target.closest("a")).toBeNull();
    expect(document.querySelector('a[href*="5432"], a[target="_blank"]')).toBeNull();
    expect(document.title).toBe("Orders db is up | Keepalive");
  });

  it("the certificate event and line exist for TLS, not for TCP", async () => {
    const { unmount } = await openPage("Orders db");
    let row = within(await screen.findByTestId(`policy-${CID}`));
    expect(row.getAllByRole("checkbox").map((c) => c.closest("label")!.textContent)).toEqual(["When it goes down", "When it is back", "Slower than usual"]);
    let saved: unknown;
    server.use(
      http.put(url(`/api/v2/monitors/${MID}/policies`), async ({ request }) => {
        saved = await request.json();
        return HttpResponse.json(saved as object);
      }),
    );
    await userEvent.click(row.getByRole("checkbox", { name: "When it goes down" }));
    await press("Save alerts");
    await waitFor(() => expect(saved).toEqual({ policies: [{ channelId: CID, events: ["DOWN", "RECOVERED"] }] }));
    expect(screen.queryByTestId("certificate")).toBeNull();
    unmount();

    monitor = tls({ tls: { notAfter: isoAt(T + 20 * 86_400_000), issuer: "R11" } });
    await openPage("Mail");
    expect(screen.getByTestId("certificate")).toHaveTextContent("Certificate: 20 days left, issued by R11");
    row = within(await screen.findByTestId(`policy-${CID}`));
    expect(row.getByRole("checkbox", { name: "Certificate expiring" })).toBeInTheDocument();
  });

  it("a live answer draws the same phases", async () => {
    monitor = tcp({ target: "192.0.2.10:5432" });
    await openPage("Orders db");
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    const at = T + 60_000;
    act(() =>
      FakeEventSource.last.emit("live", {
        monitorId: MID, verdict: "VERDICT_UP", verdictSinceMs: String(T), regions: { fra: { ok: true, ms: 31 } },
        results: [{ result: { monitorId: MID, region: "fra", ok: true, scheduledAtMs: String(at), startedAtMs: String(at), timings: { dnsMs: 0, connectMs: 30, totalMs: 31 } }, late: false }],
      }),
    );
    await waitFor(() => expect(screen.getByTestId("waterfall-fra")).toHaveTextContent(/^Frankfurt 31 msConnect 30 ms$/));
  });
});

describe("a host:port target elsewhere", () => {
  it("the dashboard shows it as it is", async () => {
    server.use(
      http.get(url("/api/v2/monitors"), () =>
        HttpResponse.json({
          monitors: [
            summary(MID, "Orders", { type: "TCP", target: "db.example.com:5432" }),
            summary(MID2, "V6", { type: "TLS", target: "[2001:db8::1]:443" }),
          ],
        }),
      ),
    );
    renderApp("/app");
    expect(within(await screen.findByTestId(`monitor-row-${MID}`)).getByText("db.example.com:5432")).toBeInTheDocument();
    expect(within(screen.getByTestId(`monitor-row-${MID2}`)).getByText("[2001:db8::1]:443")).toBeInTheDocument();
  });

  it("an incident page opens", async () => {
    server.use(
      http.get(url(`/api/v2/incidents/${IID}`), () =>
        HttpResponse.json({ incident: incidentDetail({ monitorName: "Orders db", errorClass: "TCP_REFUSED", summary: "Down in all 3 regions with TCP_REFUSED." }) }),
      ),
    );
    renderApp(`/app/incidents/${IID}`);
    expect((await screen.findAllByText(/TCP_REFUSED/)).length).toBeGreaterThan(0);
  });

  it("hostOf and isIpTarget read every form the API stores", () => {
    expect(["db.example.com:5432", "mail.example.com", "192.0.2.10:22", "[2001:db8::1]:443", "[2001:db8::1]", ":443", "http:443"].map(hostOf)).toEqual([
      "db.example.com", "mail.example.com", "192.0.2.10", "2001:db8::1", "2001:db8::1", "", "http",
    ]);
    expect(["db.example.com:5432", "192.0.2.10:22", "[2001:db8::1]:443", "1.example.com:22"].map(isIpTarget)).toEqual([false, true, true, false]);
  });
});
