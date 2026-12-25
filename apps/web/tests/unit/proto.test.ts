import { fromJsonString } from "@bufbuild/protobuf";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LiveUpdateSchema, Verdict } from "../../src/gen/keepalive/v1/events_pb";

describe("proto", () => {
  it("generated LiveUpdate parses the shared fixture", () => {
    const fixture = readFileSync(resolve(__dirname, "../../../../proto/testdata/live_update.json"), "utf8");
    const u = fromJsonString(LiveUpdateSchema, fixture, { ignoreUnknownFields: true });
    expect(u.verdict).toBe(Verdict.DEGRADED);
    expect(u.regions.sin?.ok).toBe(false);
    expect(u.regions.fra?.ok).toBe(true);
    expect(u.results[0]?.result?.region).toBe("sin");
  });
});
