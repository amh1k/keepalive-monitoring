import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  assertPublicHost,
  assertPublicMonitorUrl,
  formatHostPort,
  isBlockedAddress,
  parseAllowList,
  parseHostPort,
  UnsafeMonitorUrlError,
  urlHostPort,
  validateMonitorUrl,
} from "../../../src/lib/ssrf.js";

const DNS: Record<string, string[]> = {
  "public.test": ["93.184.215.14", "2606:2800:21f:cb07::1"],
  "mixed-a.test": ["93.184.215.14", "10.0.0.1"],
  "mixed-aaaa.test": ["93.184.215.14", "fd00::1"],
  "mapped.test": ["::ffff:169.254.169.254"],
  "empty.test": [],
};
vi.mock("node:dns/promises", async (orig) => {
  const real = await orig<typeof import("node:dns/promises")>();
  const lookup = async (host: string, options: { all?: boolean }) => {
    if (!options.all) throw new Error("only one address was asked for");
    if (!DNS[host]) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return DNS[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  return { ...real, default: { ...real, lookup }, lookup };
});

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

describe("host:port", () => {
  const text = (raw: string, port?: number) => formatHostPort(parseHostPort(raw, port));

  it.each([
    ["example.com:5432", "example.com:5432"],
    ["DB.Example.COM.:5432", "db.example.com:5432"],
    ["example.com:1", "example.com:1"],
    ["example.com:65535", "example.com:65535"],
    ["a_b.example.com:80", "a_b.example.com:80"],
    ["bücher.example:443", "xn--bcher-kva.example:443"],
    ["BÜCHER.example:443", "xn--bcher-kva.example:443"],
    ["xn--bcher-kva.example:443", "xn--bcher-kva.example:443"],
    ["8.8.8.8:53", "8.8.8.8:53"],
    ["8.8.8.8.:53", "8.8.8.8:53"],
    ["[2606:4700:0:0::1111]:443", "[2606:4700::1111]:443"],
    ["[2001:DB8::1]:443", "[2001:db8::1]:443"],
    ["[::ffff:8.8.8.8]:443", "8.8.8.8:443"],
    ["[::FFFF:0808:0808]:443", "8.8.8.8:443"],
  ])("%s is stored as %s", (raw, want) => {
    expect(text(raw)).toBe(want);
    expect(text(want)).toBe(want);
  });

  it("a missing port is the default or an error", () => {
    expect(text("mail.example.com", 443)).toBe("mail.example.com:443");
    expect(text("[2606:4700::1111]", 443)).toBe("[2606:4700::1111]:443");
    expect(() => parseHostPort("mail.example.com")).toThrow(/port/);
    expect(() => parseHostPort("[2606:4700::1111]")).toThrow(/port/);
  });

  it.each([
    "", ":", ":80", ".:80", "example.com:", "example.com:0", "example.com:65536", "example.com:99999999999", "example.com:+80",
    "example.com:-1", "example.com:080", "example.com:8e1", "example.com:0x50", "example.com:80.0", "example.com: 80",
    "example.com:８０", "example.com:https", "example.com:80:80",
    "https://example.com", "https://example.com:443", "//example.com:80", "user@example.com:80", "user:pw@example.com:80",
    "example.com:80/", "example.com:80/x", "example.com/x:80", "example.com:80?x", "example.com?x:80", "example.com:80#x", "example.com#:80",
    "example.com\\x:80", "ex%61mple.com:80",
    " example.com:80", "example.com:80 ", "exa mple.com:80", "exam\tple.com:80", "example.com:80\n", "example.com\r\n:80", "example.com\0:80",
    "exam\u00a0ple.com:80", "exam\u200bple.com:80", "exam\u00adple.com:80",
    "a..b:80", ".example.com:80", "example.com..:80", "*.example.com:80", "a,b.com:80", "xn--a:80", "a.xn--a.com:80", "xn--:80", `${"a".repeat(64)}.com:80`,
    `${"a.".repeat(127)}com:80`,
    // An IPv6 address needs brackets, and only an IPv6 address may have them. Zones are local.
    "2001:db8::1:443", "::1", "::1:80", "[::1", "[]:80", "[example.com]:80", "[8.8.8.8]:80", "[fe80::1%eth0]:80", "[fe80::1%25eth0]:80",
    "[2606:4700::1111]443", "[2606:4700::1111]:", "[2606:4700::1111]x:443", "x[2606:4700::1111]:443",
    // Other spellings of an IPv4 address: tools disagree about which address they mean.
    "2130706433:80", "0x7f000001:80", "0x7f.0.0.1:80", "0177.0.0.1:80", "010.8.8.8:80", "127.1:80", "1.2.3:80", "0:80",
    "１２７.0.0.1:80", "127。0。0。1:80", "1.2.3.4.5:80", "256.1.1.1:80",
  ])("refuses %j", (raw) => {
    expect(() => parseHostPort(raw)).toThrow(UnsafeMonitorUrlError);
    expect(() => parseHostPort(raw, raw === "" || raw === "::1" ? 443 : undefined)).toThrow(UnsafeMonitorUrlError);
  });

  it("a URL gives the same host and port", () => {
    for (const [url, want] of [
      ["https://DB.Example.com./x?y", "db.example.com:443"],
      ["http://example.com", "example.com:80"],
      ["http://example.com:025/", "example.com:25"],
      ["http://[::ffff:8.8.8.8]:8080/", "8.8.8.8:8080"],
      ["https://[2606:4700:0::1111]/", "[2606:4700::1111]:443"],
      ["http://0x08.8.8.8/", "8.8.8.8:80"],
      ["https://bücher.example/", "xn--bcher-kva.example:443"],
    ] as const) {
      expect(formatHostPort(urlHostPort(url)), url).toBe(want);
    }
    expect(() => urlHostPort("nope")).toThrow(UnsafeMonitorUrlError);
  });
});

describe("assertPublicHost", () => {
  it.each(fixture.blocked)("refuses the address %s", async (address) => {
    await expect(assertPublicHost(address)).rejects.toThrow(UnsafeMonitorUrlError);
  });

  it.each(["localhost", "LOCALHOST.", "a.localhost", "metadata.google.internal", ""])("refuses the name %j", async (host) => {
    await expect(assertPublicHost(host)).rejects.toThrow(UnsafeMonitorUrlError);
  });

  it("refuses a name when any of its addresses is private", async () => {
    await expect(assertPublicHost("public.test")).resolves.toBeUndefined();
    for (const host of ["mixed-a.test", "mixed-aaaa.test", "mapped.test", "empty.test"]) {
      await expect(assertPublicHost(host), host).rejects.toThrow(UnsafeMonitorUrlError);
      await expect(assertPublicMonitorUrl(`https://${host}/`), host).rejects.toThrow(UnsafeMonitorUrlError);
    }
    await expect(assertPublicHost("unknown.test")).rejects.toThrow("ENOTFOUND");
  });

  it("follows the allow list", async () => {
    const allow = parseAllowList(["10.0.0.0/8"]);
    await expect(assertPublicHost("10.1.2.3", allow)).resolves.toBeUndefined();
    await expect(assertPublicHost("mixed-a.test", allow)).resolves.toBeUndefined();
    await expect(assertPublicHost("127.0.0.1", allow)).rejects.toThrow(UnsafeMonitorUrlError);
  });
});
