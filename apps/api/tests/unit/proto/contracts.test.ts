import { readFileSync } from "node:fs";
import { create, fromBinary, fromJsonString, toBinary, toJsonString } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { ProbeHealth } from "../../../src/gen/keepalive/v1/checks_pb.js";
import {
  LiveUpdateSchema,
  MonitorEvent_Op,
  MonitorEventSchema,
  Verdict,
} from "../../../src/gen/keepalive/v1/events_pb.js";
import { ResultEntry_Source, ResultEntrySchema } from "../../../src/gen/keepalive/v1/stream_pb.js";

// The fixtures Go's tests also read (pkg/kapb/golden_test.go). If these tests fail, Go and
// TypeScript disagree about the format.
const testdata = (name: string) => readFileSync(new URL(`../../../../../proto/testdata/${name}`, import.meta.url));

// Pub/sub consumers must ignore fields added by a newer producer (proto/keepalive/v1/events.proto).
const json = { ignoreUnknownFields: true };

describe("ResultEntry (ka:results stream, binary)", () => {
  const golden = testdata("result_entry.binpb");

  it("decodes the entry written by Go", () => {
    const entry = fromBinary(ResultEntrySchema, golden);

    expect(entry.result?.roundId).toBe("m-1:1765454400000");
    expect(entry.result?.monitorId).toBe("m-1");
    expect(entry.result?.region).toBe("fra");
    expect(entry.result?.probeId).toBe("aws:eu-central-1");
    expect(entry.result?.startedAtMs).toBe(1765454400100n);
    expect(entry.result?.scheduledAtMs).toBe(1765454400000n);
    expect(entry.result?.ok).toBe(true);
    expect(entry.result?.statusCode).toBe(200);
    expect(entry.result?.timings).toMatchObject({ dnsMs: 0, connectMs: 12, tlsMs: 30, ttfbMs: 80, totalMs: 95 });
    expect(entry.result?.resolvedIp).toBe("203.0.113.10");
    expect(entry.result?.probeVersion).toBe("0.1.0");
    expect(entry.result?.tlsNotAfterMs).toBe(1773230400000n);
    expect(entry.result?.tlsIssuer).toBe("R11");
    expect(entry.expectedRegions).toEqual(["fra", "iad", "sin"]);
    expect(entry.quorum).toBe(2);
    expect(entry.deadlineMs).toBe(1765454440000n);
    expect(entry.source).toBe(ResultEntry_Source.PROBE);
    expect(entry.probeHealth).toBe(ProbeHealth.HEALTHY);
    expect(entry.dispatchedAtMs).toBe(1765454400000n);
    expect(entry.receivedAtMs).toBe(1765454400300n);
  });

  it("keeps a measured 0 ms apart from a phase that wasn't reached", () => {
    const entry = fromBinary(ResultEntrySchema, golden);
    expect(entry.result?.timings?.dnsMs).toBe(0); // measured: DNS answered from cache

    const refused = fromJsonString(ResultEntrySchema, '{"result":{"timings":{"dnsMs":0}}}', json);
    expect(refused.result?.timings?.dnsMs).toBe(0);
    expect(refused.result?.timings?.connectMs).toBeUndefined(); // never reached
  });

  it("re-encodes to bytes that decode to the same entry", () => {
    const entry = fromBinary(ResultEntrySchema, golden);
    expect(fromBinary(ResultEntrySchema, toBinary(ResultEntrySchema, entry))).toEqual(entry);
  });
});

describe("pub/sub payloads (JSON)", () => {
  it("reads a monitor event", () => {
    const event = fromJsonString(MonitorEventSchema, testdata("monitor_event.json").toString(), json);

    expect(event.monitorId).toBe("m-1");
    expect(event.op).toBe(MonitorEvent_Op.UPDATED);
    expect(event.traceparent).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
  });

  it("reads a live update", () => {
    const update = fromJsonString(LiveUpdateSchema, testdata("live_update.json").toString(), json);

    expect(update.monitorId).toBe("m-1");
    expect(update.verdict).toBe(Verdict.DEGRADED);
    expect(update.verdictSinceMs).toBe(1765454400000n);
    expect(update.regions.fra).toMatchObject({ ok: true, ms: 95 });
    expect(update.regions.iad).toMatchObject({ ok: true, ms: 0 });
    expect(update.regions.sin?.ok).toBe(false);
    expect(update.regions.sin?.ms).toBeUndefined();
    expect(update.results).toHaveLength(1);
    expect(update.results[0]?.late).toBe(true);
    expect(update.results[0]?.isAnomaly).toBe(false);
    expect(update.results[0]?.result).toMatchObject({
      monitorId: "m-1",
      region: "sin",
      ok: false,
      errorClass: "TCP_TIMEOUT",
      scheduledAtMs: 1765454400000n,
    });
    expect(update.results[0]?.result?.timings?.connectMs).toBeUndefined();
  });

  it("writes JSON that reads back the same", () => {
    const event = fromJsonString(MonitorEventSchema, testdata("monitor_event.json").toString(), json);
    expect(fromJsonString(MonitorEventSchema, toJsonString(MonitorEventSchema, event), json)).toEqual(event);
  });

  it("MonitorEvent round-trips OP_FAST_LANE", () => {
    const event = create(MonitorEventSchema, { monitorId: "m-1", op: MonitorEvent_Op.FAST_LANE, followUps: 3 });
    const text = toJsonString(MonitorEventSchema, event);
    expect(text).toContain('"op":"OP_FAST_LANE"');
    expect(text).toContain('"followUps":3');
    expect(fromJsonString(MonitorEventSchema, text, json)).toEqual(event);
  });

  it("ignores fields added by a newer producer", () => {
    const event = fromJsonString(MonitorEventSchema, '{"monitorId":"m-1","op":"OP_DELETED","addedLater":{"x":1}}', json);
    expect(event.op).toBe(MonitorEvent_Op.DELETED);
  });
});
