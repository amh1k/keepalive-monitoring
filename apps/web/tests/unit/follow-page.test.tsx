import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoundDetail } from "../../src/api/types";
import { features } from "../../src/features";
import { SAMPLE } from "../../src/follow/sample";
import { FakeEventSource } from "../fakeEventSource";
import { cronDetail, detail, MID } from "../fixtures";
import { renderApp } from "../render";
import { apiError, member, server, url } from "../server";

const AT = SAMPLE.round.scheduledAt;
const steps = () => within(screen.getByRole("group", { name: "Steps" }));
const current = () => steps().getAllByRole("button").find((b) => b.getAttribute("aria-current") === "step")!.textContent;
const player = () => screen.findByTestId("follow");

describe("How a check works", () => {
  // The page must work while the API is down.
  beforeEach(() => server.use(http.all(url("/*"), () => HttpResponse.error())));

  it("shows the recorded round without the API, and opens the step in the address", async () => {
    renderApp("/how-a-check-works?step=tls&city=sin");
    await player();
    expect(current()).toBe("6TLS");
    expect(screen.getByText("A real round, recorded in production")).toBeVisible();
  });

  it("moves with the keys and says the new step", async () => {
    renderApp("/how-a-check-works");
    const el = await player();
    fireEvent.keyDown(el, { key: "ArrowRight" });
    expect(current()).toBe("2Batch");
    expect(within(el).getByRole("status", { name: "" })).toHaveTextContent(/^Step 2 of 12, Batch\./);
    fireEvent.keyDown(el, { key: "End" });
    expect(current()).toBe("12Alert");
    fireEvent.keyDown(el, { key: "ArrowRight" });
    expect(current()).toBe("12Alert");
    fireEvent.keyDown(el, { key: "Home" });
    expect(current()).toBe("1Due");
    fireEvent.keyDown(el, { key: " " });
    expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();
    fireEvent.keyDown(el, { key: " " });
    expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
  });

  it("leaves a slider in a drawing its keys, and keeps the focus when a step changes", async () => {
    const user = userEvent.setup();
    renderApp("/how-a-check-works?step=dns");
    const el = await player();
    await user.click(screen.getByRole("button", { name: "Answer stored" }));
    const inner = within(screen.getByRole("group", { name: "Look inside: DNS" })).getByRole("slider");
    inner.focus();
    fireEvent.keyDown(inner, { key: "ArrowRight" });
    fireEvent.keyDown(inner, { key: " " });
    expect(current()).toBe("4DNS");
    expect(screen.getByRole("button", { name: "Play" })).toBeVisible();

    screen.getByRole("button", { name: "The bytes" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(current()).toBe("5TCP");
    expect(el).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard("{ArrowRight}");
    expect(current()).toBe("6TLS");

    const next = screen.getByRole("button", { name: "Next step" });
    next.focus();
    await user.keyboard("{End}{Enter}");
    expect(current()).toBe("12Alert");
    expect(next).toHaveFocus();
  });

  it("starts again from an address that a link changed", async () => {
    const user = userEvent.setup();
    renderApp("/how-a-check-works?step=tcp&break=closed-port&in=sin&city=sin");
    await player();
    expect(screen.getByRole("group", { name: "Worked example" })).toBeVisible();
    await user.click(screen.getAllByRole("link", { name: "How it works" })[0]!);
    await waitFor(() => expect(current()).toBe("1Due"));
    expect(screen.queryByRole("group", { name: "Worked example" })).toBeNull();
  });

  it("labels a broken round as an example, and leads back to the real one", async () => {
    const user = userEvent.setup();
    renderApp("/how-a-check-works?step=tcp");
    await player();
    await user.click(screen.getByRole("button", { name: "Closed port" }));
    const band = screen.getByRole("group", { name: "Worked example" });
    expect(band).toHaveTextContent("Nothing real was broken.");
    expect(screen.queryByText("A real round, recorded in production")).toBeNull();
    expect(screen.getByText("TCP_REFUSED")).toBeVisible();
    await user.click(within(band).getByRole("button", { name: "Second in a row" }));
    await user.click(screen.getByRole("button", { name: "See how the cities vote" }));
    expect(current()).toBe("10Vote");
    await user.click(within(band).getByRole("button", { name: "Back to the real round" }));
    expect(screen.queryByRole("group", { name: "Worked example" })).toBeNull();
  });

  it("isn't there while it is off", async () => {
    vi.spyOn(features, "followRound", "get").mockReturnValue(false);
    renderApp("/");
    await screen.findAllByRole("link", { name: "How it works" });
    for (const a of screen.getAllByRole("link", { name: "How it works" })) expect(a).not.toHaveAttribute("href", "/how-a-check-works");
    expect(screen.queryByText(/Follow one real check/)).toBeNull();
  });
});

describe("a round of the user's own monitor", () => {
  const answer = (over: Partial<RoundDetail["round"]> = {}): RoundDetail => ({ round: { ...SAMPLE.round, ...over }, previousAt: "2026-12-25T15:14:49.283Z", nextAt: null });
  const serve = (res: () => Response, m = detail()) =>
    server.use(
      http.get(url("/api/v2/auth/me"), () => HttpResponse.json({ user: member })),
      http.get(url("/api/v2/monitors/:id"), () => HttpResponse.json({ monitor: m })),
      http.get(url("/api/v2/monitors/:id/rounds/:at"), res),
    );
  const path = `/app/monitors/${MID}/rounds/${encodeURIComponent(AT)}`;
  beforeEach(() => vi.stubGlobal("EventSource", FakeEventSource));

  it("plays the stored round and links to the one before", async () => {
    serve(() => HttpResponse.json(answer()));
    renderApp(`${path}?step=vote`);
    await player();
    expect(current()).toBe("10Vote");
    expect(screen.getByRole("link", { name: "Earlier round" })).toHaveAttribute("href", `/app/monitors/${MID}/rounds/${encodeURIComponent("2026-12-25T15:14:49.283Z")}?step=vote`);
    expect(screen.getByText("No later round")).toBeVisible();
    expect(screen.queryByText("Break it")).toBeNull();
  });

  it("explains a round that is gone, one that is open, and a cron job", async () => {
    serve(() => apiError(404, "NOT_FOUND"));
    const gone = renderApp(path);
    expect(await screen.findByRole("alert")).toHaveTextContent("Rounds are kept for 30 days.");
    gone.unmount();
    serve(() => HttpResponse.json(answer({ closedAt: null, verdict: null })));
    const open = renderApp(path);
    await waitFor(() => expect(screen.getByText(/This round is not finished yet/)).toBeVisible());
    open.unmount();
    serve(() => HttpResponse.json(answer()), cronDetail());
    renderApp(path);
    expect(await screen.findByText(/there is no request to follow/)).toBeVisible();
  });
});
