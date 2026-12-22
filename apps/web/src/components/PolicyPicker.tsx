import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useChannels, usePolicies, useSavePolicies } from "../api/queries";
import type { PolicyEvent } from "../api/types";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import styles from "./components.module.css";
import { Loading, LoadError } from "./LoadState";

const EVENTS: PolicyEvent[] = ["DOWN", "RECOVERED", "CERT_EXPIRY"];
const WHEN: Record<PolicyEvent, string> = { DOWN: "When it goes down", RECOVERED: "When it is back", CERT_EXPIRY: "Certificate expiring" };
const WHEN_CRON: Record<PolicyEvent, string> = { ...WHEN, DOWN: "When a run is missed or fails", RECOVERED: "When it succeeds again" };
const TYPE: Record<string, string> = { WEBHOOK: "Webhook", DISCORD: "Discord", SLACK: "Slack", EMAIL: "Email" };

type Props = {
  monitorId: string;
  monitorName: string;
  cron?: boolean;
  /** False when no check of this monitor ever sees a certificate. */
  certificate?: boolean;
};

/** The monitor page's "Alerts" section: one row per channel, a switch per event, saved as one set. */
export function PolicyPicker({ monitorId, monitorName, cron = false, certificate = !cron }: Props) {
  const channels = useChannels();
  const policies = usePolicies(monitorId);
  const save = useSavePolicies(monitorId);
  const [picked, setPicked] = useState<Record<string, PolicyEvent[]>>({});
  const [saved, setSaved] = useState(false);

  const shown = EVENTS.filter((e) => e !== "CERT_EXPIRY" || (features.certificates && certificate));
  const list = useMemo(() => (channels.data ?? []).filter((c) => !c.isDemoFeed), [channels.data]);

  useEffect(() => {
    if (policies.data) setPicked(Object.fromEntries(policies.data.map((p) => [p.channelId, p.events])));
  }, [policies.data]);

  const toggle = (channelId: string, ev: PolicyEvent) => {
    setSaved(false);
    setPicked((cur) => {
      // The first tick on a channel without a policy turns everything on.
      if (!cur[channelId] && features.certificates) return { ...cur, [channelId]: shown };
      const has = cur[channelId] ?? [];
      const next = has.includes(ev) ? has.filter((e) => e !== ev) : [...has, ev];
      // A hidden event is kept, but it can't be all that is left: nobody could see or remove it.
      const seen = shown.some((e) => next.includes(e));
      return { ...cur, [channelId]: seen ? EVENTS.filter((e) => next.includes(e)) : [] };
    });
  };

  const onSave = () => {
    const set = list
      .map((c) => ({ channelId: c.id, events: picked[c.id] ?? [] }))
      .filter((p) => p.events.length > 0);
    save.mutate(set, { onSuccess: () => setSaved(true) });
  };

  const titleId = `alerts-h-${monitorId}`;
  // Saving replaces the whole set, so nothing can be picked until the current one is known.
  const ready = channels.data && policies.data;
  const failed = !ready && (channels.isError || policies.isError);
  const retry = () => {
    if (!channels.data) void channels.refetch();
    if (!policies.data) void policies.refetch();
  };
  return (
    <section className={ex.ex} aria-labelledby={titleId}>
      <div className={styles.head}>
        <h2 id={titleId}>Alerts for {monitorName}</h2>
      </div>
      {!ready && (
        <div className={failed ? styles.failed : styles.loading}>
          {failed ? <LoadError what="The alert settings" onRetry={retry} /> : <Loading rows={2} />}
        </div>
      )}
      {ready && list.length === 0 && (
        <p className={styles.empty}>
          No channels yet. <Link to="/app/channels">Add one on the Alerts page</Link> to be alerted when {cron ? "a run is missed or fails" : "this monitor goes down"}.
        </p>
      )}
      {ready &&
        list.map((c) => (
          <div key={c.id} className={styles.policy} role="group" aria-label={c.name} data-testid={`policy-${c.id}`}>
            <div className={styles.who}>
              <b>{c.name}</b>
              <span>
                {TYPE[c.type] ?? c.type}, {c.target}
              </span>
              {!c.verified && <span>Not confirmed yet</span>}
            </div>
            <div className={styles.picks}>
              {shown.map((ev) => (
                <label key={ev} className={cx(s.tog, styles.pick, ev === "DOWN" && s.dn)}>
                  <input type="checkbox" checked={(picked[c.id] ?? []).includes(ev)} onChange={() => toggle(c.id, ev)} />
                  <span>{(cron ? WHEN_CRON : WHEN)[ev]}</span>
                </label>
              ))}
            </div>
          </div>
        ))}
      {ready && list.length > 0 && (
        <div className={styles.foot}>
          <button type="button" className={cx(s.btn, s.primary, s.sm)} disabled={save.isPending} onClick={onSave}>
            Save alerts
          </button>
          <span role="status" className={s.muted}>
            {saved && "Saved."}
          </span>
          {save.error && (
            <span role="alert" className={s.err}>
              {save.error.message}
            </span>
          )}
          {list.some((c) => !c.verified) && <span className={s.muted}>Email alerts start once the address is confirmed.</span>}
        </div>
      )}
    </section>
  );
}
