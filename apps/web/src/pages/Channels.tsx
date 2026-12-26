import { useState } from "react";
import { Link } from "react-router";
import { useAlert, useChannels, useDeleteChannel, useRetryAlert, useSendTest } from "../api/queries";
import { skipped } from "../api/skipped";
import type { Alert, Channel } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { useMe } from "../auth/session";
import s from "../components/app.module.css";
import { ChannelForm } from "../components/ChannelForm";
import { sentence } from "../components/cron";
import { DeliveryLog } from "../components/DeliveryLog";
import { LoadError, Loading } from "../components/LoadState";
import { formatDuration, StatusCell } from "../components/StatusCell";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";

const MAX_CHANNELS = 10;

/** The test alert as it moves PENDING → SENDING → DELIVERED (or FAILED, or SKIPPED). */
function TestResult({ alert, onRetry, retrying }: { alert: Alert; onRetry(): void; retrying: boolean }) {
  const skip = skipped(alert);
  if (skip) {
    return (
      <>
        <StatusCell status="SKIPPED" />
        {skip.why && <span className={s.result}>{`${sentence(skip.why)}.`}</span>}
      </>
    );
  }
  if (alert.status === "DELIVERED") {
    const took = alert.deliveredAt ? Date.parse(alert.deliveredAt) - Date.parse(alert.createdAt) : null;
    return (
      <>
        <StatusCell status="DELIVERED" />
        <span className={s.result}>{took != null ? `Delivered in ${formatDuration(took)}` : "Delivered"}</span>
      </>
    );
  }
  if (alert.status === "FAILED") {
    return (
      <>
        <StatusCell status="FAILED" />
        <span className={s.resultErr}>{alert.lastError ?? "The receiver did not accept it."}</span>
        <span>
          <button type="button" className={cx(s.btn, s.line, s.sm)} disabled={retrying} onClick={onRetry}>
            Retry
          </button>
        </span>
      </>
    );
  }
  const cells = alert.status === "PENDING" ? [ex.wait, ex.none, ex.none] : [ex.ok, ex.wait, ex.none];
  return (
    <span className={s.ackbar} style={{ gap: 8 }} role="status">
      <span className={s.pips} aria-hidden="true">
        {cells.map((c, i) => (
          <i key={i} className={cx(ex.cell, c)} />
        ))}
      </span>
      <span>{alert.status === "PENDING" ? "Queued…" : "Sending…"}</span>
    </span>
  );
}

function ChannelRow({ channel, selected, onSelect }: { channel: Channel; selected: boolean; onSelect(): void }) {
  const send = useSendTest(channel.id);
  const del = useDeleteChannel(channel.id);
  const retry = useRetryAlert();
  const [alertId, setAlertId] = useState<string | null>(null);
  const alert = useAlert(alertId);
  const running = alertId != null && (alert.data?.status === "PENDING" || alert.data?.status === "SENDING");

  const onDelete = () => {
    if (window.confirm(`Delete "${channel.name}"? Monitors stop alerting it.`)) del.mutate();
  };

  return (
    <div className={s.ch} data-testid={`channel-row-${channel.id}`} aria-current={selected || undefined}>
      <span className={s.ty}>{channel.type}</span>
      <span className={s.nm}>
        <button type="button" className={s.linkbtn} style={{ fontSize: 15, textDecoration: selected ? undefined : "none" }} onClick={onSelect}>
          <b>{channel.name}</b>
        </button>
        <span>{channel.target}</span>
      </span>
      <span className={s.resCol}>
        {!channel.verified ? (
          <>
            <StatusCell status="UNVERIFIED" />
            <span className={s.result}>
              Alerts start once the address is confirmed. To get a new link, delete this channel and add the address again.
            </span>
          </>
        ) : alert.data ? (
          <TestResult alert={alert.data} retrying={retry.isPending} onRetry={() => alertId && retry.mutate(alertId)} />
        ) : send.isPending ? (
          <span className={s.result}>Queuing…</span>
        ) : !channel.enabled ? (
          <StatusCell status="OFF" label="Off" />
        ) : null}
        {(send.error ?? retry.error ?? del.error) && (
          <span role="alert" className={s.resultErr}>
            {(send.error ?? retry.error ?? del.error)!.message}
          </span>
        )}
      </span>
      <span className={s.acts}>
        {channel.verified && (
          <button
            type="button"
            className={cx(s.btn, s.line, s.sm)}
            disabled={send.isPending || running}
            onClick={() => send.mutate(undefined, { onSuccess: (r) => setAlertId(r.alertId) })}
          >
            Send test
          </button>
        )}
        <button type="button" className={s.linkbtn} disabled={del.isPending} onClick={onDelete}>
          Delete
        </button>
      </span>
    </div>
  );
}

export function Channels() {
  const me = useMe();
  const channels = useChannels(me.data != null && !me.data.isGuest);
  const [picked, setPicked] = useState<string | null>(null);
  usePageTitle("Alert channels");

  if (me.data?.isGuest) {
    return (
      <section className={s.screen}>
        <div className={s.screenTitle}>
          <h1>Alert channels</h1>
        </div>
        <p className={s.muted}>
          <Link to="/register">Create an account</Link> to send alerts to Discord, Slack, email or a webhook.
        </p>
      </section>
    );
  }

  const list = (channels.data ?? []).filter((c) => !c.isDemoFeed);
  const current = list.find((c) => c.id === picked) ?? list[0] ?? null;
  return (
    <section className={s.screen}>
      <div className={s.screenTitle}>
        <h1>Alert channels</h1>
        <span className={cx(s.mono, s.muted)} style={{ fontSize: 13 }}>
          {list.length} of {MAX_CHANNELS}
        </span>
      </div>

      <section className={cx(ex.ex, s.chl)} aria-label="Channels">
        {channels.isPending && (
          <div className={s.inEx}>
            <Loading rows={2} />
          </div>
        )}
        {channels.isError && (
          <div className={s.inEx}>
            <LoadError what="The channels" onRetry={() => void channels.refetch()} />
          </div>
        )}
        {channels.isSuccess && list.length === 0 && (
          <p className={s.empty} style={{ margin: 0 }}>
            No channels yet. Add one below, then pick it on a monitor's page.
          </p>
        )}
        {list.map((c) => (
          <ChannelRow key={c.id} channel={c} selected={c.id === current?.id} onSelect={() => setPicked(c.id)} />
        ))}
      </section>

      <div className={s.two}>
        <section className={ex.ex} aria-label="New channel">
          <div className={s.exHead}>
            <span className={s.t}>New channel</span>
            <span className={s.m}>HTTPS only, checked on save and on send</span>
          </div>
          <ChannelForm max={MAX_CHANNELS} full={list.length >= MAX_CHANNELS} />
        </section>
        {current && (
          <section className={ex.ex} aria-label="Delivery log">
            <div className={s.exHead}>
              <span className={s.t}>Delivery log for {current.name}</span>
              <span className={s.m}>newest first</span>
            </div>
            <DeliveryLog key={current.id} channelId={current.id} channelName={current.name} />
          </section>
        )}
      </div>
    </section>
  );
}

export default Channels;
