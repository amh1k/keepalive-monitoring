import { lookup as dnsLookup } from "node:dns";
import { lookup as lookupAll } from "node:dns/promises";
import net from "node:net";
import type { LookupFunction } from "node:net";
import { domainToUnicode } from "node:url";

/** Port 25 is the spam port; AWS blocks it too (D88). */
export const REFUSED_PORTS = new Set([25]);

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.",
  "metadata.google.internal",
]);

export class UnsafeMonitorUrlError extends Error {
  constructor(message = "Monitor URL must resolve to a public host") {
    super(message);
    this.name = "UnsafeMonitorUrlError";
  }
}

// The same ranges as pkg/checks/guard.go; both are tested against
// pkg/checks/testdata/addresses.json. IPv4-mapped IPv6 addresses
// (::ffff:0:0/96) are judged by their embedded IPv4 address.
const BLOCKED_RANGES: Array<[string, number, "ipv4" | "ipv6"]> = [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 3, "ipv4"],
  ["::", 96, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["64:ff9b:1::", 48, "ipv6"],
  ["100::", 64, "ipv6"],
  ["2001::", 32, "ipv6"],
  ["2001:db8::", 32, "ipv6"],
  ["2002::", 16, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
];

const blockedRanges = new net.BlockList();
for (const [prefix, bits, family] of BLOCKED_RANGES) {
  blockedRanges.addSubnet(prefix, bits, family);
}

function expandIpv6(address: string): number[] | null {
  const sections = address.toLowerCase().split("::");
  if (sections.length > 2) return null;

  const parseSection = (section: string): number[] | null => {
    if (!section) return [];
    const values: number[] = [];
    for (const part of section.split(":")) {
      if (part.includes(".")) {
        if (net.isIPv4(part) === false) return null;
        const o = part.split(".").map(Number);
        values.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(part)) {
        values.push(Number.parseInt(part, 16));
      } else {
        return null;
      }
    }
    return values;
  };

  const left = parseSection(sections[0]);
  const right = sections.length === 2 ? parseSection(sections[1]) : [];
  if (!left || !right || left.length + right.length > 8) return null;
  if (sections.length === 1 && left.length !== 8) return null;
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

/** Returns the address and family to judge it by, unwrapping IPv4-mapped IPv6. */
function normalizeAddress(address: string): [string, "ipv4" | "ipv6"] | null {
  const bare = address.replace(/%.*$/, "");
  const family = net.isIP(bare);
  if (family === 4) return [bare, "ipv4"];
  if (family !== 6) return null;
  const g = expandIpv6(bare);
  if (!g) return null;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [[g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff].join("."), "ipv4"];
  }
  return [bare, "ipv6"];
}

/** Builds a test-only allow list from CIDRs such as "172.30.0.0/16". */
export function parseAllowList(cidrs: string[]): net.BlockList {
  const list = new net.BlockList();
  for (const raw of cidrs) {
    const cidr = raw.trim();
    if (!cidr) continue;
    const slash = cidr.lastIndexOf("/");
    const address = slash === -1 ? "" : cidr.slice(0, slash);
    const bits = Number(cidr.slice(slash + 1));
    const family = net.isIP(address);
    if (!family || !/^\d+$/.test(cidr.slice(slash + 1)) || bits > (family === 4 ? 32 : 128)) {
      throw new Error(`Invalid CIDR in allow list: ${cidr}`);
    }
    list.addSubnet(address, bits, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/** True when the address is not public and not inside the (test-only) allow list. */
export function isBlockedAddress(address: string, allow?: net.BlockList): boolean {
  const normalized = normalizeAddress(address);
  if (!normalized) return true;
  const [ip, family] = normalized;
  if (allow) {
    const bare = address.replace(/%.*$/, "");
    if (allow.check(ip, family) || allow.check(bare, net.isIP(bare) === 4 ? "ipv4" : "ipv6")) {
      return false;
    }
  }
  return blockedRanges.check(ip, family);
}

/** A host as every check compares it: lower case, no brackets or trailing dot, IPv4-mapped IPv6 as its IPv4 address. */
function normalizeHostname(hostname: string): string {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const ip = net.isIPv6(host) ? normalizeAddress(host) : null;
  return ip?.[1] === "ipv4" ? ip[0] : host;
}

export type HostPort = { host: string; port: number };

/** `host:port` with IPv6 in brackets: how TCP and TLS targets are stored and the daily limit counts. */
export function formatHostPort({ host, port }: HostPort): string {
  return `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
}

/** The host and port an http or https URL connects to. Syntax only: assertPublicMonitorUrl decides if it is allowed. */
export function urlHostPort(rawUrl: string): HostPort {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeMonitorUrlError("Monitor URL is invalid");
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return { host: normalizeHostname(url.hostname), port };
}

/**
 * Reads `host:port`, or `[address]:port` for IPv6. Syntax only: assertPublicHost decides if the host is allowed.
 * Strict, so that nothing the probe reads differently gets through: the result, not `raw`, is what must be stored.
 */
export function parseHostPort(raw: string, defaultPort?: number): HostPort {
  const bad = (message: string) => new UnsafeMonitorUrlError(message);
  if (raw.includes("://")) throw bad("Enter a host and port such as example.com:5432, not a URL");
  // \p{C}: control and invisible characters, which a URL parser would drop.
  if (/[\s\p{C}]/u.test(raw)) throw bad("The target can't contain spaces or invisible characters");
  if (/[/\\?#@%]/.test(raw)) throw bad("The target is only a host and a port, such as example.com:5432");

  const m = raw.startsWith("[") ? /^\[([^\]]*)\](?::(.*))?$/.exec(raw) : /^([^:]*)(?::([^:]*))?$/.exec(raw);
  if (!m) throw bad("Write an IPv6 address in square brackets, such as [2001:db8::1]:443");
  const [, name = "", portText] = m;

  let port = defaultPort;
  if (portText !== undefined) {
    port = /^[1-9]\d{0,4}$/.test(portText) ? Number(portText) : 0;
    if (port < 1 || port > 65535) throw bad("The port must be a whole number from 1 to 65535");
  }
  if (port === undefined) throw bad("Add a port, such as example.com:5432");

  if (raw.startsWith("[")) {
    if (!net.isIPv6(name)) throw bad("Only an IPv6 address goes in square brackets");
    return { host: normalizeHostname(new URL(`http://[${name}]/`).hostname), port };
  }

  const plain = name.replace(/\.$/, "").toLowerCase();
  let host = "";
  try {
    host = new URL(`http://${plain}/`).hostname;
  } catch {}
  // The URL parser also reads 2130706433, 0177.0.0.1 and 127.1 as IPv4 addresses. Other tools read them differently.
  if (net.isIPv4(host) && host !== plain) throw bad("Write an IPv4 address as four decimal numbers, such as 192.0.2.10");
  if (host.length > 253 || !/^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})*$/.test(host)) throw bad("The host name is invalid");
  // Newer Node versions accept an "xn--" name that stands for nothing. It then stays as it is, or becomes empty.
  if (/(^|\.)xn--/.test(host) && !/^(?!xn--)[^.]+(\.(?!xn--)[^.]+)*$/.test(domainToUnicode(host))) throw bad("The host name is invalid");
  return { host, port };
}

export function validateMonitorUrl(rawUrl: string, allow?: net.BlockList): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeMonitorUrlError("Monitor URL is invalid");
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new UnsafeMonitorUrlError("Monitor URL must use HTTP or HTTPS");
  }
  if (url.username || url.password) {
    throw new UnsafeMonitorUrlError("Monitor URL cannot contain credentials");
  }

  const hostname = normalizeHostname(url.hostname);
  if (net.isIP(hostname)) {
    if (isBlockedAddress(hostname, allow)) {
      throw new UnsafeMonitorUrlError("Monitor URL must resolve to a public host");
    }
    return url;
  }
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost")
  ) {
    throw new UnsafeMonitorUrlError("Monitor URL must use a public hostname");
  }

  return url;
}

/** Refuses a host that is private, or whose name has any private address. Throws the DNS error if it has none. */
export async function assertPublicHost(host: string, allow?: net.BlockList): Promise<void> {
  const hostname = normalizeHostname(host);
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost")) {
    throw new UnsafeMonitorUrlError();
  }
  const addresses = net.isIP(hostname)
    ? [{ address: hostname }]
    : await lookupAll(hostname, { all: true, verbatim: true });

  if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address, allow))) {
    throw new UnsafeMonitorUrlError();
  }
}

export async function assertPublicMonitorUrl(
  rawUrl: string,
  allow?: net.BlockList,
): Promise<URL> {
  const url = validateMonitorUrl(rawUrl, allow);
  await assertPublicHost(url.hostname, allow);
  return url;
}

/**
 * A dns.lookup replacement for HTTP agents: every resolved address is checked again at connection time,
 * which closes the gap where a hostname changes from a public to a private address after a preflight.
 * `allow` is the test-only allow list; `resolve` replaces the system resolver in tests.
 */
export function createSafeLookup(allow?: net.BlockList, resolve: typeof dnsLookup = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) return callback(error, "");
      const list = addresses as unknown as Array<{ address: string; family: number }>;
      if (!list.length || list.some(({ address }) => isBlockedAddress(address, allow))) {
        const unsafeError = new UnsafeMonitorUrlError();
        return callback(Object.assign(unsafeError, { code: "EUNSAFEURL" }), "");
      }
      if (options.all) return callback(null, list);
      const first = list[0]!;
      return callback(null, first.address, first.family);
    });
  };
}

// Used by the HTTP and TLS agents so DNS is checked again at connection time.
export const safeLookup: LookupFunction = createSafeLookup();
