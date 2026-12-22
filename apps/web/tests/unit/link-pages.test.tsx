import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { IID, isoAt, T } from "../fixtures";
import { renderApp } from "../render";
import { apiError, server, url } from "../server";

const TOKEN = "tok.en";

function stubAck(get: () => Response) {
  const posts: string[] = [];
  server.use(
    http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
    http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
    http.get(url(`/api/v2/ack/${TOKEN}`), get),
    http.post(url(`/api/v2/ack/${TOKEN}`), () => {
      posts.push(TOKEN);
      return HttpResponse.json({ incident: { id: IID, status: "ACKNOWLEDGED", acknowledgedAt: isoAt(T) } });
    }),
  );
  return posts;
}

describe("link pages", () => {
  it("ack link page", async () => {
    const posts = stubAck(() =>
      HttpResponse.json({ incident: { id: IID, monitorName: "Shop API", status: "OPEN", openedAt: isoAt(T), summary: "Down everywhere." } }),
    );
    renderApp(`/ack/${TOKEN}`);
    expect(await screen.findByRole("heading", { name: "Shop API" })).toBeInTheDocument();
    expect(screen.getByText("Down everywhere.")).toBeInTheDocument();
    expect(posts).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Acknowledge incident" }));
    expect(await screen.findByText("Acknowledged")).toBeInTheDocument();
    expect(posts).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Acknowledge incident" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the incident" })).toHaveAttribute("href", `/app/incidents/${IID}`);
    expect(document.title).toBe("Shop API is down | Keepalive");
  });

  it("an incident that resolved before the press says so", async () => {
    stubAck(() =>
      HttpResponse.json({ incident: { id: IID, monitorName: "Shop API", status: "OPEN", openedAt: isoAt(T), summary: null } }),
    );
    server.use(
      http.post(url(`/api/v2/ack/${TOKEN}`), () => HttpResponse.json({ incident: { id: IID, status: "RESOLVED", acknowledgedAt: null } })),
    );
    renderApp(`/ack/${TOKEN}`);
    await userEvent.click(await screen.findByRole("button", { name: "Acknowledge incident" }));
    expect(await screen.findByText("This incident is already resolved.")).toBeInTheDocument();
    expect(screen.queryByText("Acknowledged")).toBeNull();
  });

  it("an ack link that can't be loaded isn't called invalid", async () => {
    stubAck(() => apiError(500, "INTERNAL"));
    renderApp(`/ack/${TOKEN}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("The incident could not be loaded.");
    expect(screen.queryByText("This link isn't valid")).toBeNull();
  });

  it("an expired ack link says so", async () => {
    const posts = stubAck(() => apiError(410, "LINK_EXPIRED", "This link has expired"));
    renderApp(`/ack/${TOKEN}`);
    expect(await screen.findByRole("heading", { name: "This link has expired" })).toBeInTheDocument();
    expect(within(screen.getByRole("main")).getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
    expect(posts).toEqual([]);
  });

  it("verify-email page", async () => {
    const bodies: unknown[] = [];
    let fail: Response | null = null;
    server.use(
      http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
      http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
      http.post(url("/api/v2/channels/verify"), async ({ request }) => {
        bodies.push(await request.json());
        return fail ?? HttpResponse.json({ channel: {} });
      }),
    );
    renderApp(`/verify-email/${TOKEN}`);
    await userEvent.click(await screen.findByRole("button", { name: "Confirm address" }));
    expect(await screen.findByText("Address confirmed. This inbox can get alerts now.")).toBeInTheDocument();
    const main = () => within(screen.getByRole("main"));
    expect(main().getByRole("link", { name: "Go to Alerts" })).toHaveAttribute("href", "/app/channels");
    expect(document.title).toBe("Confirm an alert address | Keepalive");
    expect(bodies).toEqual([{ token: TOKEN }]);

    // What really gives a new link: adding the address again (there is no "send again").
    for (const [status, code, says] of [
      [400, "LINK_INVALID", "This link isn't valid."],
      [410, "LINK_EXPIRED", "This link has expired."],
    ] as const) {
      fail = apiError(status, code);
      document.body.innerHTML = "";
      renderApp(`/verify-email/${TOKEN}`);
      await userEvent.click(await screen.findByRole("button", { name: "Confirm address" }));
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          `${says} To get a new one, open Alerts, delete the channel and add the address again.`,
        ),
      );
      expect(main().getByRole("link", { name: "Alerts" })).toHaveAttribute("href", "/app/channels");
    }
  });
});
