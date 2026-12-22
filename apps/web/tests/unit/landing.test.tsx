import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { delay, http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { renderApp } from "../render";
import { detail, MID } from "../fixtures";
import { apiError, guest, member, server, url } from "../server";

const NOTICE = "The live demo is temporarily unavailable.";
const TRY = "Check from 3 cities";
const DEMO = "Or try the demo: break our test site and see the alert";
/** The hero's button; the call to action at the bottom of the page repeats it. */
const tryButton = () => screen.getAllByRole("button", { name: TRY })[0];
const regionsUp = http.get(url("/api/v2/regions"), () => HttpResponse.json({ regions: [] }));
const asGuest = http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: guest }));
const field = (n = 0) => screen.getAllByLabelText("Website address")[n];
const signedOut = [
  http.get(url("/api/v2/auth/me"), () => apiError(401, "UNAUTHENTICATED")),
  http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
];

describe("landing", () => {
  it("landing renders without the API", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ["setTimeout", "clearTimeout"] });
    const never = () => new Promise<never>(() => {});
    server.use(http.get(url("/api/v2/regions"), never), http.get(url("/api/v2/auth/me"), never));
    renderApp("/");

    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: TRY })).toHaveLength(2);
    expect(tryButton()).toBeEnabled();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    for (const b of screen.getAllByRole("button", { name: TRY })) expect(b).toBeDisabled();
    for (const b of screen.getAllByRole("button", { name: DEMO })) expect(b).toBeDisabled();
  });

  it("landing shows the notice on a 5xx", async () => {
    server.use(http.get(url("/api/v2/regions"), () => apiError(502, "BAD_GATEWAY")), ...signedOut);
    renderApp("/");
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(tryButton()).toBeDisabled();
  });

  it("the demo action reuses an existing session", async () => {
    const guestCalls = vi.fn();
    server.use(
      regionsUp,
      asGuest,
      http.post(url("/api/v2/auth/guest"), () => {
        guestCalls();
        return HttpResponse.json({ user: guest }, { status: 201 });
      }),
    );
    const { router } = renderApp("/");
    await userEvent.click(screen.getAllByRole("button", { name: DEMO })[0]);
    // The guest dashboard with the break-it demo (D66).
    await waitFor(() => expect(router.state.location.pathname).toBe("/app"));
    expect(guestCalls).not.toHaveBeenCalled();
  });

  it("the demo action creates a guest", async () => {
    let created = false;
    const guestCalls = vi.fn();
    server.use(
      regionsUp,
      http.get(url("/api/v2/auth/me"), () =>
        created ? HttpResponse.json({ user: guest }) : apiError(401, "UNAUTHENTICATED"),
      ),
      http.post(url("/api/v2/auth/refresh"), () => apiError(401, "TOKEN_INVALID")),
      http.post(url("/api/v2/auth/guest"), () => {
        guestCalls();
        created = true;
        return HttpResponse.json({ user: guest }, { status: 201 });
      }),
    );
    const { router } = renderApp("/");
    await waitFor(() => expect(screen.getAllByRole("link", { name: "Sign in" })[0]).toBeInTheDocument());
    await userEvent.click(screen.getAllByRole("button", { name: DEMO })[1]);
    await waitFor(() => expect(router.state.location.pathname).toBe("/app"));
    expect(guestCalls).toHaveBeenCalledTimes(1);
  });

  it("members, who have no demo, are not offered it", async () => {
    server.use(regionsUp, http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })));
    renderApp("/");
    await screen.findAllByRole("link", { name: "Dashboard" });
    expect(screen.queryByRole("button", { name: DEMO })).not.toBeInTheDocument();
  });

  it("has its own title", () => {
    server.use(regionsUp, ...signedOut);
    renderApp("/");
    expect(document.title).toBe("Uptime monitoring from three cities | Keepalive");
  });
});

describe("landing: check from 3 cities", () => {
  /** A signed-out visitor; `answer` is what POST /monitors says. */
  function stub(answer: () => Response | Promise<Response>) {
    const calls = { guests: 0, bodies: [] as unknown[] };
    server.use(
      regionsUp,
      ...signedOut,
      http.post(url("/api/v2/auth/guest"), () => {
        calls.guests++;
        return HttpResponse.json({ user: guest }, { status: 201 });
      }),
      http.post(url("/api/v2/monitors"), async ({ request }) => {
        calls.bodies.push(await request.json());
        return answer();
      }),
      http.get(url(`/api/v2/monitors/${MID}`), () => HttpResponse.json({ monitor: detail() })),
      http.get(url(`/api/v2/monitors/${MID}/checks`), () => HttpResponse.json({ checks: [] })),
      http.get(url(`/api/v2/monitors/${MID}/rounds`), () => HttpResponse.json({ rounds: [] })),
      http.get(url(`/api/v2/monitors/${MID}/policies`), () => HttpResponse.json({ policies: [] })),
    );
    return calls;
  }
  const created = () => HttpResponse.json({ monitor: detail({ state: null, latest: [] }) }, { status: 201 });

  it("creates the monitor in one step and opens it", async () => {
    const calls = stub(async () => {
      await delay(50);
      return created();
    });
    const { router } = renderApp("/");
    await userEvent.type(field(1), "https://Shop.example.com/health");
    await userEvent.click(screen.getAllByRole("button", { name: TRY })[1]);
    expect(await screen.findByRole("button", { name: "Checking from 3 cities" })).toBeDisabled();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`));
    // Everything else takes the API's defaults.
    expect(calls.bodies).toEqual([{ type: "HTTP", name: "shop.example.com", target: "https://Shop.example.com/health" }]);
    expect(calls.guests).toBe(1);
  });

  it("adds https:// to an address without a scheme, and Enter submits", async () => {
    const calls = stub(created);
    const { router } = renderApp("/");
    await userEvent.type(field(), "  shop.example.com{Enter}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/app/monitors/${MID}`));
    expect(calls.bodies).toEqual([{ type: "HTTP", name: "shop.example.com", target: "https://shop.example.com" }]);
  });

  it("an empty field says what to type and takes the focus", async () => {
    const calls = stub(created);
    const { router } = renderApp("/");
    await userEvent.click(tryButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Type the address of your site, for example shop.example.com.");
    expect(field()).toHaveFocus();
    expect(field()).toBeInvalid();
    expect(field()).toHaveAccessibleDescription(/Type the address/);
    expect(router.state.location.pathname).toBe("/");
    expect(calls).toEqual({ guests: 0, bodies: [] });

    await userEvent.type(field(), "s");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each(["my shop", "shop", "ada@example.com", "ftp://shop.example.com", "https://"])(
    "catches %s before calling the API",
    async (typed) => {
      const calls = stub(created);
      renderApp("/");
      await userEvent.type(field(), typed);
      await userEvent.click(tryButton());
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(field()).toHaveFocus();
      expect(calls).toEqual({ guests: 0, bodies: [] });
    },
  );

  it.each([
    ["an unsafe address", 400, "UNSAFE_TARGET", "The target's host could not be resolved", undefined, "The target's host could not be resolved"],
    ["the limit", 409, "LIMIT_REACHED", "An account can have at most 3 monitors", undefined, "An account can have at most 3 monitors"],
    ["validation details", 400, "VALIDATION_FAILED", "The request is invalid", [{ path: ["target"], message: "Monitor URL is invalid" }], "Monitor URL is invalid"],
    ["a server fault", 500, "INTERNAL", "Something went wrong", undefined, "The check could not be started. Try again in a moment."],
  ])("shows a refusal under the field: %s", async (_name, status, code, message, details, shown) => {
    stub(() => apiError(status, code, message, details));
    const { router } = renderApp("/");
    await userEvent.type(field(1), "shop.example.com");
    await userEvent.click(screen.getAllByRole("button", { name: TRY })[1]);
    expect(await screen.findByRole("alert")).toHaveTextContent(shown);
    expect(field(1)).toHaveAccessibleDescription(shown);
    expect(field(0)).not.toBeInvalid();
    expect(field(1)).toHaveValue("shop.example.com");
    expect(router.state.location.pathname).toBe("/");
    expect(screen.getAllByRole("button", { name: TRY })[1]).toBeEnabled();
  });
});
