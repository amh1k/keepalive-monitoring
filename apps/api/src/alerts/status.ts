// An outbox row as the API shows it. The notifier also ends a row it decided not to send as DELIVERED, with the
// reason in last_error (DATABASE 5.5): only this file writes and reads that note.
export type AlertStatus = "PENDING" | "SENDING" | "DELIVERED" | "FAILED" | "SKIPPED";

const NOTE = "skipped: ";
/** The one skip that isn't a missing alert: an earlier send had already gone through. */
export const ALREADY_DELIVERED = "already delivered";

export const skipNote = (reason: string): string => NOTE + reason;

export type PublicStatus = {
  status: AlertStatus;
  /** Why the alert was never sent, e.g. "channel disabled". Only with SKIPPED. */
  skipReason: string | null;
  lastError: string | null;
  /** Null for a skipped alert: delivered_at is then when it was skipped. */
  deliveredAt: string | null;
};

export function publicStatus(r: {
  status: Exclude<AlertStatus, "SKIPPED">; last_error: string | null; delivered_at: Date | null;
}): PublicStatus {
  const reason = r.status === "DELIVERED" && r.last_error?.startsWith(NOTE) ? r.last_error.slice(NOTE.length) : null;
  if (reason !== null && reason !== ALREADY_DELIVERED) {
    return { status: "SKIPPED", skipReason: reason, lastError: null, deliveredAt: null };
  }
  return {
    status: r.status, skipReason: null, lastError: reason === null ? r.last_error : null,
    deliveredAt: r.delivered_at?.toISOString() ?? null,
  };
}
