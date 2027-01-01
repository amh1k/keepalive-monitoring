/**
 * The bytes behind the DNS and TCP/IP drawings, and the sums about distance. Everything here is worked out from the
 * standards, nothing is measured. Sections are named next to what they describe.
 */
import type { Field } from "./Bytes";

/* ---------- DNS messages: RFC 1035 ---------- */

export type Part = {
  id: string;
  name: string;
  bytes: number[];
  /** What the bytes mean, as a person reads them. */
  value: string;
  note: string;
  tone: "head" | "name" | "ask" | "answer";
};

const u16 = (n: number) => [(n >> 8) & 255, n & 255];
const u32 = (n: number) => [...u16(Math.floor(n / 65536)), ...u16(n % 65536)];
export const hex = (n: number) => n.toString(16).padStart(2, "0");

/** The labels of a name as they are sent: in ASCII, lower case, without the dot at the end. */
export function labelsOf(host: string): string[] {
  let h = host.replace(/\.$/, "").toLowerCase();
  if (/[^\x00-\x7f]/.test(h)) {
    try {
      h = new URL(`http://${h}`).hostname;
    } catch {
      h = "example.com";
    }
  }
  return h.split(".").filter(Boolean);
}

/** Section 3.1: each label is sent as its length and then its letters, and a length of 0 ends the name. */
export function encodeName(host: string): number[] {
  return [...labelsOf(host).flatMap((l) => [l.length, ...Array.from(l, (c) => c.charCodeAt(0))]), 0];
}

/** The 16 bytes of an IPv6 address, or the 4 of an IPv4 address. */
export function addressBytes(ip: string): number[] {
  if (!ip.includes(":")) return ip.split(".").map(Number);
  const words = (s: string) => (s === "" ? [] : s.split(":").map((w) => parseInt(w, 16)));
  const [a = "", b] = ip.split("::");
  const head = words(a);
  const tail = b === undefined ? [] : words(b);
  return [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail].flatMap(u16);
}

const TYPE = { A: 1, AAAA: 28 }; // RFC 1035 section 3.2.2, RFC 3596 section 2.1
export const typeOf = (ip: string): "A" | "AAAA" => (ip.includes(":") ? "AAAA" : "A");

/** RFC 6891 section 6.1.2: name 0, type 41, the largest answer accepted, flags, no options. Go sends 1,232 (net/dnsclient_unix.go). */
const opt = (from: string): Part => ({
  id: "opt",
  name: "Largest answer",
  bytes: [0, ...u16(41), ...u16(1232), ...u32(0), ...u16(0)],
  value: "1,232 bytes",
  note: `An addition from 1999, called EDNS. Without it an answer over UDP may have 512 bytes at most. ${from}`,
  tone: "head",
});

/** What the probe sends: Go's own resolver writes exactly these fields (newRequest in net/dnsclient_unix.go). */
export function dnsQuery(host: string, type: "A" | "AAAA", id = 0x4b41): Part[] {
  return [
    { id: "id", name: "ID", bytes: u16(id), value: `0x${id.toString(16)}`, note: "A random number. The answer must carry the same one, so the probe can match it to this question. This one is an example.", tone: "head" },
    { id: "flags", name: "Flags", bytes: u16(0x0100), value: "recursion desired", note: "One bit is set. It asks the resolver to do the whole search and to come back with the final answer.", tone: "head" },
    { id: "counts", name: "Counts", bytes: [...u16(1), ...u16(0), ...u16(0), ...u16(1)], value: "1, 0, 0, 1", note: "How many entries follow: one question, no answers, no name servers, one addition. With the ID and flags this makes the 12-byte header.", tone: "head" },
    { id: "name", name: "Name", bytes: encodeName(host), value: host, note: "No dots are sent. Each part of the name starts with a byte that says how many letters follow, and a zero ends the name.", tone: "name" },
    { id: "type", name: "Type", bytes: u16(TYPE[type]), value: type, note: type === "A" ? "1 stands for A, an IPv4 address. The probe sends a second query with type 28, AAAA, for IPv6." : "28 stands for AAAA, an IPv6 address. The probe sends a second query with type 1, A, for IPv4.", tone: "ask" },
    { id: "class", name: "Class", bytes: u16(1), value: "IN", note: "1 stands for the internet. Other classes exist and are hardly used.", tone: "ask" },
    opt("The probe accepts 1,232."),
  ];
}

/** What the resolver sends back. Section 4.1.4: the name isn't repeated, two bytes point to where it already is. */
export function dnsAnswer(host: string, ips: string[], ttl: number, id = 0x4b41): Part[] {
  const q = dnsQuery(host, typeOf(ips[0]!), id);
  const question = q.filter((p) => ["name", "type", "class"].includes(p.id));
  const records = ips.flatMap((ip, i): Part[] => {
    const addr = addressBytes(ip);
    const t = typeOf(ip);
    const head: Part[] = [
      { id: "pointer", name: "Name again", bytes: [0xc0, 12], value: "see byte 12", note: "The name is already in the question, which starts at byte 12. Two bytes point there, so it isn't sent twice.", tone: "name" },
      { id: "rtype", name: "Type, class", bytes: [...u16(TYPE[t]), ...u16(1)], value: `${t}, IN`, note: "What kind of record this is. It is the kind the probe asked for.", tone: "answer" },
      { id: "ttl", name: "TTL", bytes: u32(ttl), value: `${ttl} s`, note: "Time to live: how many seconds this answer may be stored and used again.", tone: "answer" },
      { id: "length", name: "Length", bytes: u16(addr.length), value: `${addr.length} bytes`, note: `How many bytes of data follow. An ${t === "A" ? "IPv4 address has 4" : "IPv6 address has 16"}.`, tone: "answer" },
      { id: "address", name: "Address", bytes: addr, value: ip, note: t === "A" ? "One byte for each of the four numbers. This is what the whole lookup was for." : "Sixteen bytes, written in groups of two. This is what the whole lookup was for.", tone: "answer" },
    ];
    if (i === 0) return head;
    return [{ id: `more${i}`, name: "Second record", bytes: head.flatMap((p) => p.bytes), value: ip, note: "The same fields again with another address. A name can have several. The probe checks all of them and connects to the first one that works.", tone: "answer" }];
  });
  return [
    { ...q[0]!, note: "The same number as in the query." },
    { id: "flags", name: "Flags", bytes: u16(0x8180), value: "answer, no error", note: "This is an answer, recursion was asked for and is available, and the last four bits are the result: 0, no error. For a name that doesn't exist they are 3.", tone: "head" },
    { id: "counts", name: "Counts", bytes: [...u16(1), ...u16(ips.length), ...u16(0), ...u16(1)], value: `1, ${ips.length}, 0, 1`, note: "One question, which is repeated in the answer, then the number of answers, no name servers and one addition.", tone: "head" },
    { id: "question", name: "Question", bytes: question.flatMap((p) => p.bytes), value: host, note: "The question comes back unchanged. The probe compares it with what it sent.", tone: "ask" },
    ...records,
    opt("The resolver states its own limit. This is an example."),
  ];
}

/* ---------- IPv4 (RFC 791 section 3.1) and TCP (RFC 9293 section 3.1) ---------- */

/** Example sizes. TLS adds 5 bytes in front, and 1 + 16 behind: RFC 8446 sections 5.2 and 5.3 with a 16-byte tag. */
export const SIZE = { ip: 20, tcp: 20, tlsHead: 5, http: 100, tlsTail: 17 };
export const TLS_RECORD = SIZE.tlsHead + SIZE.http + SIZE.tlsTail;
export const totalSize = (tls: boolean) => SIZE.ip + SIZE.tcp + (tls ? TLS_RECORD : SIZE.http);

/** RFC 1071: the sum of all 16-bit words with the carry added back, inverted. */
export function checksum(bytes: number[]): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 2) sum += (bytes[i]! << 8) | (bytes[i + 1] ?? 0);
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >> 16);
  return ~sum & 0xffff;
}

/** 192.0.2.0/24 is set aside for examples: RFC 5737. */
export const PROBE_IP = "192.0.2.10";

export function ipv4Bytes(length: number, ttl: number, to: string): number[] {
  const h = [0x45, 0, ...u16(length), ...u16(0x1c46), ...u16(0x4000), ttl, 6, 0, 0, ...addressBytes(PROBE_IP), ...addressBytes(to)];
  const sum = u16(checksum(h));
  return [...h.slice(0, 10), ...sum, ...h.slice(12)];
}

const IP = "var(--ph-dns)";
const TCP = "var(--ph-connect)";
const TLS = "var(--ph-tls)";

export function ipFields(length: number, to: string, example: boolean): Field[] {
  const b = ipv4Bytes(length, 64, to);
  return [
    { name: "Version", short: "Ver", bits: 4, value: "4", color: IP, note: "IP version 4." },
    { name: "Header length", short: "Len", bits: 4, value: "5", color: IP, note: "In rows of 4 bytes: 5 rows, 20 bytes." },
    { name: "Service", bits: 8, value: "0", color: IP, note: "Can mark a packet as urgent or as less urgent, and report a crowded path." },
    { name: "Total length", bits: 16, value: String(length), color: IP, note: "The whole packet in bytes, with everything inside." },
    { name: "Identification", bits: 16, value: "0x1c46", color: IP, note: "Used when a packet has to be cut into pieces: all pieces carry the same number." },
    { name: "Flags", short: "Fl", bits: 3, value: "DF", color: IP, note: "DF, don't fragment: a router may not cut this packet into pieces." },
    { name: "Fragment offset", bits: 13, value: "0", color: IP, note: "Where a piece belongs. This packet is whole." },
    { name: "TTL", bits: 8, value: "64", color: IP, note: "Time to live. Every router lowers it by one, and at zero the packet is dropped. Linux starts at 64." },
    { name: "Protocol", bits: 8, value: "6", color: IP, note: "What is inside: 6 is TCP. UDP would be 17." },
    { name: "Header checksum", bits: 16, value: `0x${hex(b[10]!)}${hex(b[11]!)}`, color: IP, note: "Calculated from this header. A damaged header is thrown away. Each router calculates it again, because it has changed the TTL." },
    { name: "Source address", bits: 32, value: PROBE_IP, color: IP, note: "Where the answer should go. An example address." },
    { name: "Destination address", bits: 32, value: to, color: IP, note: example ? "The address DNS gave. Routers decide by this field. An example address." : "The address DNS gave. Routers decide by this field." },
  ];
}

export function tcpFields(port: number): Field[] {
  return [
    { name: "Source port", bits: 16, value: "49152", color: TCP, note: "The probe's end of the connection. The system picks a free number for each one." },
    { name: "Destination port", bits: 16, value: String(port), color: TCP, note: `Which program on the server this is for.${port === 443 ? " 443 is HTTPS." : port === 80 ? " 80 is HTTP." : ""}` },
    { name: "Sequence number", bits: 32, value: "2001", color: TCP, note: "The number of the first byte of data in this packet. The server uses it to put packets in order and to notice a missing one." },
    { name: "Acknowledgement number", bits: 32, value: "9001", color: TCP, note: "The next byte the probe expects. Everything before it has arrived." },
    { name: "Header length", short: "Len", bits: 4, value: "5", color: TCP, note: "In rows of 4 bytes. 5 means no options. A SYN does carry options, such as the largest segment it accepts, so its header is longer." },
    { name: "Reserved", short: "Rsv", bits: 4, value: "0", color: TCP, note: "Not used. Always zero." },
    { name: "Flags", bits: 8, value: "PSH ACK", color: TCP, note: "One bit each. ACK: the acknowledgement number counts. PSH: hand the data to the program now. SYN, FIN and RST open, close and abort." },
    { name: "Window", bits: 16, value: "502", color: TCP, note: "How much more the probe can take in before the server must wait. It is multiplied by a factor agreed in the handshake." },
    { name: "Checksum", bits: 16, value: "0x8d2e", color: TCP, note: "Covers this header, the data and both IP addresses. A damaged packet is dropped, and later sent again. An example value." },
    { name: "Urgent pointer", bits: 16, value: "0", color: TCP, note: "Hardly used any more." },
  ];
}

/** RFC 8446 section 5.2. */
export const TLS_FIELDS: Field[] = [
  { name: "Type", bits: 8, value: "23", color: TLS, note: "Stands for application data. Every encrypted record shows this number. The real type is inside, encrypted." },
  { name: "Version", bits: 16, value: "0x0303", color: TLS, note: "Says TLS 1.2, also in TLS 1.3. The field is kept so that old equipment on the way doesn't reject the record." },
  { name: "Length", short: "Len", bits: 16, value: String(SIZE.http + SIZE.tlsTail), color: TLS, note: "How many encrypted bytes follow. So the size can be seen from outside, and the content can't." },
];

/* ---------- repeating a lost SYN ---------- */

/**
 * Seconds after the first SYN at which it is sent again, up to `limit`. The wait starts at 1 s and doubles
 * (RFC 6298 sections 2.1 and 5.5). From Linux 6.5 the first waits are all 1 s: tcp_syn_linear_timeouts = 4 in
 * docs.kernel.org/networking/ip-sysctl.html gives 1, 1, 1, 1, 1, 2, 4. The field is missing in the 6.4 documentation.
 */
export function synTimes(limit: number, linear = false): number[] {
  const out = [0];
  let wait = 1;
  for (let t = 1, n = 1; t < limit; n++) {
    out.push(t);
    if (!linear || n > 4) wait *= 2;
    t += wait;
  }
  return out;
}

/* ---------- distance ---------- */

const PLACE = { fra: [50.11, 8.68], iad: [39.0, -77.5], sin: [1.35, 103.8] } as const;
export type PlaceId = keyof typeof PLACE;

/** Shortest way over the surface of the earth, on a sphere of radius 6,371 km. */
export function greatCircle(a: PlaceId, b: PlaceId): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const [la, lo] = PLACE[a];
  const [lb, lp] = PLACE[b];
  const h = Math.sin(rad(lb - la) / 2) ** 2 + Math.cos(rad(la)) * Math.cos(rad(lb)) * Math.sin(rad(lp - lo) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Light in glass covers about 200 km in a millisecond, and a trip goes there and back. */
export const KM_PER_MS = 200;
export const minTrip = (km: number) => (2 * km) / KM_PER_MS;
/** How far away the other end can be at most when a trip took this long. */
export const maxReach = (ms: number) => (ms * KM_PER_MS) / 2;
