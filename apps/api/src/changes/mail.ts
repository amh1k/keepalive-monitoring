// The mail about changes of connected apps that can hide an outage. One mail collects many changes: it is due a minute
// after the first, and the notifier holds it back when the user had one recently (notifier/store.ts).
import { randomUUID } from "node:crypto";
import type { Deps } from "../app.js";
import { accountMailPayload, type AccountMailPayload, MAILED_CHANGES, type MailedChange } from "../lib/accountmail.js";
import { currentTraceparent } from "../lib/trace.js";
import { REASONS } from "./outages.js";
import type { Tx } from "./work.js";

const FIRST_AFTER_S = 60;

/** Where the user sees and undoes the changes. */
export const changesUrl = (webUrl: string): string => `${webUrl}/app/settings#app-changes`;

/**
 * One line per app and monitor. Otherwise twenty changes that don't matter would use up the lines, and the one that
 * does would only be counted.
 */
function withChange(lines: MailedChange[], c: MailedChange): MailedChange[] {
  const at = lines.findIndex((l) => l.app === c.app && l.monitorId === c.monitorId);
  if (at < 0) return [...lines, c];
  const old = lines[at]!;
  const what = REASONS.filter((r) => old.what.includes(r) || c.what.includes(r));
  return lines.with(at, { ...c, monitor: old.monitor ?? c.monitor, what });
}

/** Adds a change to the user's waiting mail, or starts one. Call it last in the change's transaction, with the user's row locked. */
export async function mailChange(deps: Deps, tx: Tx, userId: string, change: MailedChange): Promise<void> {
  const [user] = await tx.$queryRaw<{ email: string | null }[]>`SELECT email FROM users WHERE id = ${userId}::uuid AND NOT is_guest`;
  // Write access needs a confirmed address. Should it be gone, the list and the notice in the web app remain.
  if (!user?.email) return;
  // The lock waits for a notifier that is claiming the row, and then doesn't find it any more. While it is held, the
  // notifier skips the row.
  const [waiting] = await tx.$queryRaw<{ id: string; payload: AccountMailPayload }[]>`
    SELECT id::text AS id, payload FROM outbox
    WHERE user_id = ${userId}::uuid AND channel_id IS NULL AND payload->>'kind' = 'app_changes' AND status = 'PENDING' AND attempts = 0
    ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE`;
  const all = withChange(waiting?.payload.changes ?? [], change);
  const payload = JSON.stringify(accountMailPayload(deps.config.encKeys, user.email, {
    kind: "app_changes", changes: all.slice(0, MAILED_CHANGES), more: (waiting?.payload.more ?? 0) + Math.max(0, all.length - MAILED_CHANGES),
    list: changesUrl(deps.config.webUrl),
  }));
  if (waiting) {
    await tx.$executeRaw`UPDATE outbox SET payload = ${payload}::jsonb WHERE id = ${waiting.id}::uuid`;
    return;
  }
  await tx.$executeRaw`
    INSERT INTO outbox (idempotency_key, user_id, event_type, payload, traceparent, next_attempt_at)
    VALUES (${`acct:${randomUUID()}`}, ${userId}::uuid, 'TEST', ${payload}::jsonb, ${currentTraceparent() ?? null},
            clock_timestamp() + make_interval(secs => ${FIRST_AFTER_S}))`;
}
