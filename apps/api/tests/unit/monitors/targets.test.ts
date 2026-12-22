// The target rules of create and update, with a fake database and Redis. The real ones: integration/monitors.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Deps } from "../../../src/app.js";
import { parseCreateMonitor, updateMonitorSchema, updateTcpSchema, updateTlsSchema } from "../../../src/monitors/schemas.js";
import { createMonitor, NEW_TARGETS_PER_DAY, updateMonitor } from "../../../src/monitors/service.js";

const looked: string[] = [];
vi.mock("node:dns/promises", async (orig) => {
  const real = await orig<typeof import("node:dns/promises")>();
  const lookup = async (host: string) => {
    looked.push(host);
    const all = [{ address: "93.184.215.14", family: 4 }];
    return host === "evil.test" ? [...all, { address: "::1", family: 6 }] : all;
  };
  return { ...real, default: { ...real, lookup }, lookup };
});
beforeEach(() => void looked.splice(0));

type Row = Record<string, unknown> & { id: string; type: string; target: string };

function setup(o: { portChecks?: boolean; guest?: boolean; redis?: "down"; monitors?: { type: string; target: string }[]; full?: boolean } = {}) {
  const rows: Row[] = (o.monitors ?? []).map((m, i) => ({
    id: `m${i}`, method: "GET", body: null, keyword: null, keyword_mode: null, interval_s: 60, regions: ["fra"], quorum: null, tags: [],
    updated_at: new Date(), ...m,
  }));
  const day = new Set<string>();
  const prisma = {
    $queryRaw: async (sql: TemplateStringsArray) => {
      const q = sql.join("?");
      if (q.includes("FROM users")) return [{ is_guest: o.guest ?? false }];
      if (q.includes("AS mine")) return [{ mine: o.full ? 20 : 0, heartbeats: 0, total: 0 }];
      if (q.includes("target FROM monitors")) return rows;
      return [];
    },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
    regions: { findMany: async () => [{ code: "fra" }] },
    monitor_state: { findUnique: async () => null },
    monitor_deploy_links: { findMany: async () => [], createMany: async () => ({ count: 0 }) },
    monitors: {
      create: async ({ data }: { data: Row }) => {
        const row = { ...data, id: `m${rows.length}` };
        rows.push(row);
        return row;
      },
      findFirst: async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null,
      updateMany: async ({ where, data }: { where: { id: string }; data: object }) => {
        Object.assign(rows.find((r) => r.id === where.id)!, data);
        return { count: 1 };
      },
    },
  };
  const redis = {
    publish: async () => 0,
    eval: async (_script: string, _keys: number, key: string, pair: string, limit: number) => {
      if (o.redis === "down") throw new Error("Connection is closed.");
      expect(key).toMatch(/^ka:rl:target:u1:\d{8}$/);
      if (!day.has(pair) && day.size >= limit) return 0;
      day.add(pair);
      return 1;
    },
  };
  const deps = {
    config: { portChecks: o.portChecks ?? true, targetDenylist: ["denied.test", "9.9.9.9"], ssrfAllow: undefined },
    prisma, redis, log: { info() {}, warn() {}, error() {} },
  } as unknown as Deps;
  // The token says member; the row decides.
  const user = { id: "u1", isGuest: false };
  const create = (type: string, target: string) => {
    const input = parseCreateMonitor({ type, name: "x", target });
    if (input.type === "HEARTBEAT") throw new Error("not a target");
    return createMonitor(deps, user, input);
  };
  const edit = (id: string, patch: { name?: string; target?: string }) => {
    const type = rows.find((r) => r.id === id)!.type;
    const schema = type === "TCP" ? updateTcpSchema : type === "TLS" ? updateTlsSchema : updateMonitorSchema;
    return updateMonitor(deps, user, id, schema.parse(patch));
  };
  return { create, edit, rows, day };
}

const refused = (status: number, code: string) => expect.objectContaining({ status, code });
const urlOf = (type: string, host: string, port: number) => (type === "HTTP" ? `http://${host}:${port}/x` : `${host}:${port}`);

describe("the target of a monitor", () => {
  it("is stored as it was checked", async () => {
    const t = setup();
    await t.create("TLS", "Mail.Example.COM.");
    expect(t.rows[0]).toMatchObject({ type: "TLS", target: "mail.example.com:443", tls_warn_days: 14 });
    expect(looked).toEqual(["mail.example.com"]);
    await t.create("TCP", "db.example.com:5432");
    for (const k of ["method", "body", "expect_status", "keyword", "headers_enc", "max_latency_ms", "tls_warn_days"]) {
      expect(t.rows[1], k).not.toHaveProperty(k);
    }
  });

  it.each(["HTTP", "TCP", "TLS"])("%s: a denied host, port 25 and private hosts are refused on create and update", async (type) => {
    const other = type === "HTTP" ? "https://example.org/" : "example.org:443";
    const t = setup({ monitors: [{ type, target: other }] });
    for (const [host, port, code] of [
      ["denied.test", 443, "TARGET_DENIED"], ["DENIED.test.", 443, "TARGET_DENIED"], ["x.Denied.Test", 8080, "TARGET_DENIED"],
      ["9.9.9.9", 443, "TARGET_DENIED"], ["[::ffff:9.9.9.9]", 443, "TARGET_DENIED"],
      ["example.com", 25, "PORT_NOT_ALLOWED"], ["8.8.8.8", 25, "PORT_NOT_ALLOWED"],
      ["10.0.0.1", 443, "UNSAFE_TARGET"], ["[::1]", 443, "UNSAFE_TARGET"], ["[::ffff:169.254.169.254]", 443, "UNSAFE_TARGET"],
      ["evil.test", 443, "UNSAFE_TARGET"],
    ] as const) {
      const target = urlOf(type, host, port);
      await expect(t.create(type, target), target).rejects.toEqual(refused(400, code));
      await expect(t.edit("m0", { target }), target).rejects.toEqual(refused(400, code));
    }
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0]!.target).toBe(other);
    expect(t.day.size).toBe(0);
    expect(looked.filter((h) => h !== "evil.test")).toEqual([]); // the rest is refused before DNS
  });

  it("guests and the switch: refused before the DNS lookup, for new targets only", async () => {
    for (const [o, code] of [[{ guest: true }, "GUEST_NOT_ALLOWED"], [{ portChecks: false }, "TYPE_NOT_AVAILABLE"]] as const) {
      looked.splice(0);
      const t = setup({ ...o, monitors: [{ type: "TCP", target: "a.example.com:1" }] });
      await expect(t.create("TCP", "example.com:5432")).rejects.toEqual(refused(403, code));
      await expect(t.create("TLS", "example.com:443")).rejects.toEqual(refused(403, code));
      await expect(t.edit("m0", { target: "a.example.com:2" })).rejects.toEqual(refused(403, code));
      expect(looked).toEqual([]);
      await expect(t.edit("m0", { name: "new", target: "A.example.com:1" })).resolves.toMatchObject({ name: "new" });
      await expect(t.create("HTTP", "https://example.com/")).resolves.toMatchObject({ type: "HTTP" });
    }
  });
});

describe("the daily limit of new targets", () => {
  it("counts a pair once, whatever the type or spelling, and not when a monitor uses it", async () => {
    const t = setup({ monitors: [{ type: "HTTP", target: "https://Used.example.com/a" }] });
    await t.create("TLS", "used.example.com");
    await t.create("HTTP", "https://used.example.com./b");
    expect(t.day.size).toBe(0);
    await t.create("HTTP", "https://example.com/a");
    await t.create("TCP", "EXAMPLE.com.:443");
    expect([...t.day]).toEqual(["example.com:443"]);
    await t.edit("m0", { target: "https://used.example.com/other" });
    await t.edit("m0", { name: "renamed" });
    expect(t.day.size).toBe(1);
    await t.edit("m0", { target: "https://used.example.com:8443/" });
    expect(t.day.size).toBe(2);
  });

  it("the next new pair is refused for every type and isn't kept", async () => {
    const t = setup({ monitors: [{ type: "TCP", target: "a.example.com:1" }] });
    for (let i = 0; i < NEW_TARGETS_PER_DAY; i++) t.day.add(`example.com:${1000 + i}`);
    for (const [type, target] of [["TCP", "example.com:1"], ["TLS", "example.com:2"], ["HTTP", "http://example.com:3/"]] as const) {
      await expect(t.create(type, target)).rejects.toEqual(refused(429, "TARGET_DAILY_LIMIT"));
    }
    await expect(t.edit("m0", { target: "example.com:4" })).rejects.toEqual(refused(429, "TARGET_DAILY_LIMIT"));
    expect(t.day.size).toBe(NEW_TARGETS_PER_DAY);
    await expect(t.create("TCP", "example.com:1000")).resolves.toBeDefined();
  });

  it("a create that stops at the monitor limit isn't counted", async () => {
    const t = setup({ full: true });
    await expect(t.create("TCP", "example.com:5432")).rejects.toEqual(refused(409, "LIMIT_REACHED"));
    expect(t.day.size).toBe(0);
  });

  it("without Redis a TCP or TLS target is refused, an HTTP one isn't", async () => {
    const t = setup({ redis: "down", monitors: [{ type: "TCP", target: "a.example.com:1" }] });
    await expect(t.create("TCP", "example.com:5432")).rejects.toEqual(refused(503, "TRY_LATER"));
    await expect(t.create("TLS", "example.com")).rejects.toEqual(refused(503, "TRY_LATER"));
    await expect(t.edit("m0", { target: "a.example.com:2" })).rejects.toEqual(refused(503, "TRY_LATER"));
    await expect(t.edit("m0", { name: "still works" })).resolves.toMatchObject({ target: "a.example.com:1" });
    await expect(t.create("HTTP", "https://example.com/")).resolves.toBeDefined();
  });
});
