import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentDetail, MonitorDetail, MonitorSummary, RoundRow } from "../../src/api/types";
import { cronProblem, cronTime } from "../../src/components/cron";
import { features } from "../../src/features";
import { situation } from "../../src/pages/Dashboard";
import { setClipboard } from "../clipboard";
import { FakeEventSource } from "../fakeEventSource";
import { cronDetail, detail, IID, incident, incidentDetail, isoAt, latest, MID, MID2, newCron, regions, run, summary, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, guest, member, server, url } from "../server";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PING_URL = "https://api.example.com/hb/AbC123defGHI456jklMN78";
const NEW_URL = "https://api.example.com/hb/Zz9999defGHI456jklMN78";

let monitor: MonitorDetail;
let rounds: RoundRow[];
let checks: object[];
let monitorGets: number;

function stub(user: object = member) {
  monitorGets = 0;
  server.use(
    http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user })),
    http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
    http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [cronSummary()] })),
    http.get(url("/api/v2/channels"), () => HttpResponse.json({ channels: [] })),
    http.get(url(`/api/v2/monitors/${MID}`), () => {
      monitorGets++;
      return HttpResponse.json({ monitor });
    }),
    http.get(url(`/api/v2/monitors/${MID}/checks`), () => HttpResponse.json({ checks })),
    http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({ rounds })),
    http.get(url(`/api/v2/monitors/${MID}/policies`), () => HttpResponse.json({ policies: [] })),
  );
}

function cronSummary(over: Partial<MonitorSummary> = {}): MonitorSummary {
  return summary(MID, "Nightly backup", {
    type: "HEARTBEAT", target: null, state: { verdict: "UP", verdictSince: isoAt(T), regionStatus: {} }, ...over,
  });
}

/** The browser's own zone, whatever this machine's is. */
function browserZone(timeZone: string | undefined) {
  const real = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...real.call(this), timeZone: timeZone as string };
  });
}

const page = () => document.querySelector("main") ?? document.body;
/** "hb" is an internal code: it may not be read anywhere, titles and labels included. */
function expectNoRegionCode() {
  expect(document.body.textContent).not.toMatch(/\bhb\b/i);
  for (const el of document.querySelectorAll("[title], [aria-label]")) {
    expect(`${el.getAttribute("title")} ${el.getAttribute("aria-label")}`).not.toMatch(/\bhb\b/i);
  }
  expect(page().textContent).not.toMatch(/cities|\bcity\b/i);
}

async function openPage() {
  const app = renderApp(`/app/monitors/${MID}`);
  await screen.findByRole("heading", { level: 1, name: "Nightly backup" });
  await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
  return app;
}

const live = (at: number, verdict: string, result: object) => ({
  monitorId: MID, verdict, verdictSinceMs: String(at), regions: {},
  results: [{ result: { monitorId: MID, region: "hb", scheduledAtMs: String(at), startedAtMs: String(at), ...result }, late: false }],
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T + 2 * HOUR);
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  monitor = cronDetail();
  rounds = [run(T, "UP")];
  checks = [];
  stub();
});
afterEach(() => vi.unstubAllGlobals());

describe("creating a cron job", () => {
  async function create() {
    let body: unknown;
    monitor = newCron();
    rounds = [];
    server.use(
      http.post(url("/api/v2/monitors"), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ monitor, pingUrl: PING_URL }, { status: 201 });
      }),
    );
    const app = renderApp("/app/monitors/new");
    await userEvent.selectOptions(await screen.findByLabelText("Type"), "HEARTBEAT");
    await userEvent.type(screen.getByLabelText("Name"), "Nightly backup");
    await userEvent.selectOptions(screen.getByLabelText("How often it runs"), "Every day");
    await userEvent.click(screen.getByRole("button", { name: "Create monitor" }));
    const box = await screen.findByRole("group", { name: "Ping URL" });
    return { ...app, box, body };
  }

  it("creates a cron job and shows the URL once", async () => {
    const { box, body, router, queryClient, unmount } = await create();
    expect(body).toEqual({ type: "HEARTBEAT", name: "Nightly backup", periodS: 86_400, graceS: 300 });
    expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`);
    expect(within(box).getByTestId("ping-url")).toHaveTextContent(PING_URL);
    expect(within(box).getByTestId("ping-command")).toHaveTextContent(
      `0 3 * * * /opt/backup.sh && curl -fsS -m 10 --retry 5 -o /dev/null ${PING_URL}`,
    );
    await waitFor(() => expect(box).toHaveFocus());

    // Nowhere but on the page.
    const kept = [
      JSON.stringify(router.state.location),
      JSON.stringify(queryClient.getQueryCache().getAll().map((q) => [q.queryKey, q.state])),
      JSON.stringify(queryClient.getMutationCache().getAll().map((m) => m.state)),
      JSON.stringify({ ...localStorage }),
      JSON.stringify({ ...sessionStorage }),
    ];
    for (const k of kept) expect(k).not.toContain("/hb/");

    // A reload.
    unmount();
    FakeEventSource.reset();
    await openPage();
    expect(screen.queryByRole("group", { name: "Ping URL" })).toBeNull();
    expect(document.body.textContent).not.toContain(PING_URL);
    expect(screen.getByText(/AbC123…/)).toBeInTheDocument();
  });

  it("leaving the page and coming back does not show the URL again", async () => {
    const { router } = await create();
    await act(() => router.navigate("/app"));
    await screen.findByTestId(`monitor-row-${MID}`);
    await act(() => router.navigate(`/app/monitors/${MID}`));
    await screen.findByRole("heading", { level: 1, name: "Nightly backup" });
    expect(screen.queryByRole("group", { name: "Ping URL" })).toBeNull();
  });

  it("copies the URL, and says what to do when it can't", async () => {
    const { box } = await create();
    const writeText = vi.fn(() => Promise.resolve());
    setClipboard({ writeText });
    fireEvent.click(within(box).getByRole("button", { name: "Copy URL" }));
    await waitFor(() => expect(within(box).getByRole("status")).toHaveTextContent("Copied the URL."));
    expect(writeText).toHaveBeenCalledWith(PING_URL);
    setClipboard(undefined);
    fireEvent.click(within(box).getByRole("button", { name: "Copy URL" }));
    await waitFor(() => expect(within(box).getByRole("status")).toHaveTextContent("Copying isn't available here. The URL is selected: copy it by hand."));
    expect(getSelection()?.toString()).toBe(PING_URL);
  });

  it("says it copied the URL, also when the button is pressed as soon as it appears", async () => {
    setClipboard({ writeText: () => Promise.resolve() });
    // Before the effects of the first render have run.
    const seen = new MutationObserver(() => {
      const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Copy URL");
      if (!button) return;
      seen.disconnect();
      button.click();
    });
    seen.observe(document.body, { childList: true, subtree: true });
    const { box } = await create();
    await waitFor(() => expect(within(box).getByRole("status")).toHaveTextContent("Copied the URL."));
  });

  it("the form has only a cron job's fields, needs a name and keeps the focus", async () => {
    renderApp("/app/monitors/new");
    const type = await screen.findByLabelText("Type");
    await userEvent.selectOptions(type, "HEARTBEAT");
    expect(screen.getByLabelText("Type")).toBe(type);
    for (const gone of ["URL", "Interval", "Method", "Headers"]) expect(screen.queryByLabelText(gone)).toBeNull();
    expect(screen.queryByRole("group", { name: "Check from" })).toBeNull();
    expect(screen.queryByText("Advanced")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Create monitor" }));
    expect(await screen.findByTestId("error-name")).toHaveTextContent("Enter a name");
    expect(screen.getByLabelText("Name")).toHaveFocus();
  });

  it.each([
    [apiError(503, "PINGS_NOT_CONFIGURED", "Cron job monitors aren't available on this server yet"), "Cron job monitors aren't available on this server yet"],
    [apiError(409, "LIMIT_REACHED", "A guest can have at most 1 cron job monitor"), "A guest can have at most 1 cron job monitor"],
  ])("says why it can't be created", async (answer, text) => {
    server.use(http.post(url("/api/v2/monitors"), () => answer));
    renderApp("/app/monitors/new");
    await userEvent.selectOptions(await screen.findByLabelText("Type"), "HEARTBEAT");
    await userEvent.type(screen.getByLabelText("Name"), "Job");
    await userEvent.click(screen.getByRole("button", { name: "Create monitor" }));
    expect(await screen.findByTestId("form-error")).toHaveTextContent(text);
  });

  it("isn't offered while the switch is off", async () => {
    vi.spyOn(features, "heartbeats", "get").mockReturnValue(false);
    vi.spyOn(features, "ports", "get").mockReturnValue(false);
    renderApp("/app/monitors/new");
    const type = await screen.findByLabelText("Type");
    expect(within(type).getAllByRole("option").map((o) => o.textContent)).toEqual(["HTTP status", "Keyword"]);
  });
});

describe("editing a cron job", () => {
  async function edit() {
    let body: unknown;
    server.use(
      http.patch(url(`/api/v2/monitors/${MID}`), async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ monitor });
      }),
    );
    renderApp(`/app/monitors/${MID}/edit`);
    await screen.findByDisplayValue("Nightly backup");
    return () => body;
  }

  it("shows and sends only its own fields, with the switch off too", async () => {
    vi.spyOn(features, "heartbeats", "get").mockReturnValue(false);
    const body = await edit();
    expect(screen.getByLabelText("Type")).toBeDisabled();
    expect(screen.getByLabelText("Type")).toHaveDisplayValue("Cron job");
    expect(screen.queryByLabelText("URL")).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("How long to wait before alerting"), "1 hour");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body()).toEqual({ name: "Nightly backup", graceS: 3600 }));
  });

  it("keeps a period that the list doesn't have", async () => {
    monitor = cronDetail({ periodS: 5400, graceS: 45 });
    const body = await edit();
    expect(screen.getByLabelText("How often it runs")).toHaveDisplayValue("Every 90 minutes");
    expect(screen.getByLabelText("How long to wait before alerting")).toHaveDisplayValue("45 seconds");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body()).toEqual({ name: "Nightly backup" }));
  });

  it.each([
    ["a period", {}],
    ["an expression", { periodS: null, cronExpr: "0 3 * * *", timezone: "Europe/Berlin" }],
  ])("changing only the name does not send the schedule: %s", async (_, hb) => {
    monitor = cronDetail(hb);
    const body = await edit();
    await userEvent.type(screen.getByLabelText("Name"), " 2");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body()).toEqual({ name: "Nightly backup 2" }));
  });

  it("shows a stored expression, and sends the zone with a changed one", async () => {
    // A valid name that is in no browser's list.
    monitor = cronDetail({ periodS: null, cronExpr: "0 3 * * *", timezone: "US/Eastern" });
    const body = await edit();
    expect(screen.getByLabelText("Schedule")).toHaveDisplayValue("Cron expression");
    expect(screen.getByLabelText("Cron expression")).toHaveValue("0 3 * * *");
    expect(screen.getByLabelText("Time zone")).toHaveValue("US/Eastern");
    expect(screen.queryByLabelText("How often it runs")).toBeNull();
    await userEvent.clear(screen.getByLabelText("Cron expression"));
    await userEvent.type(screen.getByLabelText("Cron expression"), "0 4 * * *");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body()).toEqual({ name: "Nightly backup", cronExpr: "0 4 * * *", timezone: "US/Eastern" }));
  });

  it("a changed zone is sent with its expression", async () => {
    monitor = cronDetail({ periodS: null, cronExpr: "0 3 * * *", timezone: "Europe/Berlin" });
    const body = await edit();
    await userEvent.selectOptions(screen.getByLabelText("Time zone"), "America/New_York");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body()).toEqual({ name: "Nightly backup", cronExpr: "0 3 * * *", timezone: "America/New_York" }));
  });

  it("switches from a period to an expression", async () => {
    browserZone("Europe/Berlin");
    const body = await edit();
    await userEvent.selectOptions(screen.getByLabelText("Schedule"), "Cron expression");
    expect(screen.getByLabelText("Time zone")).toHaveValue("Europe/Berlin");
    await userEvent.type(screen.getByLabelText("Cron expression"), "0 3 * * *");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body()).toEqual({ name: "Nightly backup", cronExpr: "0 3 * * *", timezone: "Europe/Berlin" }));
  });

  it("switches from an expression to a period, whatever is left in the other field", async () => {
    monitor = cronDetail({ periodS: null, cronExpr: "0 3 * * *", timezone: "Europe/Berlin" });
    const body = await edit();
    await userEvent.clear(screen.getByLabelText("Cron expression"));
    await userEvent.selectOptions(screen.getByLabelText("Schedule"), "Every N minutes, hours or days");
    await userEvent.selectOptions(screen.getByLabelText("How often it runs"), "Every day");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body()).toEqual({ name: "Nightly backup", periodS: 86_400 }));
  });
});

describe("a cron expression in the form", () => {
  async function open(zone: string | undefined = "Europe/Berlin") {
    const posts: unknown[] = [];
    monitor = newCron();
    rounds = [];
    browserZone(zone);
    server.use(
      http.post(url("/api/v2/monitors"), async ({ request }) => {
        posts.push(await request.json());
        return HttpResponse.json({ monitor, pingUrl: PING_URL }, { status: 201 });
      }),
    );
    renderApp("/app/monitors/new");
    await userEvent.selectOptions(await screen.findByLabelText("Type"), "HEARTBEAT");
    await userEvent.type(screen.getByLabelText("Name"), "Nightly backup");
    await userEvent.selectOptions(screen.getByLabelText("Schedule"), "Cron expression");
    return posts;
  }
  const save = () => userEvent.click(screen.getByRole("button", { name: "Create monitor" }));

  it("sends an expression and a zone", async () => {
    const posts = await open();
    expect(screen.getByLabelText("Time zone")).toHaveValue("Europe/Berlin");
    expect(screen.queryByLabelText("How often it runs")).toBeNull();
    await userEvent.type(screen.getByLabelText("Cron expression"), " 30  2 * * 1-5 ");
    await save();
    await screen.findByRole("group", { name: "Ping URL" });
    expect(posts).toEqual([{ type: "HEARTBEAT", name: "Nightly backup", cronExpr: "30 2 * * 1-5", timezone: "Europe/Berlin", graceS: 300 }]);
  });

  it.each([
    ["Asia/Kolkata", "Asia/Kolkata"],
    ["Asia/Calcutta", "Asia/Calcutta"],
    ["UTC", "UTC"],
    ["Etc/Unknown", "UTC"],
    [undefined, "UTC"],
  ])("a browser in %s starts with %s", async (zone, value) => {
    browserZone(zone);
    renderApp("/app/monitors/new");
    await userEvent.selectOptions(await screen.findByLabelText("Type"), "HEARTBEAT");
    await userEvent.selectOptions(screen.getByLabelText("Schedule"), "Cron expression");
    const select = screen.getByLabelText<HTMLSelectElement>("Time zone");
    expect(select).toHaveValue(value);
    const names = [...select.options].map((o) => o.value);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(["UTC", "Europe/Berlin", "America/New_York"]));
  });

  it("checks only the form of an expression, as the API does", () => {
    for (const good of ["0 3 * * *", "*/5 0-6 1,15 JAN-MAR mon", "99 99 99 99 99", " 0\t3  * * * "]) expect(cronProblem(good)).toBeNull();
    for (const bad of ["", "0 3 * *", "0 0 3 * * *", "@daily", "TZ=UTC 0 3 * * *"]) expect(cronProblem(bad)).not.toBeNull();
    expect(cronProblem(`${"1,".repeat(46)}1 * * * *`)).toMatch(/at most 100 characters/);
    expect(cronProblem(`${"1,".repeat(45)}11 * * * *`)).toBeNull();
  });

  it("a rejected expression keeps the focus and sends nothing", async () => {
    const posts = await open();
    await userEvent.type(screen.getByLabelText("Cron expression"), "@daily");
    await save();
    expect(await screen.findByTestId("error-cronExpr")).toHaveTextContent("A cron expression can only have letters, digits, spaces and * / , -");
    expect(screen.getByLabelText("Cron expression")).toHaveFocus();
    expect(posts).toEqual([]);
  });

  it("says to write 0 for a Sunday written as 7, and only then", async () => {
    await open();
    const field = screen.getByLabelText("Cron expression");
    await userEvent.type(field, "7 7 7 7 0");
    expect(screen.queryByText(/For Sunday, write 0 instead of 7/)).toBeNull();
    await userEvent.clear(field);
    await userEvent.type(field, "0 3 * * 5-7");
    expect(screen.getByText(/For Sunday, write 0 instead of 7/)).toBeInTheDocument();
  });

  it("says what the waiting time and the clock changes mean", async () => {
    await open();
    expect(screen.getByLabelText("How long to wait before alerting")).toHaveAccessibleDescription(/longer than the job runs.*pings at its end/);
    expect(screen.getByLabelText("Time zone")).toHaveAccessibleDescription(/hourly job isn't checked during the repeated hour in autumn.*skipped hour in spring isn't checked that day/);
  });

  it("puts the API's answer at the field", async () => {
    await open();
    server.use(
      http.post(url("/api/v2/monitors"), () =>
        HttpResponse.json(
          { error: { code: "VALIDATION_FAILED", message: "Invalid", details: [{ path: ["timezone"], message: "Unknown time zone" }] } },
          { status: 400 },
        ),
      ),
    );
    await userEvent.type(screen.getByLabelText("Cron expression"), "0 3 * * *");
    await save();
    expect(await screen.findByTestId("error-timezone")).toHaveTextContent("Unknown time zone");
  });
});

describe("a cron expression on the job's page", () => {
  const cron = { periodS: null, cronExpr: "0 3 * * *", timezone: "Europe/Berlin" };
  const NEXT = isoAt(T + 14 * HOUR); // 02:00 UTC, 03:00 in Berlin
  const facts = () => screen.getByTestId("cron-facts");

  it("shows the next run in that zone", async () => {
    monitor = cronDetail({ ...cron, nextDueAt: NEXT });
    await openPage();
    expect(facts()).toHaveTextContent("Schedule0 3 * * * (Europe/Berlin)");
    expect(facts()).toHaveTextContent("Next runWednesday, 16 December, 03:00 in Europe/Berlin, in 12 h");
    expect(facts()).toHaveTextContent("16 December, 02:00:00 UTC");
    expect(facts()).toHaveTextContent("Without a ping by 16 December, 02:05:00 UTC, the run counts as missed.");
    expect(page().textContent).not.toMatch(/Checking the schedule|Next ping/);
  });

  it("before the first ping there is a next run, but no deadline", async () => {
    monitor = newCron();
    monitor.heartbeat = { ...monitor.heartbeat!, ...cron, nextDueAt: NEXT };
    rounds = [];
    await openPage();
    expect(facts()).toHaveTextContent("03:00 in Europe/Berlin");
    expect(page().textContent).not.toMatch(/counts as missed/);
    expect(screen.getByText(/Nothing is judged and no alert is sent until the job calls its ping URL/)).toBeInTheDocument();
  });

  it("a zone this browser doesn't know leaves the time in UTC", async () => {
    monitor = cronDetail({ ...cron, timezone: "Mars/Base", nextDueAt: NEXT });
    await openPage();
    expect(facts()).toHaveTextContent("Next run16 December, 02:00:00 UTC, in 12 h");
  });

  it("a run that is due and not missed yet", async () => {
    monitor = cronDetail({ ...cron, nextDueAt: isoAt(T + 2 * HOUR - 2 * MIN) });
    await openPage();
    expect(facts()).toHaveTextContent("Next runwas due Tuesday, 15 December, 14:58 in Europe/Berlin, 2 min ago");
  });

  it("shows a schedule error and says no alerts are sent", async () => {
    const error = "The day of the week (fifth field) isn't valid. Use 0 to 6 or SUN to SAT. Sunday is 0, not 7.";
    monitor = newCron();
    monitor.heartbeat = { ...monitor.heartbeat!, ...cron, cronExpr: "0 3 * * 7", scheduleError: error };
    rounds = [];
    await openPage();
    expect(facts()).toHaveTextContent(error);
    expect(facts()).toHaveTextContent("No missed-run alerts are sent until this is fixed. Pings are still recorded.");
    expect(within(facts()).getByRole("link", { name: "Change the schedule" })).toHaveAttribute("href", `/app/monitors/${MID}/edit`);
    expect(page().textContent).not.toMatch(/Checking the schedule|Next run|until the job calls/);
  });

  it("checks the schedule until the answer is there, then stops asking", async () => {
    monitor = newCron({ updatedAt: isoAt(T + 2 * HOUR) });
    monitor.heartbeat = { ...monitor.heartbeat!, ...cron };
    await openPage();
    expect(facts()).toHaveTextContent("Checking the schedule");
    monitor = { ...monitor, heartbeat: { ...monitor.heartbeat!, nextDueAt: NEXT } };
    await waitFor(() => expect(facts()).toHaveTextContent("03:00 in Europe/Berlin"), { timeout: 4000 });
    expect(page().textContent).not.toMatch(/Checking the schedule/);
    // Past the one read after a change, which every cron job has.
    await new Promise((r) => setTimeout(r, 4500));
    const before = monitorGets;
    await new Promise((r) => setTimeout(r, 3000));
    expect(monitorGets).toBe(before);
  });

  it("says when the answer takes longer than usual, and still takes it", async () => {
    monitor = cronDetail(cron);
    monitor.heartbeat!.nextDueAt = null;
    await openPage();
    expect(facts()).toHaveTextContent("Checking the schedule");
    vi.setSystemTime(T + 2 * HOUR + 31_000);
    await waitFor(() => expect(facts()).toHaveTextContent("Checking the schedule takes longer than usual."), { timeout: 4000 });
    monitor = cronDetail({ ...cron, nextDueAt: NEXT });
    await waitFor(() => expect(facts()).toHaveTextContent("03:00 in Europe/Berlin"), { timeout: 13_000 });
  });

  it("a paused job is checked after it is resumed", async () => {
    monitor = cronDetail({ ...cron, nextDueAt: null }, { pausedAt: isoAt(T + HOUR) });
    await openPage();
    expect(facts()).toHaveTextContent("The schedule is checked after the monitor is resumed.");
    expect(facts()).not.toHaveTextContent("Checking the schedule");
    const before = monitorGets;
    await new Promise((r) => setTimeout(r, 2500));
    expect(monitorGets).toBe(before);
  });

  it("a live ping doesn't put a known schedule back to being checked", async () => {
    monitor = cronDetail({ ...cron, nextDueAt: NEXT });
    await openPage();
    const at = T + 2 * HOUR;
    server.use(http.get(url(`/api/v2/monitors/${MID}`), () => new Promise<never>(() => {})));
    act(() => FakeEventSource.last.emit("live", live(at, "VERDICT_UP", { ok: true })));
    await waitFor(() => expect(facts()).toHaveTextContent("Last ping14:00:00 UTC"));
    expect(facts()).not.toHaveTextContent("Checking the schedule");
  });
});

describe("a cron job's page", () => {
  it("says it is waiting for the first ping", async () => {
    monitor = newCron();
    rounds = [];
    await openPage();
    expect(screen.getAllByText(/Waiting for the first ping/).length).toBeGreaterThan(0);
    expect(screen.getByTestId("verdict-badge")).toHaveTextContent("No data");
    expect(await screen.findByText(/No runs yet/)).toBeInTheDocument();
    expect(page().textContent).not.toMatch(/\bdown\b(?! *when)|uptime|%/i);
    expect(screen.queryByText("Next ping")).toBeNull();
    expectNoRegionCode();
  });

  it("shows the last run, the next one and the duration, without cities or a link", async () => {
    await openPage();
    const facts = screen.getByTestId("cron-facts");
    expect(facts).toHaveTextContent("Last ping12:00:00 UTC, the run succeeded");
    expect(facts).toHaveTextContent("Duration4 min 12 s");
    expect(facts).toHaveTextContent("Next pingexpected by 16 December, 12:00:00 UTC, in 22 h");
    expect(facts).toHaveTextContent("Without a ping by 16 December, 12:05:00 UTC, the run counts as missed.");
    expect(facts).toHaveTextContent("Scheduleevery day");
    expect(await screen.findByText("Succeeded")).toBeInTheDocument();
    expect(screen.queryAllByTestId(/^waterfall-|^region-chip-/)).toHaveLength(0);
    expect(document.querySelector('a[target="_blank"][href=""], a[href="null"]')).toBeNull();
    expectNoRegionCode();
  });

  it("asks for the last 30 runs", async () => {
    let limit: string | null = null;
    server.use(
      http.get(url(`/api/v2/monitors/${MID}/rounds`), ({ request }) => {
        limit = new URL(request.url).searchParams.get("limit");
        return HttpResponse.json({ rounds });
      }),
    );
    await openPage();
    await waitFor(() => expect(limit).toBe("30"));
  });

  it("the time left counts down once a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(T + 2 * HOUR);
    await openPage();
    expect(screen.getByTestId("cron-facts")).toHaveTextContent("in 22 h");
    act(() => void vi.advanceTimersByTime(MIN));
    expect(screen.getByTestId("cron-facts")).toHaveTextContent("in 21 h 59 min");
  });

  it("a ping that is late but not missed yet, and a time that is out of date", async () => {
    monitor = cronDetail({ nextDueAt: isoAt(T + 2 * HOUR - 2 * MIN) });
    const { unmount } = await openPage();
    expect(screen.getByTestId("cron-facts")).toHaveTextContent("Next pingwas expected by 13:58:00 UTC, 2 min ago");
    unmount();
    FakeEventSource.reset();
    monitor = cronDetail({ nextDueAt: isoAt(T + HOUR) });
    await openPage();
    expect(screen.queryByText("Next ping")).toBeNull();
  });

  it("a paused job has no expected time", async () => {
    monitor = cronDetail({}, { pausedAt: isoAt(T + HOUR) });
    await openPage();
    expect(screen.queryByText("Next ping")).toBeNull();
    expect(page().textContent).not.toMatch(/expected by/);
    expect(screen.getByText(/pings are not judged/)).toBeInTheDocument();
    expect(page().textContent).not.toMatch(/no checks are sent/);
  });

  it("a run that started and hasn't finished", async () => {
    monitor = cronDetail({ startedAt: isoAt(T + HOUR) });
    await openPage();
    expect(screen.getByTestId("cron-facts")).toHaveTextContent("started 13:00:00 UTC, not finished");
  });

  it("shows a run we could not judge", async () => {
    monitor = cronDetail({}, {
      latest: [latest("hb", T + HOUR, { ok: false, source: "PROBE_UNAVAILABLE", errorClass: "PROBE_UNAVAILABLE", errorDetail: "INGEST_GAP" })],
    });
    rounds = [run(T + HOUR, "UNKNOWN"), run(T, "UP")];
    await openPage();
    expect(await screen.findByText("We couldn't receive pings around 13:00 UTC, so this run wasn't judged then.")).toBeInTheDocument();
    const word = screen.getByText("Not judged");
    expect(word.querySelector("i")).toHaveClass("cell", "none");
    expect(screen.getAllByTestId("run-cell").at(-1)).toHaveClass("cell", "none");
    expect(screen.getByTestId("verdict-badge")).toHaveTextContent("Up");
  });

  it("tells a missed run from a failed one where it knows", async () => {
    rounds = [run(T + 90 * MIN, "DOWN"), run(T + HOUR, "DOWN"), run(T - 3 * DAY, "DOWN")];
    const check = (at: number, errorClass: string) => ({ ...latest("hb", at, { ok: false, errorClass, totalMs: null }) });
    checks = [check(T + HOUR, "HEARTBEAT_MISSED"), check(T + 90 * MIN, "HEARTBEAT_FAILED")];
    await openPage();
    expect(await screen.findByText("No ping by 13:00 UTC.")).toBeInTheDocument();
    expect(screen.getByText("The job reported a failure at 13:30 UTC.")).toBeInTheDocument();
    expect(screen.getByText("Missed or failed")).toBeInTheDocument();
    for (const c of screen.getAllByTestId("run-cell")) expect(c).toHaveClass("fail");
  });

  it("a live ping updates the run, the next time and the history", async () => {
    await openPage();
    await screen.findByText("Succeeded");
    const at = T + 2 * HOUR;
    rounds = [run(at, "DOWN"), run(T, "UP")];
    monitor = cronDetail({ lastPingAt: isoAt(at), lastPingOk: false, lastRunMs: null, nextDueAt: isoAt(at + DAY) }, { state: { verdict: "DOWN", verdictSince: isoAt(at), regionStatus: {} } });
    act(() => FakeEventSource.last.emit("live", live(at, "VERDICT_DOWN", { ok: false, errorClass: "HEARTBEAT_FAILED" })));
    await waitFor(() => expect(screen.getByTestId("cron-facts")).toHaveTextContent("Last ping14:00:00 UTC, the job reported a failure"));
    expect(screen.getByTestId("verdict-badge")).toHaveTextContent("Down");
    await waitFor(() => expect(screen.getAllByTestId("run-cell")).toHaveLength(2));
    expectNoRegionCode();
  });

  it("asks again for the next time after a change that the scheduler still has to see", async () => {
    monitor = cronDetail({}, { updatedAt: isoAt(T + 2 * HOUR - 1000) });
    await openPage();
    const before = monitorGets;
    await waitFor(() => expect(monitorGets).toBeGreaterThan(before), { timeout: 6000 });
  });

  it("replacing the URL asks first, then shows the new one once", async () => {
    let posts = 0;
    server.use(http.post(url(`/api/v2/monitors/${MID}/ping-url`), () => (posts++, HttpResponse.json({ pingUrl: NEW_URL }))));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { queryClient } = await openPage();
    const button = screen.getByRole("button", { name: "Replace this URL" });
    await userEvent.click(button);
    expect(confirm.mock.calls[0]?.[0]).toMatch(/The current URL stops working at once/);
    expect(posts).toBe(0);
    confirm.mockReturnValue(true);
    await userEvent.click(button);
    const box = await screen.findByRole("group", { name: "Ping URL" });
    expect(posts).toBe(1);
    expect(within(box).getByTestId("ping-url")).toHaveTextContent(NEW_URL);
    expect(box).toHaveFocus();
    const caches = [queryClient.getQueryCache().getAll().map((q) => q.state), queryClient.getMutationCache().getAll().map((m) => m.state)];
    expect(JSON.stringify(caches)).not.toContain("/hb/");
  });

  it("a replacement that got no answer may have worked", async () => {
    server.use(http.post(url(`/api/v2/monitors/${MID}/ping-url`), () => HttpResponse.error()));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await openPage();
    await userEvent.click(screen.getByRole("button", { name: "Replace this URL" }));
    expect(await screen.findByText(/the old URL may already have stopped/)).toHaveAttribute("role", "alert");
  });
});

describe("a cron job on the dashboard", () => {
  it("is one row of squares, with no city", async () => {
    server.use(
      http.get(url("/api/v2/monitors/history"), () =>
        HttpResponse.json({
          history: {
            [MID]: [
              { scheduledAt: isoAt(T - 2 * HOUR), verdict: "UP", regions: { hb: true } },
              { scheduledAt: isoAt(T - HOUR), verdict: "UNKNOWN", regions: { hb: false } },
              { scheduledAt: isoAt(T), verdict: "DOWN", regions: { hb: false } },
            ],
          },
        }),
      ),
    );
    renderApp("/app");
    const row = await screen.findByTestId(`monitor-row-${MID}`);
    expect(await within(row).findByText("Last 3 runs: 1 good, 1 missed or failed, 1 not judged.")).toBeInTheDocument();
    expect([...row.querySelectorAll("[data-cells]")].map((c) => c.getAttribute("data-cells"))).toEqual(["p", "s", "f"]);
    expect(within(row).getByText("Cron job")).toBeInTheDocument();
    expect(within(row).queryByRole("list", { name: "Cities" })).toBeNull();
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    act(() => FakeEventSource.last.emit("live", live(T + HOUR, "VERDICT_UP", { ok: false, errorClass: "PROBE_UNAVAILABLE", errorDetail: "INGEST_GAP" })));
    await waitFor(() => expect(row.querySelectorAll("[data-cells]")).toHaveLength(4));
    expect([...row.querySelectorAll("[data-cells]")].at(-1)).toHaveAttribute("data-cells", "s");
    expect(row.innerHTML).not.toMatch(/\bhb\b|HB/);
  });

  it("waits for its first ping", async () => {
    server.use(http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [cronSummary({ state: null })] })));
    renderApp("/app");
    const row = await screen.findByTestId(`monitor-row-${MID}`);
    expect(within(row).getByText("waiting for the first ping")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Nightly backup is waiting for its first ping.");
  });

  it("the situation speaks of runs", () => {
    const city = () => "a city";
    const at = (verdict: "UP" | "DOWN") => ({ verdict, verdictSince: isoAt(T), regionStatus: {} });
    const cron = (over: Partial<MonitorSummary> = {}) => cronSummary(over);
    const shop = summary(MID2, "Shop");
    expect(situation([cron()], city).line).toBe("Its last run succeeded.");
    expect(situation([cron(), shop], city).line).toBe("All of the latest checks and runs passed.");
    expect(situation([cron({ state: at("DOWN") })], city).line).toBe("Its last run was missed or failed.");
    expect(situation([cron({ state: at("DOWN") }), { ...shop, state: at("DOWN") }], city).line).toBe(
      "Shop fails its checks. The last run of Nightly backup was missed or failed.",
    );
    expect(situation([cron({ pausedAt: isoAt(T) })], city).line).toBe("Its pings are not judged while it is paused.");
    expect(situation([cron({ state: null }), shop], city).line).toContain("Nightly backup is waiting for its first ping.");
  });
});

describe("a cron job's incidents", () => {
  const missed = { monitorName: "Nightly backup", errorClass: "HEARTBEAT_MISSED", failingRegions: ["hb"], firstFailureAt: isoAt(T), openedAt: isoAt(T + 3000) };
  let inc: IncidentDetail;

  beforeEach(() => {
    inc = incidentDetail({
      ...missed, summary: null,
      timeline: [{ id: "1", at: isoAt(T + 3000), kind: "OPENED", actor: "system", data: { error_class: "HEARTBEAT_MISSED", failing_regions: ["hb"] } }],
    });
    rounds = [run(T, "DOWN"), run(T - DAY, "UP")];
    server.use(http.get(url(`/api/v2/incidents/${IID}`), () => HttpResponse.json({ incident: inc })));
  });

  it("the page speaks of the run", async () => {
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent("No ping from Nightly backup came in time");
    expect(screen.getByText("Expected by")).toHaveTextContent("Expected by 12:00:00 UTC");
    expect(screen.queryByText(/Failed from/)).toBeNull();
    expect(screen.getByText("Incident opened: no ping came in time")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Missed run")).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByTestId("strip-cell")).toHaveLength(1));
    expect(page().textContent).not.toMatch(/HEARTBEAT_|\brounds?\b|checks pass/i);
    expectNoRegionCode();
  });

  it("a resolved one names the ping that closed it", async () => {
    inc = { ...inc, errorClass: "HEARTBEAT_FAILED", status: "RESOLVED", resolvedAt: isoAt(T + HOUR), durationMs: HOUR };
    rounds = [run(T + HOUR - 1000, "UP"), run(T, "DOWN")];
    renderApp(`/app/incidents/${IID}`);
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent("Nightly backup reported a failure");
    await waitFor(() => expect(screen.getByText("Successful run")).toBeInTheDocument());
    expect(page().textContent).not.toMatch(/HEARTBEAT_/);
    expectNoRegionCode();
  });

  it("the list has no city either", async () => {
    server.use(http.get(url("/api/v2/incidents"), () => HttpResponse.json({ incidents: [incident({ ...missed, summary: null })] })));
    renderApp("/app/incidents");
    const row = await screen.findByTestId(`incident-row-${IID}`);
    expect(row).toHaveTextContent("No ping came in time");
    expect(row.textContent).not.toMatch(/hb|from/i);
  });
});

describe("bringing cron jobs into an account", () => {
  const monitors = [
    { id: "m1", name: "Shop", type: "HTTP", target: "https://shop.example" },
    { id: "m2", name: "Backup", type: "HEARTBEAT", target: null },
  ];
  const open = (pendingMerge: object) => {
    server.use(http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: { ...member, pendingMerge } })));
    renderApp("/app/keep-monitors");
  };

  it("counts them against their own room", async () => {
    open({ room: 5, cronRoom: 0, monitors });
    expect(await screen.findByText(/has room for 5 more, and 0 of them can be cron jobs/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: /Backup/ }));
    expect(screen.getByText("1 picked, room for 5. 1 cron job picked, room for 0.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Keep/ })).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: /Backup/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Shop/ }));
    expect(screen.getByRole("button", { name: "Keep 1, delete 1" })).toBeEnabled();
  });

  it("an API that leaves the number out", async () => {
    open({ room: 1, monitors });
    await userEvent.click(await screen.findByRole("checkbox", { name: /Backup.*Cron job/ }));
    expect(screen.getByText("1 picked, room for 1.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep 1, delete 1" })).toBeEnabled();
  });
});

describe("the crontab example", () => {
  it("follows the period, and has no time where a crontab can't say it", () => {
    expect([60, 300, 3600, 21_600, 86_400, 604_800].map(cronTime)).toEqual(["* * * * *", "*/5 * * * *", "0 * * * *", "0 */6 * * *", "0 3 * * *", "0 3 * * 1"]);
    // A month has up to 31 days, so "monthly" is not every 30 days.
    expect([5400, 2_592_000].map(cronTime)).toEqual([null, null]);
  });
});

it("an HTTP monitor's form still sends what it did", async () => {
  let body: Record<string, unknown> = {};
  server.use(
    http.post(url("/api/v2/monitors"), async ({ request }) => {
      body = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json({ monitor: detail() }, { status: 201 });
    }),
  );
  stub(guest);
  renderApp("/app/monitors/new");
  // To the cron job and back: the URL typed before is still there.
  await userEvent.type(await screen.findByLabelText("URL"), "https://shop.example.com/");
  await userEvent.selectOptions(screen.getByLabelText("Type"), "HEARTBEAT");
  await userEvent.selectOptions(screen.getByLabelText("Type"), "HTTP");
  await waitFor(() => expect(screen.getByRole("checkbox", { name: /Frankfurt/ })).toBeChecked());
  await userEvent.click(screen.getByRole("button", { name: "Create monitor" }));
  await waitFor(() => expect(body).toMatchObject({ type: "HTTP", name: "shop.example.com", target: "https://shop.example.com/" }));
  expect(body).not.toHaveProperty("periodS");
  expect(body).not.toHaveProperty("graceS");
});
