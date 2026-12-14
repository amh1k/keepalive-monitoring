import { lookup as dnsLookup } from "node:dns";
import { lookup as lookupAll } from "node:dns/promises";
import net from "node:net";
import type { LookupFunction } from "node:net";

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

function parseIpv4(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part))) {
    return null;
  }

  const octets = parts.map(Number);
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function isBlockedIpv4(address: string): boolean {
  const octets = parseIpv4(address);
  if (!octets) return true;

  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && b >= 18 && b <= 19) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function expandIpv6(address: string): number[] | null {
  const normalized = address.toLowerCase();
  const sections = normalized.split("::");
  if (sections.length > 2) return null;

  const parseSection = (section: string): number[] => {
    if (!section) return [];
    const values: number[] = [];
    for (const part of section.split(":")) {
      if (part.includes(".")) {
        const octets = parseIpv4(part);
        if (!octets) return [];
        values.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(part)) {
        values.push(Number.parseInt(part, 16));
      } else {
        return [];
      }
    }
    return values;
  };

  const left = parseSection(sections[0]);
  const right = sections.length === 2 ? parseSection(sections[1]) : [];
  if (left.length + right.length > 8) return null;
  if (sections.length === 1 && left.length !== 8) return null;

  return [
    ...left,
    ...Array(8 - left.length - right.length).fill(0),
    ...right,
  ];
}

function isBlockedIpv6(address: string): boolean {
  const groups = expandIpv6(address);
  if (!groups) return true;

  const first = groups[0];
  const isIpv4Mapped = groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff;
  if (isIpv4Mapped) {
    const high = groups[6];
    const low = groups[7];
    return isBlockedIpv4([
      high >> 8,
      high & 0xff,
      low >> 8,
      low & 0xff,
    ].join("."));
  }

  return (
    groups.every((group) => group === 0) ||
    (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) ||
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00 ||
    (groups[0] === 0x2001 && groups[1] === 0x0db8)
  );
}

export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  return family === 4
    ? isBlockedIpv4(address)
    : family === 6
      ? isBlockedIpv6(address)
      : true;
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function validateMonitorUrl(rawUrl: string): URL {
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
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost")
  ) {
    throw new UnsafeMonitorUrlError("Monitor URL must use a public hostname");
  }
  if (net.isIP(hostname) && isBlockedAddress(hostname)) {
    throw new UnsafeMonitorUrlError("Monitor URL must resolve to a public host");
  }

  return url;
}

export async function assertPublicMonitorUrl(rawUrl: string): Promise<URL> {
  const url = validateMonitorUrl(rawUrl);
  const hostname = normalizeHostname(url.hostname);
  const addresses = net.isIP(hostname)
    ? [{ address: hostname }]
    : await lookupAll(hostname, { all: true, verbatim: true });

  if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new UnsafeMonitorUrlError();
  }

  return url;
}

// Used by the HTTP and TLS agents so DNS is checked again at connection time.
// This closes the gap where a hostname changes from a public to a private
// address between the worker preflight and the actual request.
export const safeLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const blocked = addresses.some(({ address }) => isBlockedAddress(address));
    if (blocked) {
      const unsafeError = new UnsafeMonitorUrlError();
      return callback(Object.assign(unsafeError, { code: "EUNSAFEURL" }), "");
    }

    if (options.all) return callback(null, addresses);
    const first = addresses[0];
    return callback(null, first.address, first.family);
  });
};
