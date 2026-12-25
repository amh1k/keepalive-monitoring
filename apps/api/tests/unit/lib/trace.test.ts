import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../../src/lib/log.js";
import { currentTraceparent, newTraceparent, parseTraceparent, traceMiddleware } from "../../../src/lib/trace.js";

const VALID = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

describe("parseTraceparent", () => {
  it("accepts a valid header", () => {
    expect(parseTraceparent(VALID)).toEqual({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" });
  });
  it("rejects bad headers", () => {
    expect(parseTraceparent(undefined)).toBeNull();
    expect(parseTraceparent("ff" + VALID.slice(2))).toBeNull();
    expect(parseTraceparent(VALID.toUpperCase())).toBeNull();
    expect(parseTraceparent(`00-${"0".repeat(32)}-00f067aa0ba902b7-01`)).toBeNull();
    expect(parseTraceparent(`00-4bf92f3577b34da6a3ce929d0e0e4736-${"0".repeat(16)}-01`)).toBeNull();
    expect(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01")).toBeNull();
    expect(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b-01")).toBeNull();
    expect(parseTraceparent(VALID + "0")).toBeNull();
  });
});

describe("newTraceparent", () => {
  it("keeps the trace id", () => {
    const id = "4bf92f3577b34da6a3ce929d0e0e4736";
    const tp = newTraceparent(id);
    expect(tp.startsWith(`00-${id}-`)).toBe(true);
    const parsed = parseTraceparent(tp)!;
    expect(parsed.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(parsed.spanId).not.toBe(parseTraceparent(newTraceparent(id))!.spanId);
  });
  it("makes a random trace id without one", () => {
    expect(parseTraceparent(newTraceparent())).not.toBeNull();
  });
});

describe("traceMiddleware", () => {
  it("keeps an incoming trace id and adds trace_id to log lines", async () => {
    const lines: string[] = [];
    const log = createLogger({}, (l) => void lines.push(l));
    const app = express();
    app.use(traceMiddleware());
    app.get("/", (_req, res) => {
      log.info("inside");
      res.json({ tp: currentTraceparent() });
    });
    const res = await request(app).get("/").set("traceparent", VALID);
    expect(parseTraceparent(res.body.tp)!.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(JSON.parse(lines[0]!).trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");

    const fresh = await request(app).get("/").set("traceparent", "garbage");
    expect(parseTraceparent(fresh.body.tp)!.traceId).not.toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    log.info("outside");
    expect(JSON.parse(lines.at(-1)!).trace_id).toBeUndefined();
  });
});
