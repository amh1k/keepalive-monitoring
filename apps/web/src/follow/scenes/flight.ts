/*
 * Sources. Initial window of 10 segments: RFC 6928, section 2. Slow start, which at most doubles the window in each trip:
 * RFC 5681, section 3.1. Resending after three duplicate confirmations: section 3.2, and after a timer: RFC 6298. 1,460
 * bytes: an Ethernet packet of 1,500 less 20 for IP and 20 for TCP (RFC 9293, 3.7.1). What the probe reads and keeps:
 * pkg/checks/http.go (MaxBodyBytes, KeywordWindow, MaxErrorDetail). End of a body: RFC 9112, 6.3, and RFC 9113, 8.1.
 */
export const SEGMENT = 1460;
export const FIRST_WINDOW = 10;
export const MIB = 1024 * 1024;

/** How many packets go out in each trip, when the window starts at 10 and doubles, for a body of this size. */
export function trips(bytes: number): number[] {
  const out: number[] = [];
  let left = Math.ceil(bytes / SEGMENT);
  for (let w = FIRST_WINDOW; left > 0; w *= 2) {
    const n = Math.min(w, left);
    out.push(n);
    left -= n;
  }
  return out;
}

export type Arrival = {
  packet: number;
  again: boolean;
  /** The next packet the receiver is waiting for, which it confirms with every arrival. */
  next: number;
};

/** Eight packets, two of them swapped on the way, and one lost and sent again after the rest. */
export function arrivals(lost: number | null, n = 8): Arrival[] {
  const order = Array.from({ length: n }, (_, i) => i + 1);
  const i = lost === 5 || lost === 6 ? 1 : 4; // the pair that is swapped, never the lost one
  [order[i], order[i + 1]] = [order[i + 1]!, order[i]!];
  const list = order.filter((p) => p !== lost).map((packet) => ({ packet, again: false }));
  if (lost !== null) list.push({ packet: lost, again: true });
  const have = new Set<number>();
  return list.map((a) => {
    have.add(a.packet);
    let next = 1;
    while (have.has(next)) next++;
    return { ...a, next };
  });
}
