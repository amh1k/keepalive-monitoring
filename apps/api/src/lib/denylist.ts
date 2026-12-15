/** Parses KA_TARGET_DENYLIST: comma-separated host suffixes (D34). */
export function parseDenylist(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, ""))
    .filter(Boolean);
}

/** True when the host is a denylisted suffix or one of its subdomains. Case and a trailing dot are ignored. */
export function isDenied(hostname: string, denylist: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return denylist.some((d) => host === d || host.endsWith("." + d));
}
