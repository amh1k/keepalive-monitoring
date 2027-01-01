import type { Field } from "./Bytes";

/*
 * Sources. What is sent: pkg/checks/http.go, newRequest and the Transport in HTTP; the rest is added by Go's net/http 1.26
 * (transport.go: Accept-Encoding, and Connection: close because DisableKeepAlives is set). Both forms were captured from
 * the probe's own check against a local server. HTTP/1.1 is RFC 9112 (request line 3, Host 3.2, message length 6.3, close
 * 9.6). HTTP/2 is RFC 9113 (frame header 4.1, HEADERS 6.2, pseudo-header fields 8.3.1, no Connection field 8.2.2), its
 * header compression RFC 7541. Status codes: RFC 9110, section 15.
 */

export type Line = { name: string; value: string; says: string };

export function requestLines(form: "h2" | "h1", o: { host: string; path: string; https: boolean; region: string; origin: string }): Line[] {
  const h2 = form === "h2";
  const method: Line = { name: h2 ? ":method" : "GET", value: h2 ? "GET" : `${o.path} HTTP/1.1`, says: "GET asks for the page. A monitor can be set to use another method." };
  const agent: Line = { name: h2 ? "user-agent" : "User-Agent", value: `KeepaliveBot/2 (+${o.origin}/bot)`, says: "Who is asking, with a page that explains it. Site owners can find our checks in their logs by this line." };
  const region: Line = { name: h2 ? "x-keepalive-region" : "X-Keepalive-Region", value: o.region, says: "Our own header: the city this check came from, as an airport code." };
  const gzip: Line = { name: h2 ? "accept-encoding" : "Accept-Encoding", value: "gzip", says: "The server may compress the page. Go's library adds this line, and unpacks the answer." };
  if (h2) {
    return [
      { name: ":authority", value: o.host, says: "The host. One server can hold many sites, so the request must name one. HTTP/1.1 calls it Host." },
      method,
      { name: ":path", value: o.path, says: "Which page on the host. Names with a colon replace the first line of HTTP/1.1." },
      { name: ":scheme", value: "https", says: "The kind of address the page was asked for under." },
      agent, region, gzip,
    ];
  }
  return [
    { ...method, says: "The request line: the method, the page, and the version. GET asks for a page; a monitor can be set to use another method." },
    { name: "Host", value: o.host, says: "One server can hold many sites, so the request must name one." },
    agent, region, gzip,
    { name: "Connection", value: "close", says: "The probe opens a new connection for every check, so the server can close this one after the answer." },
  ];
}

/** The line as it is sent in HTTP/1.1, without the line end. */
export const textOf = (l: Line) => (l.name === "GET" ? `GET ${l.value}` : `${l.name}: ${l.value}`);

const C = "var(--ph-ttfb)";
/** The header of the one frame that carries the whole request. 70 bytes: measured with Go's client for kalive.dev and fra. */
export const FRAME: Field[] = [
  { name: "Length", bits: 24, value: "70", color: C, note: "How many bytes follow this header. An example: the size depends on the host and the path." },
  { name: "Type", bits: 8, value: "1", color: "var(--ph-dns)", note: "1 is HEADERS. The page comes back in frames of type 0, DATA." },
  { name: "Flags", bits: 8, value: "0x05", color: "var(--ph-tls)", note: "Two flags are set. END_HEADERS: the list is complete. END_STREAM: no body follows, so the server can answer." },
  { name: "Reserved", short: "\u00a0", bits: 1, value: "0", note: "One unused bit, always 0." },
  { name: "Stream", bits: 31, value: "1", color: "var(--ph-connect)", note: "HTTP/2 can carry many requests on one connection and numbers them. The probe sends only one." },
];

export type Status = { code: number; text: string; says: string; passes: boolean; errorClass?: string };
/** What the probe makes of it by default: statusOK and the switch below it in pkg/checks/http.go. */
export const STATUSES: Status[] = [
  { code: 200, text: "OK", passes: true, says: "The page is in this answer." },
  { code: 301, text: "Moved Permanently", passes: true, says: "The page has another address, given in the Location header. It passes unless the monitor follows redirects. Then the probe requests the new address, up to 3 times." },
  { code: 404, text: "Not Found", passes: false, errorClass: "HTTP_4XX", says: "The server works, but has no page at this address." },
  { code: 500, text: "Internal Server Error", passes: false, errorClass: "HTTP_5XX", says: "The program behind the site failed while it prepared the answer." },
  { code: 503, text: "Service Unavailable", passes: false, errorClass: "HTTP_5XX", says: "The server can't answer now, for example because it is overloaded or in maintenance." },
];

const KINDS: Record<number, string> = {
  2: "The request worked.",
  3: "The page has another address, or the stored copy is still good.",
  4: "The server refuses the request or can't use it.",
  5: "The server, or one it depends on, failed.",
};
/** A recorded status that isn't in the list: only what its first digit says, judged by the default rule. */
export function otherStatus(code: number): Status {
  const kind = Math.floor(code / 100);
  const passes = code >= 200 && code <= 399;
  return { code, text: "", says: KINDS[kind] ?? "An unusual status.", passes, errorClass: passes ? undefined : kind === 5 ? "HTTP_5XX" : kind === 4 ? "HTTP_4XX" : "HTTP_UNEXPECTED_STATUS" };
}
