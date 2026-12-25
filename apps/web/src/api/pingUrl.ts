/**
 * A new cron job's ping URL on its way from the form to the monitor's page. The API sends it once and stores only its
 * hash, so it is kept in this variable alone: not in the caches, the address or the history, which outlive the page.
 */
let held: { monitorId: string; url: string } | null = null;

export function holdPingUrl(monitorId: string, url: string): void {
  held = { monitorId, url };
}

export const heldPingUrl = (monitorId: string): string | null => (held?.monitorId === monitorId ? held.url : null);

export function dropPingUrl(): void {
  held = null;
}
