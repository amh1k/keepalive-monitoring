import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { Link } from "react-router";
import { keys, useMonitors, useRegions } from "../api/queries";
import type { MonitorSummary } from "../api/types";
import { useMe } from "../auth/session";
import { RegionChips } from "../components/RegionChips";
import { VerdictBadge } from "../components/VerdictBadge";
import type { LiveUpdate } from "../gen/keepalive/v1/events_pb";
import { applyLiveToList } from "../live/merge";
import { useLive } from "../live/useLive";
import styles from "./Dashboard.module.css";

export const GUEST_LIMIT = 3;
export const MEMBER_LIMIT = 20;

const hostOf = (target: string) => {
  try {
    return new URL(target).host;
  } catch {
    return target;
  }
};

export function Dashboard() {
  const qc = useQueryClient();
  const me = useMe();
  const monitors = useMonitors();
  const regions = useRegions();
  const list = monitors.data ?? [];
  const allRegions = (regions.data ?? []).map((r) => r.code);

  useLive(
    list.map((m) => m.id),
    {
      onUpdate: useCallback(
        (u: LiveUpdate) => qc.setQueryData<MonitorSummary[]>(keys.monitors, (old) => (old ? applyLiveToList(old, u) : old)),
        [qc],
      ),
      onReady: useCallback(() => void qc.invalidateQueries({ queryKey: keys.monitors, exact: true }), [qc]),
    },
  );

  const isGuest = me.data?.isGuest ?? false;
  const limit = isGuest ? GUEST_LIMIT : MEMBER_LIMIT;
  const atLimit = list.length >= limit;

  return (
    <section className={styles.page}>
      <div className={styles.head}>
        <h1>Monitors</h1>
        {atLimit ? (
          <span className={styles.addWrap}>
            <button type="button" className={styles.add} disabled aria-describedby="limit-note">
              Add monitor
            </button>
            <span id="limit-note" className={styles.note}>
              {isGuest
                ? `Guest accounts can have ${GUEST_LIMIT} monitors. Save your monitors to an account to add up to ${MEMBER_LIMIT}.`
                : `An account can have at most ${MEMBER_LIMIT} monitors.`}
            </span>
          </span>
        ) : (
          <Link to="/app/monitors/new" className={styles.add}>
            Add monitor
          </Link>
        )}
      </div>

      {monitors.isPending && <p role="status">Loading…</p>}
      {monitors.isError && (
        <p role="alert">
          The monitors could not be loaded.{" "}
          <button type="button" onClick={() => void monitors.refetch()}>
            Try again
          </button>
        </p>
      )}
      {monitors.isSuccess && list.length === 0 && (
        <p className={styles.empty}>No monitors yet. Add one to see it checked from every region.</p>
      )}

      <ul className={styles.list}>
        {list.map((m) => (
          <li key={m.id} className={styles.row} data-testid={`monitor-row-${m.id}`}>
            <div className={styles.title}>
              <Link to={`/app/monitors/${m.id}`} className={styles.name}>
                {m.name}
              </Link>
              <span className={styles.host}>{hostOf(m.target)}</span>
            </div>
            <div className={styles.status}>
              {m.pausedAt && <span className={styles.paused}>Paused</span>}
              <VerdictBadge verdict={m.state?.verdict} />
            </div>
            <div className={styles.chips}>
              <RegionChips
                regions={m.state && Object.keys(m.state.regionStatus).length > 0 ? [] : allRegions}
                status={m.state?.regionStatus}
              />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default Dashboard;
