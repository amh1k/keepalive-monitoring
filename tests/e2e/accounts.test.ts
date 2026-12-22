// Email confirmation and a guest's monitors moving into an account, end to end on the local stack
// (npm run dev:stack): the confirmation mail goes API -> outbox -> notifier -> Resend (the hooksink).
import { afterAll, describe, expect, it } from "vitest";
import { confirmationToken, resetRateLimits, Session, sink, waitFor } from "./hooks.js";
import { closeDb, deleteUser, query } from "./stack.js";

const PASSWORD = "e2e-password-123";
const users: string[] = [];
const email = (tag: string) => `e2e-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

/** The token of the reset mail sent to `address`, as Resend (the hooksink) received it. */
const resetToken = (address: string) =>
  waitFor(`the reset mail to ${address}`, 30_000, async () => {
    for (const r of await sink.requests("/resend/emails")) {
      const b = JSON.parse(r.body) as { to?: string[]; text?: string };
      const m = b.to?.includes(address) ? /reset-password\/([A-Za-z0-9_.-]+)/.exec(b.text ?? "") : null;
      if (m) return m[1];
    }
    return undefined;
  }, 500);

describe.sequential("accounts", () => {
  afterAll(async () => {
    for (const id of users) await deleteUser(id).catch(() => undefined);
    await closeDb();
  });

  it("a guest saves its monitors with a password: still a guest until the mailed link is clicked", async () => {
    await resetRateLimits();
    const g = await Session.guest();
    users.push(g.userId);
    await g.json("/api/v2/monitors", { method: "POST", json: { type: "HTTP", name: "Saved", target: "http://target/", intervalS: 60 } });
    const address = email("save");
    const up = await g.json("/api/v2/auth/upgrade", { method: "POST", json: { email: address, password: PASSWORD } });
    expect(up.user).toMatchObject({ isGuest: true, pendingEmail: address });
    const early = await new Session().call("/api/v2/auth/login", { method: "POST", json: { email: address, password: PASSWORD } });
    expect(early.status).toBe(403);

    const { user } = await g.json("/api/v2/auth/confirm-email", { method: "POST", json: { token: await confirmationToken(address) } });
    expect(user).toMatchObject({ id: g.userId, isGuest: false, email: address, emailConfirmed: true });
    const { monitors } = await g.json("/api/v2/monitors");
    expect(monitors.map((m: { name: string }) => m.name)).toContain("Saved");
  });

  it("a guest signing into an existing account brings its monitors", async () => {
    const m = await Session.member();
    users.push(m.userId);
    const address = (await query("SELECT email FROM users WHERE id = $1", [m.userId])).rows[0].email;
    const g = await Session.guest();
    await g.json("/api/v2/monitors", { method: "POST", json: { type: "HTTP", name: "Carried", target: "http://target/", intervalS: 60 } });
    const { user } = await g.json("/api/v2/auth/login", { method: "POST", json: { email: address, password: PASSWORD } });
    expect(user).toMatchObject({ id: m.userId, pendingMerge: null });
    const { monitors } = await g.json("/api/v2/monitors");
    expect(monitors.map((x: { name: string }) => x.name)).toContain("Carried");
    expect((await query("SELECT 1 FROM users WHERE id = $1", [g.userId])).rows).toHaveLength(0);
  });

  it("reset by email", async () => {
    await resetRateLimits();
    const m = await Session.member();
    users.push(m.userId);
    const address = (await query("SELECT email FROM users WHERE id = $1", [m.userId])).rows[0].email;
    const post = (path: string, json: unknown) => new Session().call(path, { method: "POST", json });

    const asked = await post("/api/v2/auth/forgot-password", { email: address });
    expect(asked.status).toBe(202);
    const token = await resetToken(address);

    const next = "e2e-new-password-456";
    expect((await post("/api/v2/auth/reset-password", { token, password: next })).status).toBe(204);
    expect((await m.call("/api/v2/auth/me")).status).toBe(401);
    expect((await m.call("/api/v2/auth/refresh", { method: "POST" })).status).toBe(401);
    expect((await post("/api/v2/auth/login", { email: address, password: PASSWORD })).status).toBe(401);
    expect((await post("/api/v2/auth/login", { email: address, password: next })).status).toBe(200);

    const again = await post("/api/v2/auth/reset-password", { token, password: "e2e-third-password-789" });
    expect(again.status).toBe(400);
    expect((await again.json()).error.code).toBe("LINK_INVALID");
  });
});
