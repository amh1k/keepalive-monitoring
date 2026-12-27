import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MonitorDetail } from "../../src/api/types";
import { CertificateLine } from "../../src/components/CertificateLine";
import { features } from "../../src/features";
import { FakeEventSource } from "../fakeEventSource";
import { detail, isoAt, MID, regions, T } from "../fixtures";
import { renderApp } from "../render";
import { guest, member, server, url } from "../server";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const off = () => vi.spyOn(features, "certificates", "get").mockReturnValue(false);
const cert = (ms: number, over: Partial<MonitorDetail> = {}) =>
  detail({ tlsWarnDays: 14, tls: { notAfter: isoAt(T + ms), issuer: "R11" }, ...over });
const line = () => screen.getByTestId("certificate");

describe("certificate line", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(T); // 15 December 2026, 12:00 UTC
  });

  it("shows days left and the issuer", () => {
    const { rerender, container } = render(<CertificateLine m={cert(60 * DAY + HOUR)} />);
    expect(line()).toHaveTextContent(/^Certificate: 61 days left, issued by R11, expires 13 February 2027, 13:00:00 UTC$/);
    rerender(<CertificateLine m={cert(13 * HOUR)} />);
    expect(line()).toHaveTextContent("Certificate: 1 day left, issued by R11, expires 16 December, 01:00:00 UTC");
    rerender(<CertificateLine m={cert(6 * HOUR)} />);
    expect(line()).toHaveTextContent("Certificate: expires today at 18:00:00 UTC, issued by R11");
    rerender(<CertificateLine m={cert(-2 * DAY)} />);
    expect(line()).toHaveTextContent("Certificate: expired on 13 December, 12:00:00 UTC, issued by R11");
    rerender(<CertificateLine m={detail({ tls: { notAfter: isoAt(T + 5 * DAY), issuer: null }, followRedirects: true })} />);
    expect(line()).toHaveTextContent(/^Certificate of the final address: 5 days left, expires 20 December/);
    rerender(<CertificateLine m={detail({ tls: null })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("uses the accent only inside the warning window", () => {
    const { rerender } = render(<CertificateLine m={cert(14 * DAY + HOUR)} />);
    expect(line().style.color).toBe("");
    rerender(<CertificateLine m={cert(14 * DAY)} />);
    expect(line().style.color).toBe("var(--accent)");
    rerender(<CertificateLine m={cert(14 * DAY, { tlsWarnDays: 7 })} />);
    expect(line().style.color).toBe("");
  });

  it("counts down while the page stays open", () => {
    render(<CertificateLine m={cert(15 * DAY)} />);
    expect(line()).toHaveTextContent("15 days left");
    act(() => void vi.advanceTimersByTime(DAY));
    expect(line()).toHaveTextContent("14 days left");
    expect(line().style.color).toBe("var(--accent)");
  });
});

describe("certificate on the monitor's pages", () => {
  let monitor: MonitorDetail;
  let bodies: Record<string, unknown>[];
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    monitor = cert(400 * DAY, { tlsWarnDays: 30 });
    bodies = [];
    const record = async ({ request }: { request: Request }) => {
      bodies.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ monitor });
    };
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
      http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions })),
      http.get(url("/api/v2/monitors"), () => HttpResponse.json({ monitors: [] })),
      http.get(url("/api/v2/channels"), () => HttpResponse.json({ channels: [] })),
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor })),
      http.get(url(`/api/v2/monitors/${MID}/*`), () => HttpResponse.json({ checks: [], rounds: [], policies: [] })),
      http.post(url("/api/v2/monitors"), record),
      http.patch(url(`/api/v2/monitors/${MID}`), record),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const LABEL = "Warn me this many days before";
  const press = (name: string) => userEvent.click(screen.getByRole("button", { name }));
  const retype = async (el: HTMLElement, text: string) => {
    await userEvent.clear(el);
    await userEvent.type(el, text);
  };

  it("the monitor page has the line, for guests too, and not with the switch off", async () => {
    server.use(http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest })));
    const { unmount } = renderApp(`/app/monitors/${MID}`);
    expect(await screen.findByTestId("certificate")).toHaveTextContent("issued by R11");
    unmount();
    off();
    renderApp(`/app/monitors/${MID}`);
    await screen.findByRole("heading", { name: "Shop" });
    expect(screen.queryByTestId("certificate")).toBeNull();
  });

  it("a new https monitor starts with 14 days", async () => {
    renderApp("/app/monitors/new");
    const address = await screen.findByLabelText("URL");
    expect(screen.queryByLabelText(LABEL)).toBeNull();
    await userEvent.type(address, "https://shop.example.com/");
    expect(screen.getByLabelText(LABEL)).toHaveValue(14);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Frankfurt" })).toBeChecked());
    await press("Create monitor");
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]!.tlsWarnDays).toBe(14);
  });

  it("only whole numbers from 1 to 90 are saved", async () => {
    renderApp(`/app/monitors/${MID}/edit`);
    const days = await screen.findByLabelText(LABEL);
    expect(days).toHaveValue(30);
    for (const [text, message] of [["0", "Use 1 to 90"], ["91", "Use 1 to 90"], ["7.5", "Use a whole number"]] as const) {
      await retype(days, text);
      await press("Save changes");
      await waitFor(() => expect(screen.getByTestId("error-tlsWarnDays")).toHaveTextContent(message));
    }
    await userEvent.clear(days);
    await press("Save changes");
    await waitFor(() => expect(screen.getByTestId("error-tlsWarnDays")).toHaveTextContent("Use 1 to 90"));
    expect(bodies).toEqual([]);
    await userEvent.type(days, "7");
    await press("Save changes");
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]!.tlsWarnDays).toBe(7);
  });

  it("an http address saves without the field, even after a wrong number", async () => {
    renderApp(`/app/monitors/${MID}/edit`);
    await retype(await screen.findByLabelText(LABEL), "0");
    await retype(screen.getByLabelText("URL"), "http://shop.example.com/");
    expect(screen.queryByLabelText(LABEL)).toBeNull();
    await press("Save changes");
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).not.toHaveProperty("tlsWarnDays");
  });

  it("says which certificate is watched when redirects are followed", async () => {
    const HINT = "After a redirect, only the certificate of the final address is watched.";
    const { unmount } = renderApp(`/app/monitors/${MID}/edit`);
    const box = await screen.findByLabelText("Follow redirects");
    expect(screen.queryByText(HINT)).toBeNull();
    await userEvent.click(box);
    expect(screen.getByText(HINT)).toBeInTheDocument();
    expect(box).toHaveAccessibleDescription(HINT);
    await retype(screen.getByLabelText("URL"), "http://shop.example.com/");
    expect(screen.queryByText(HINT)).toBeNull();
    unmount();
    off();
    monitor = { ...monitor, followRedirects: true };
    renderApp(`/app/monitors/${MID}/edit`);
    expect(await screen.findByLabelText("Follow redirects")).toBeChecked();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it("with the switch off, the form neither shows nor sends the days", async () => {
    off();
    renderApp(`/app/monitors/${MID}/edit`);
    await screen.findByLabelText("URL");
    expect(screen.queryByLabelText(LABEL)).toBeNull();
    await userEvent.type(screen.getByLabelText("Name"), " 2");
    await press("Save changes");
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).not.toHaveProperty("tlsWarnDays");
  });
});
