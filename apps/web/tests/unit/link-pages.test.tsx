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
    let fail = false;
    server.use(
      http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
      http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
      http.post(url("/api/v2/channels/verify"), async ({ request }) => {
        bodies.push(await request.json());
        return fail ? apiError(400, "LINK_INVALID", "This link is not valid") : HttpResponse.json({ channel: {} });
      }),
    );
    renderApp(`/verify-email/${TOKEN}`);
    await userEvent.click(await screen.findByRole("button", { name: "Confirm address" }));
    expect(await screen.findByText("Address confirmed. Alerts will go to this inbox.")).toBeInTheDocument();
    expect(bodies).toEqual([{ token: TOKEN }]);

    fail = true;
    document.body.innerHTML = "";
    renderApp(`/verify-email/${TOKEN}`);
    await userEvent.click(await screen.findByRole("button", { name: "Confirm address" }));
    await waitFor(() =>
      expect(screen.getByText("This link isn't valid. Ask for a new one from the Alerts page.")).toBeInTheDocument(),
    );
  });
});
