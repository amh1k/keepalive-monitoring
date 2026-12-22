import { useState } from "react";
import { useDeliveries, useRetryAlert } from "../api/queries";
import type { Delivery } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { LoadError, Loading } from "./LoadState";
import { formatDuration, StatusCell, utcTime } from "./StatusCell";

const latency = (ms: number | null) => (ms == null ? "" : ms < 1000 ? `${ms} ms` : formatDuration(ms));

/** One channel's delivery attempts, newest first. A failed attempt can be retried. */
export function DeliveryLog({ channelId, channelName }: { channelId: string; channelName: string }) {
  const deliveries = useDeliveries(channelId);
  const retry = useRetryAlert();
  const [retried, setRetried] = useState<Set<string>>(new Set());
  const rows = [...(deliveries.data ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const onRetry = (d: Delivery) => {
    if (!d.outboxId) return;
    retry.mutate(d.outboxId, { onSuccess: () => setRetried((r) => new Set(r).add(d.id)) });
  };

  if (!deliveries.data) {
    return (
      <div className={s.inEx}>
        {deliveries.isError ? <LoadError what="The delivery log" onRetry={() => void deliveries.refetch()} /> : <Loading rows={2} />}
      </div>
    );
  }
  return (
    <div className={s.tableWrap}>
      <table className={s.dl} aria-label={`Delivery log for ${channelName}`}>
        <thead>
          <tr>
            <th>When (UTC)</th>
            <th className={s.hideSm}>Try</th>
            <th>Result</th>
            <th className={cx(s.r, s.hideSm)}>Time</th>
            <th>
              <span className={ex.vh}>Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={5} className={s.muted}>
                Nothing sent yet. Send a test to see it here.
              </td>
            </tr>
          )}
          {rows.flatMap((d) => [
            <tr key={d.id} data-testid={`delivery-${d.id}`}>
              <td className={s.tnum}>{utcTime(d.at)}</td>
              <td className={s.hideSm}>{d.attempt}</td>
              <td>
                {retried.has(d.id) ? (
                  <StatusCell status="PENDING" />
                ) : (
                  <StatusCell
                    status={d.delivered ? "DELIVERED" : "FAILED"}
                    label={d.httpStatus != null ? String(d.httpStatus) : d.delivered ? "Delivered" : "Failed"}
                  />
                )}
              </td>
              <td className={cx(s.r, s.hideSm)}>{latency(d.latencyMs)}</td>
              <td className={s.r}>
                {!d.delivered && d.outboxId && !retried.has(d.id) && (
                  <button type="button" className={cx(s.btn, s.line, s.sm)} disabled={retry.isPending} onClick={() => onRetry(d)}>
                    Retry
                  </button>
                )}
              </td>
            </tr>,
            ...(d.error && !d.delivered
              ? [
                  <tr key={`${d.id}-e`}>
                    <td colSpan={5} className={s.e}>
                      {d.error}
                    </td>
                  </tr>,
                ]
              : []),
          ])}
        </tbody>
      </table>
      {retry.error && (
        <p role="alert" className={s.err} style={{ padding: "0 18px" }}>
          {retry.error.message}
        </p>
      )}
    </div>
  );
}
