import { describe, expect, it } from "vitest";
import {
  isBlockedAddress,
  UnsafeMonitorUrlError,
  validateMonitorUrl,
} from "../../../src/lib/ssrf.js";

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
