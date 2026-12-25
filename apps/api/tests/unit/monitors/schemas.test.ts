import { describe, expect, it } from "vitest";
import {
  checksQuery, createMonitorSchema, latencyQuery, parseCreateMonitor, roundsQuery, updateHeartbeatSchema, updateMonitorSchema,
  updateTcpSchema, updateTlsSchema,
} from "../../../src/monitors/schemas.js";

const base = { type: "HTTP", name: "Site", target: "https://example.com/health" };
const ok = (extra: object) => createMonitorSchema.safeParse({ ...base, ...extra }).success;

describe("createMonitorSchema", () => {
  it("applies defaults", () => {
    const m = createMonitorSchema.parse(base);
    expect(m).toMatchObject({
      method: "GET", body: null, headers: {}, expectStatus: [[200, 399]], keyword: null, keywordMode: null,
      timeoutMs: 10000, intervalS: 60, quorum: null, failureThreshold: 2, recoveryThreshold: 2,
      followRedirects: false, maxLatencyMs: null, tlsWarnDays: 14, tags: [],
    });
    expect(m).not.toHaveProperty("regions");
  });

  it("tlsWarnDays is 1 to 90 whole days", () => {
    for (const [n, want] of [[1, true], [90, true], [0, false], [91, false], [1.5, false], ["14", false], [null, false]] as const) {
      expect(ok({ tlsWarnDays: n }), String(n)).toBe(want);
      expect(updateMonitorSchema.safeParse({ tlsWarnDays: n }).success, String(n)).toBe(want);
    }
    expect(updateMonitorSchema.parse({ name: "x" })).toEqual({ name: "x" }); // no default on update
  });

  it("type", () => {
    expect(ok({ type: "KEYWORD", keyword: "x", keywordMode: "CONTAINS" })).toBe(true);
    expect(ok({ type: "HEARTBEAT" })).toBe(false);
    expect(ok({ type: "TCP" })).toBe(false);
  });

  it("name is 1-100 characters", () => {
    expect(ok({ name: "a".repeat(100) })).toBe(true);
    expect(ok({ name: "" })).toBe(false);
    expect(ok({ name: "a".repeat(101) })).toBe(false);
  });

  it("target", () => {
    expect(ok({ target: `https://example.com/${"a".repeat(2000)}` })).toBe(true);
    expect(ok({ target: `https://example.com/${"a".repeat(2048)}` })).toBe(false);
    for (const t of ["file:///etc/passwd", "https://u:p@example.com", "http://localhost", "not a url"]) {
      expect(ok({ target: t }), t).toBe(false);
    }
  });

  it("method and body", () => {
    expect(ok({ method: "HEAD" })).toBe(true);
    expect(ok({ method: "PUT" })).toBe(false);
    expect(ok({ method: "POST", body: "x".repeat(16384) })).toBe(true);
    expect(ok({ method: "POST", body: "x".repeat(16385) })).toBe(false);
    expect(ok({ method: "GET", body: "x" })).toBe(false);
    expect(ok({ body: "x" })).toBe(false); // method defaults to GET
  });

  it("headers", () => {
    expect(ok({ headers: { Authorization: "Bearer x", "X-Api_Key.1": "v" } })).toBe(true);
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`h${i}`, "v"]));
    expect(ok({ headers: many })).toBe(false);
    expect(ok({ headers: { "bad name": "v" } })).toBe(false);
    expect(ok({ headers: { ["a".repeat(65)]: "v" } })).toBe(false);
    for (const n of ["Host", "content-length", "Transfer-Encoding", "connection", "User-Agent", "X-Keepalive-Region"]) {
      expect(ok({ headers: { [n]: "v" } }), n).toBe(false);
    }
    expect(ok({ headers: { a: "x".repeat(1024) } })).toBe(true);
    expect(ok({ headers: { a: "x".repeat(1025) } })).toBe(false);
    expect(ok({ headers: { a: "x\r\ny: z" } })).toBe(false);
    expect(ok({ headers: { a: "x\n" } })).toBe(false);
    expect(ok({ headers: { a: "1", A: "2" } })).toBe(false);
  });

  it("expectStatus", () => {
    expect(ok({ expectStatus: [[200, 200], [301, 302]] })).toBe(true);
    expect(ok({ expectStatus: [] })).toBe(false);
    expect(ok({ expectStatus: Array(11).fill([200, 299]) })).toBe(false);
    expect(ok({ expectStatus: [[99, 200]] })).toBe(false);
    expect(ok({ expectStatus: [[200, 600]] })).toBe(false);
    expect(ok({ expectStatus: [[300, 200]] })).toBe(false);
  });

  it("keyword and keywordMode", () => {
    expect(ok({ type: "KEYWORD", keyword: "k".repeat(256), keywordMode: "NOT_CONTAINS" })).toBe(true);
    expect(ok({ type: "KEYWORD", keyword: "k".repeat(257), keywordMode: "CONTAINS" })).toBe(false);
    expect(ok({ type: "KEYWORD" })).toBe(false);
    expect(ok({ type: "KEYWORD", keyword: "x" })).toBe(false);
    expect(ok({ type: "KEYWORD", keyword: "x", keywordMode: "MAYBE" })).toBe(false);
    expect(ok({ keyword: "x", keywordMode: "CONTAINS" })).toBe(false);
  });

  it("timeoutMs, intervalS, thresholds", () => {
    expect(ok({ timeoutMs: 1000 }) && ok({ timeoutMs: 30000 })).toBe(true);
    expect(ok({ timeoutMs: 999 }) || ok({ timeoutMs: 30001 })).toBe(false);
    expect(ok({ intervalS: 30 }) && ok({ intervalS: 3600 })).toBe(true);
    expect(ok({ intervalS: 29 }) || ok({ intervalS: 3601 })).toBe(false);
    for (const k of ["failureThreshold", "recoveryThreshold"]) {
      expect(ok({ [k]: 1 }) && ok({ [k]: 10 })).toBe(true);
      expect(ok({ [k]: 0 }) || ok({ [k]: 11 })).toBe(false);
    }
  });

  it("regions and quorum", () => {
    expect(ok({ regions: ["fra", "iad"], quorum: 2 })).toBe(true);
    expect(ok({ regions: [] })).toBe(false);
    expect(ok({ regions: ["fra", "fra"] })).toBe(false);
    expect(ok({ regions: ["FRA"] })).toBe(false);
    expect(ok({ regions: ["fra"], quorum: 2 })).toBe(false);
    expect(ok({ quorum: 0 })).toBe(false);
    expect(ok({ quorum: null })).toBe(true);
  });

  it("followRedirects, maxLatencyMs, tags", () => {
    expect(ok({ followRedirects: true, maxLatencyMs: 1 })).toBe(true);
    expect(ok({ followRedirects: "yes" })).toBe(false);
    expect(ok({ maxLatencyMs: 0 })).toBe(false);
    expect(ok({ tags: Array(20).fill("t") })).toBe(true);
    expect(ok({ tags: Array(21).fill("t") })).toBe(false);
    expect(ok({ tags: [""] })).toBe(false);
    expect(ok({ tags: ["t".repeat(33)] })).toBe(false);
  });

  it("refuses unknown fields", () => {
    expect(ok({ isDemo: true })).toBe(false);
  });
});

describe("cron job monitors", () => {
  const cron = { type: "HEARTBEAT", name: "Nightly backup", periodS: 86400 };
  const good = (extra: object) => createMonitorSchema.safeParse({ ...cron, ...extra }).success;

  it("a name, a period and a grace, nothing else", () => {
    expect(createMonitorSchema.parse(cron)).toEqual({ ...cron, graceS: 300, services: [] });
    for (const [periodS, want] of [[60, true], [2_592_000, true], [59, false], [2_592_001, false], [90.5, false], ["60", false], [null, false]] as const) {
      expect(good({ periodS }), String(periodS)).toBe(want);
    }
    for (const [graceS, want] of [[0, true], [86400, true], [-1, false], [86401, false], [1.5, false]] as const) {
      expect(good({ graceS }), String(graceS)).toBe(want);
    }
    expect(good({ periodS: undefined })).toBe(false);
    expect(good({ name: "" })).toBe(false);
    for (const extra of [{ target: "https://example.com" }, { regions: ["fra"] }, { intervalS: 60 }, { failureThreshold: 2 }]) {
      expect(good(extra), JSON.stringify(extra)).toBe(false);
    }
  });

  it("an update changes only the name, tags and schedule", () => {
    expect(updateHeartbeatSchema.parse({})).toEqual({});
    const all = { name: "x", tags: ["a"], periodS: 60, graceS: 0 };
    expect(updateHeartbeatSchema.parse(all)).toEqual(all);
    for (const extra of [{ type: "HTTP" }, { type: "HEARTBEAT" }, { target: null }, { regions: [] }, { tlsWarnDays: 14 }]) {
      expect(updateHeartbeatSchema.safeParse(extra).success, JSON.stringify(extra)).toBe(false);
    }
    expect(updateMonitorSchema.safeParse({ periodS: 60 }).success).toBe(false);
  });

  const byCron = { type: "HEARTBEAT", name: "Nightly backup", cronExpr: "0 3 * * *", timezone: "Europe/Berlin" };
  /** The same schedule in a create and an update: both must agree. */
  const accepted = (schedule: object) => {
    const created = createMonitorSchema.safeParse({ type: "HEARTBEAT", name: "x", ...schedule }).success;
    expect(updateHeartbeatSchema.safeParse(schedule).success, JSON.stringify(schedule)).toBe(created);
    return created;
  };

  it("accepts five fields and a known zone", () => {
    expect(createMonitorSchema.parse(byCron)).toEqual({ ...byCron, graceS: 300, services: [] });
    for (const cronExpr of ["*/5 9-17 * * mon-fri", "0 0 1,15 JAN *", "0 3 * * 7", "0 0 L * *", `0 0 1 1 ${"0,".repeat(45)}0`]) {
      expect(accepted({ cronExpr, timezone: "UTC" }), cronExpr).toBe(true); // the scheduler judges the values
    }
    for (const timezone of ["UTC", "America/New_York", "America/Sao_Paulo", "Asia/Calcutta", "Asia/Kolkata", "America/Argentina/Buenos_Aires", "Europe/Kyiv"]) {
      expect(accepted({ cronExpr: "0 3 * * *", timezone }), timezone).toBe(true);
    }
    // Copied from a crontab.
    expect(createMonitorSchema.parse({ ...byCron, cronExpr: "  0\t3  * *   * " })).toMatchObject({ cronExpr: "0 3 * * *" });
    expect(updateHeartbeatSchema.parse({ cronExpr: " 0  3 * * * ", timezone: "UTC" })).toEqual({ cronExpr: "0 3 * * *", timezone: "UTC" });
  });

  it("refuses a zone prefix and descriptors", () => {
    for (const cronExpr of [
      "TZ=UTC 0 3 * * *", "TZ=UTC 3 * * *", "CRON_TZ=UTC 0 3 * *", "@daily", "@every 1h", "", "   ", "0 3 * *", "0 0 3 * * *", "0 3 ? * *", "0 3 * * 1#2",
      "0 3 * *\n*", "0 3 * * \u0661", `0 0 1 1 ${"0,".repeat(46)}0`, 5, null,
    ]) {
      expect(accepted({ cronExpr, timezone: "UTC" }), String(cronExpr)).toBe(false);
    }
    for (const timezone of ["", "Mars/Olympus", "Local", "utc", "+02:00", "europe/berlin", "Europe/berlin", "../UTC", " UTC", null]) {
      expect(accepted({ cronExpr: "0 3 * * *", timezone }), String(timezone)).toBe(false);
    }
  });

  it("period or expression, never both", () => {
    expect(good({ cronExpr: "0 3 * * *", timezone: "UTC" })).toBe(false);
    expect(createMonitorSchema.safeParse({ type: "HEARTBEAT", name: "x" }).success).toBe(false);
    for (const schedule of [
      { periodS: 60, cronExpr: "0 3 * * *", timezone: "UTC" }, { periodS: 60, timezone: "UTC" }, { cronExpr: "0 3 * * *" }, { timezone: "UTC" },
      { periodS: null, cronExpr: "0 3 * * *", timezone: "UTC" }, { periodS: 60, cronExpr: null },
    ]) {
      expect(accepted(schedule), JSON.stringify(schedule)).toBe(false);
    }
  });

  const issues = (body: unknown) => {
    try {
      parseCreateMonitor(body);
    } catch (e) {
      return (e as { issues: { code: string; path: PropertyKey[]; message: string }[] }).issues;
    }
    throw new Error("accepted");
  };

  it("a body without a known type still names every wrong field", () => {
    for (const body of [{}, { type: "FTP" }, { type: null, name: "" }]) {
      const got = issues(body);
      expect(got.map((i) => i.path.join("."))).toEqual(["type", "name", "target"]);
      expect(got[0]).toMatchObject({ code: "invalid_value", message: 'Invalid option: expected one of "HTTP"|"KEYWORD"' });
    }
    expect(issues([])).toMatchObject([{ code: "invalid_type", path: [], message: "Invalid input: expected object, received array" }]);
  });

  it("a wrong schedule is reported under its field", () => {
    const paths = (schedule: object) => issues({ type: "HEARTBEAT", name: "x", ...schedule }).map((i) => i.path.join("."));
    expect(paths({})).toEqual(["periodS"]);
    expect(paths({ cronExpr: "@daily", timezone: "UTC" })).toEqual(["cronExpr"]);
    expect(paths({ cronExpr: "0 3 * * *", timezone: "Mars/Olympus" })).toEqual(["timezone"]);
    expect(paths({ cronExpr: "0 3 * * *" })).toEqual(["timezone"]);
    expect(paths({ periodS: 60, timezone: "UTC" })).toEqual(["timezone"]);
    expect(paths({ periodS: 60, cronExpr: "0 3 * * *", timezone: "UTC" })).toEqual(["cronExpr"]);
    expect(issues({ type: "HEARTBEAT", name: "x", cronExpr: "TZ=UTC 0 3 * * *", timezone: "UTC" })).toHaveLength(1);
  });

  it("a known type names its own fields only", () => {
    expect(issues({ type: "HTTP", name: "", target: "ftp://x" }).map((i) => i.path.join("."))).toEqual(["name", "target"]);
    expect(issues({ type: "HEARTBEAT", name: "", periodS: 1 }).map((i) => i.path.join("."))).toEqual(["name", "periodS"]);
    expect(issues({ type: "KEYWORD", name: "x", target: "https://example.com" })).toMatchObject([{ code: "custom", path: ["keyword"] }]);
  });
});

describe("TCP and TLS monitors", () => {
  const tcp = { type: "TCP", name: "Database", target: "DB.example.com.:5432" };
  const tls = { type: "TLS", name: "Mail", target: "mail.example.com" };
  const HTTP_ONLY = {
    method: "GET", body: null, headers: {}, expectStatus: [[200, 399]], keyword: null, keywordMode: null,
    followRedirects: false, maxLatencyMs: null,
  };
  const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) => r.error?.issues.map((i) => i.message) ?? [];

  it("defaults, and the target as it will be stored", () => {
    const common = { timeoutMs: 10000, intervalS: 60, quorum: null, failureThreshold: 2, recoveryThreshold: 2, tags: [], services: [] };
    expect(createMonitorSchema.parse(tcp)).toEqual({ ...tcp, ...common, target: "db.example.com:5432" });
    expect(createMonitorSchema.parse(tls)).toEqual({ ...tls, ...common, target: "mail.example.com:443", tlsWarnDays: 14 });
    expect(createMonitorSchema.parse({ ...tls, target: "mail.example.com:993" })).toMatchObject({ target: "mail.example.com:993" });
  });

  it("only a TLS target may leave out the port", () => {
    expect(messages(createMonitorSchema.safeParse({ ...tcp, target: "db.example.com" }))).toEqual(["Add a port, such as example.com:5432"]);
    expect(messages(updateTcpSchema.safeParse({ target: "db.example.com" }))).toEqual(["Add a port, such as example.com:5432"]);
    expect(updateTlsSchema.parse({ target: "[2606:4700::1111]" })).toEqual({ target: "[2606:4700::1111]:443" });
  });

  it("a wrong target is reported under target", () => {
    for (const target of ["https://example.com", "example.com:0", "2001:db8::1:443", "", 5432, null, "a".repeat(3000)]) {
      for (const base of [tcp, tls]) {
        const r = createMonitorSchema.safeParse({ ...base, target });
        expect(r.error?.issues.map((i) => i.path), `${base.type} ${String(target).slice(0, 40)}`).toEqual([["target"]]);
      }
    }
  });

  it("refuses each HTTP field by name, on create and update", () => {
    for (const [field, value] of Object.entries(HTTP_ONLY)) {
      for (const [type, schema, body] of [
        ["TCP", createMonitorSchema, { ...tcp, [field]: value }], ["TLS", createMonitorSchema, { ...tls, [field]: value }],
        ["TCP", updateTcpSchema, { [field]: value }], ["TLS", updateTlsSchema, { [field]: value }],
      ] as const) {
        expect(messages(schema.safeParse(body)), `${type} ${field}`).toEqual([`Not available for ${type} monitors: ${field}`]);
      }
    }
    expect(messages(createMonitorSchema.safeParse({ ...tcp, tlsWarnDays: 14 }))).toEqual(["Not available for TCP monitors: tlsWarnDays"]);
    expect(messages(updateTcpSchema.safeParse({ tlsWarnDays: 14 }))).toEqual(["Not available for TCP monitors: tlsWarnDays"]);
    expect(createMonitorSchema.safeParse({ ...tcp, isDemo: true }).success).toBe(false);
  });

  it("the type can't change", () => {
    for (const schema of [updateTcpSchema, updateTlsSchema]) {
      for (const type of ["HTTP", "TCP", "TLS", "HEARTBEAT"]) {
        expect(messages(schema.safeParse({ type }))).toEqual(["A monitor's type can't be changed"]);
      }
    }
  });

  it("an update has no defaults and keeps the limits", () => {
    expect(updateTcpSchema.parse({})).toEqual({});
    expect(updateTlsSchema.parse({ tlsWarnDays: 30 })).toEqual({ tlsWarnDays: 30 });
    for (const bad of [{ intervalS: 10 }, { timeoutMs: 1 }, { regions: ["fra"], quorum: 2 }, { name: "" }]) {
      expect(updateTcpSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      expect(createMonitorSchema.safeParse({ ...tls, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("services", () => {
  const types = [
    [base, updateMonitorSchema],
    [{ type: "TCP", name: "Database", target: "db.example.com:5432" }, updateTcpSchema],
    [{ type: "TLS", name: "Mail", target: "mail.example.com" }, updateTlsSchema],
    [{ type: "HEARTBEAT", name: "Backup", periodS: 3600 }, updateHeartbeatSchema],
  ] as const;

  it("every type takes up to 5 unique names, none by default, and an update has no default", () => {
    for (const [body, update] of types) {
      expect(createMonitorSchema.parse(body).services, body.type).toEqual([]);
      expect(update.parse({}), body.type).toEqual({});
      for (const [services, want] of [
        [[], true], [["api"], true], [["a", "b", "c", "d", "e"], true], [["A.b_c-1", "a".repeat(64)], true],
        [["a", "b", "c", "d", "e", "f"], false], [["api", "api"], false], [[""], false], [["a".repeat(65)], false],
        [["my api"], false], [["api\n"], false], [[1], false], ["api", false], [null, false],
      ] as const) {
        const label = `${body.type} ${JSON.stringify(services)}`;
        expect(createMonitorSchema.safeParse({ ...body, services }).success, label).toBe(want);
        expect(update.safeParse({ services }).success, label).toBe(want);
      }
    }
  });
});

describe("updateMonitorSchema", () => {
  it("is partial and can't change type", () => {
    expect(updateMonitorSchema.parse({})).toEqual({});
    expect(updateMonitorSchema.safeParse({ name: "x" }).success).toBe(true);
    expect(updateMonitorSchema.safeParse({ type: "KEYWORD" }).success).toBe(false);
    expect(updateMonitorSchema.safeParse({ intervalS: 10 }).success).toBe(false);
  });
});

describe("query params", () => {
  it("bounds", () => {
    expect(roundsQuery.parse({})).toEqual({ limit: 60 });
    expect(roundsQuery.safeParse({ limit: "501" }).success).toBe(false);
    expect(latencyQuery.parse({ hours: "48" })).toEqual({ hours: 48 });
    expect(latencyQuery.safeParse({ hours: "0" }).success).toBe(false);
    expect(checksQuery.parse({})).toEqual({ minutes: 60 });
    expect(checksQuery.safeParse({ minutes: "181" }).success).toBe(false);
  });
});
