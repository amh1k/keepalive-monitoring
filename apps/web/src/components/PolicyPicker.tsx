import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useChannels, usePolicies, useSavePolicies } from "../api/queries";
import type { PolicyEvent } from "../api/types";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";

const EVENTS: PolicyEvent[] = ["DOWN", "RECOVERED"];

/** The monitor page's "Alerts" section: one row per channel, two switches, saved as one set. */
export function PolicyPicker({ monitorId, monitorName }: { monitorId: string; monitorName: string }) {
  const channels = useChannels();
  const policies = usePolicies(monitorId);
  const save = useSavePolicies(monitorId);
  const [picked, setPicked] = useState<Record<string, PolicyEvent[]>>({});
  const [saved, setSaved] = useState(false);

  const list = useMemo(() => (channels.data ?? []).filter((c) => !c.isDemoFeed), [channels.data]);

  useEffect(() => {
    if (policies.data) setPicked(Object.fromEntries(policies.data.map((p) => [p.channelId, p.events])));
  }, [policies.data]);

  const toggle = (channelId: string, ev: PolicyEvent) => {
    setSaved(false);
    setPicked((cur) => {
      const has = cur[channelId] ?? [];
      const next = has.includes(ev) ? has.filter((e) => e !== ev) : [...has, ev];
      return { ...cur, [channelId]: EVENTS.filter((e) => next.includes(e)) };
    });
  };

  const onSave = () => {
    const set = list
      .map((c) => ({ channelId: c.id, events: picked[c.id] ?? [] }))
      .filter((p) => p.events.length > 0);
    save.mutate(set, { onSuccess: () => setSaved(true) });
  };

  const titleId = `alerts-h-${monitorId}`;
  return (
    <section className={cx(ex.ex, s.pol)} aria-labelledby={titleId}>
      <div className={s.exHead}>
        <h2 id={titleId} className={s.t} style={{ fontSize: 14, margin: 0 }}>
          Alerts for {monitorName}
        </h2>
        <span className={s.m}>DOWN · RECOVERED</span>
      </div>
      {channels.isSuccess && list.length === 0 && (
        <p className={s.empty} style={{ margin: 0 }}>
          No channels yet. <Link to="/app/channels">Add one on the Alerts page</Link> to get told when this monitor goes down.
        </p>
      )}
      {list.map((c) => (
        <div key={c.id} className={s.pr} data-testid={`policy-${c.id}`}>
          <div>
            <b>{c.name}</b>
            <span className={s.t}>
              {c.type} · {c.target}
              {!c.verified && " · not confirmed yet"}
            </span>
          </div>
          {EVENTS.map((ev) => (
            <label key={ev} className={cx(s.tog, ev === "DOWN" && s.dn)}>
              <input type="checkbox" checked={(picked[c.id] ?? []).includes(ev)} onChange={() => toggle(c.id, ev)} />
              <span>{ev}</span>
            </label>
          ))}
        </div>
      ))}
      {list.length > 0 && (
        <div className={s.polFoot} style={{ borderTop: "1px solid var(--line)" }}>
          <button type="button" className={cx(s.btn, s.primary, s.sm)} disabled={save.isPending} onClick={onSave}>
            Save alerts
          </button>
          {saved && <span className={s.muted}>Saved.</span>}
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
