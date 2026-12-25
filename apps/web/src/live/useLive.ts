import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { keys } from "../api/queries";
import type { Incident, MonitorSummary, VerdictName } from "../api/types";
import type { LiveUpdate } from "../gen/keepalive/v1/events_pb";
import { verdictName, type MonitorData } from "./merge";
import { openLive, type EventSourceLike } from "./stream";

type Handlers = { onUpdate(u: LiveUpdate): void; onReady(): void };

/**
 * Keeps a live stream open for these monitors while the component is mounted. It reopens when
 * the id set changes. A session that can't be refreshed signs the user out (D28).
 * Every incident query is refetched when the verdict changes, and while it disagrees with the open incidents we know
 * of: an incident opens and resolves some rounds after the change (the monitor's thresholds).
 */
export function useLive(monitorIds: string[], handlers: Handlers, open?: (url: string) => EventSourceLike): void {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const ref = useRef(handlers);
  ref.current = handlers;
  const idKey = [...new Set(monitorIds)].sort().join(",");
  const verdicts = useRef(new Map<string, VerdictName>());

  useEffect(() => {
    if (!idKey) return;
    return openLive({
      monitorIds: idKey.split(","),
      onUpdate: (u) => {
        const now = verdictName(u.verdict);
        const before =
          verdicts.current.get(u.monitorId) ??
          qc.getQueryData<MonitorSummary[]>(keys.monitors)?.find((m) => m.id === u.monitorId)?.state?.verdict ??
          qc.getQueryData<MonitorData>(keys.monitor(u.monitorId))?.state?.verdict;
        if (now !== "UNKNOWN") {
          verdicts.current.set(u.monitorId, now);
          const known = qc.getQueryData<Incident[]>(keys.incidents({ status: "open" }));
          const stale = known !== undefined && known.some((i) => i.monitorId === u.monitorId) !== (now === "DOWN");
          if (stale || (before && before !== now)) void qc.invalidateQueries({ queryKey: keys.incidentsAll });
        }
        ref.current.onUpdate(u);
      },
      onReady: () => ref.current.onReady(),
      onSignedOut: () => {
        qc.setQueryData(keys.me, null);
        void navigate("/login");
      },
      ...(open && { open }),
    });
  }, [idKey, qc, navigate, open]);
}
