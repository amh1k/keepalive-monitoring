/** Why the notifier ended a message without sending it (apps/api/src/notifier: loop.ts, senders/discord.ts). */
const WHY: Record<string, string> = {
  "channel disabled": "the channel is switched off",
  "email not verified": "the address is not confirmed",
  "already recovered": "it had already recovered",
  "demo feed off": "the demo's Discord channel is switched off",
};
const NOTE = "skipped: ";

type Sent = { status: string; skipReason?: string | null; lastError?: string | null };

/**
 * Whether an alert was ended without being sent, and why. An older API calls such an alert DELIVERED and puts
 * the reason in lastError. "already delivered" is no skip to the reader: an earlier send went through.
 */
export function skipped(a: Sent): { reason: string | null; why: string | null } | null {
  let reason = a.skipReason ?? null;
  if (a.status === "DELIVERED" && a.lastError?.startsWith(NOTE)) {
    reason = a.lastError.slice(NOTE.length);
    if (reason === "already delivered") return null;
  } else if (a.status !== "SKIPPED") {
    return null;
  }
  return { reason, why: reason && (WHY[reason] ?? reason) };
}
