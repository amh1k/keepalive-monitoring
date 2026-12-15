import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertPublicMonitorUrl,
  isBlockedAddress,
  parseAllowList,
  UnsafeMonitorUrlError,
  validateMonitorUrl,
} from "../../../src/lib/ssrf.js";

// Shared with the Go guard (pkg/checks), so both block exactly the same ranges.
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../../../pkg/checks/testdata/addresses.json", import.meta.url),
    "utf8",
  ),
) as { blocked: string[]; public: string[] };

describe("shared address fixture", () => {
  it("is not empty", () => {
    expect(fixture.blocked.length).toBeGreaterThan(0);
    expect(fixture.public.length).toBeGreaterThan(0);
  });

  it.each(fixture.blocked)("blocks %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(fixture.public)("allows %s", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe("allow list", () => {
  const allow = parseAllowList(["127.0.0.0/8"]);

  it("opens only its own prefix", () => {
    expect(isBlockedAddress("127.0.0.1", allow)).toBe(false);
    expect(isBlockedAddress("::ffff:127.0.0.1", allow)).toBe(false);
    expect(isBlockedAddress("10.0.0.1", allow)).toBe(true);
    expect(isBlockedAddress("169.254.169.254", allow)).toBe(true);
    expect(isBlockedAddress("8.8.8.8", allow)).toBe(false);
  });

  it("lets an allowed IP-literal URL through", async () => {
    await expect(assertPublicMonitorUrl("http://127.0.0.1:8080/", allow)).resolves.toBeInstanceOf(URL);
    await expect(assertPublicMonitorUrl("http://10.0.0.1/", allow)).rejects.toThrow(UnsafeMonitorUrlError);
  });

  it("rejects malformed CIDRs", () => {
    expect(() => parseAllowList(["nope"])).toThrow();
    expect(() => parseAllowList(["10.0.0.0/33"])).toThrow();
  });
});

describe("monitor URL SSRF protection", () => {
  it.each([
    "127.0.0.1",
    "10.0.0.5",
    "172.16.0.10",
    "192.168.1.20",
    "169.254.169.254",
    "::1",
    "fc00::1",
    "::ffff:127.0.0.1",
  ])("blocks private address %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it("allows a public HTTPS URL", () => {
    expect(validateMonitorUrl("https://example.com/health").hostname).toBe(
      "example.com",
    );
  });

  it.each([
    "http://localhost:3000",
    "http://127.0.0.1:8080",
    "http://[::1]/",
    "file:///etc/passwd",
    "https://user:password@example.com",
  ])("rejects unsafe URL %s", (url) => {
    expect(() => validateMonitorUrl(url)).toThrow(UnsafeMonitorUrlError);
  });
});
