import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { api, API_URL, ApiError, refreshSession } from "../../src/api/client";
import { apiError, server, url } from "../server";

const caught = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a rejection"); }, (e: unknown) => e as ApiError);

describe("api", () => {
  it("api sends cookies and JSON", async () => {
    server.use(http.post(url("/api/v2/monitors"), async ({ request }) => HttpResponse.json({ got: await request.json() }, { status: 201 })));
    const spy = vi.spyOn(globalThis, "fetch");
    const out = await api<{ got: unknown }>("/api/v2/monitors", { method: "POST", json: { name: "a" } });
    expect(out).toEqual({ got: { name: "a" } });
    expect(spy).toHaveBeenCalledTimes(1);
    const [input, init] = spy.mock.calls[0]!;
    expect(input).toBe(API_URL + "/api/v2/monitors");
    expect(init?.credentials).toBe("include");
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
    expect(init?.body).toBe(JSON.stringify({ name: "a" }));
  });

  it("returns undefined on 204", async () => {
    server.use(http.delete(url("/api/v2/monitors/m1"), () => new HttpResponse(null, { status: 204 })));
    await expect(api("/api/v2/monitors/m1", { method: "DELETE" })).resolves.toBeUndefined();
  });

  it("api maps the error body to ApiError", async () => {
    const details = [{ path: ["name"], message: "Too long" }];
    server.use(http.post(url("/api/v2/monitors"), () => apiError(409, "LIMIT_REACHED", "You have 3 monitors", details)));
    const e = await caught(api("/api/v2/monitors", { method: "POST", json: {} }));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(409);
    expect(e.code).toBe("LIMIT_REACHED");
    expect(e.message).toBe("You have 3 monitors");
    expect(e.details).toEqual(details);

    server.use(http.get(url("/api/v2/regions"), () => HttpResponse.error()));
    const net = await caught(api("/api/v2/regions"));
    expect(net.status).toBe(0);
    expect(net.code).toBe("NETWORK");

    server.use(http.get(url("/api/v2/regions"), () => new Promise<never>(() => {})));
    const slow = await caught(api("/api/v2/regions", { timeoutMs: 20 }));
    expect(slow.status).toBe(0);
    expect(slow.code).toBe("TIMEOUT");
  });

  it("api refreshes once on 401 and retries", async () => {
    let calls = 0;
    let refreshes = 0;
    server.use(
      http.get(url("/api/v2/monitors"), () => (++calls === 1 ? apiError(401, "UNAUTHENTICATED") : HttpResponse.json({ monitors: [] }))),
      http.post(url("/api/v2/auth/refresh"), () => {
        refreshes++;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await expect(api("/api/v2/monitors")).resolves.toEqual({ monitors: [] });
    expect(calls).toBe(2);
    expect(refreshes).toBe(1);
  });

  it("concurrent 401s share one refresh", async () => {
    let refreshed = false;
    let refreshes = 0;
    server.use(
      http.get(url("/api/v2/monitors/:id"), ({ params }) =>
        refreshed ? HttpResponse.json({ id: params.id }) : apiError(401, "UNAUTHENTICATED"),
      ),
      http.post(url("/api/v2/auth/refresh"), async () => {
        refreshes++;
        await new Promise((r) => setTimeout(r, 20));
        refreshed = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const out = await Promise.all(["a", "b", "c"].map((id) => api<{ id: string }>(`/api/v2/monitors/${id}`)));
    expect(out.map((o) => o.id)).toEqual(["a", "b", "c"]);
    expect(refreshes).toBe(1);
  });

  it("refresh outcomes", async () => {
    server.use(http.post(url("/api/v2/auth/refresh"), () => apiError(401, "REFRESH_RACE")));
    await expect(refreshSession()).resolves.toBe("ok");

    for (const respond of [
      () => apiError(401, "TOKEN_REUSED"),
      () => apiError(401, "TOKEN_INVALID"),
      () => new HttpResponse(null, { status: 401 }),
    ]) {
      server.use(
        http.post(url("/api/v2/auth/refresh"), respond),
        http.get(url("/api/v2/monitors"), () => apiError(401, "UNAUTHENTICATED")),
      );
      await expect(refreshSession()).resolves.toBe("signed-out");
      const e = await caught(api("/api/v2/monitors"));
      expect(e.status).toBe(401);
      expect(e.code).toBe("UNAUTHENTICATED");
    }

    server.use(http.post(url("/api/v2/auth/refresh"), () => HttpResponse.error()));
    await expect(refreshSession()).rejects.toMatchObject({ code: "NETWORK" });
  });

  it("does not refresh for auth routes", async () => {
    server.use(http.post(url("/api/v2/auth/login"), () => apiError(401, "INVALID_CREDENTIALS")));
    await expect(api("/api/v2/auth/login", { method: "POST", json: {} })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
  });
});
