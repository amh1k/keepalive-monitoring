import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { keys } from "../api/queries";
import type { LiveUpdate } from "../gen/keepalive/v1/events_pb";
import { openLive, type EventSourceLike } from "./stream";

type Handlers = { onUpdate(u: LiveUpdate): void; onReady(): void };

/**
 * Keeps a live stream open for these monitors while the component is mounted. It reopens when
 * the id set changes. A session that can't be refreshed signs the user out (D28).
 */
export function useLive(monitorIds: string[], handlers: Handlers, open?: (url: string) => EventSourceLike): void {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const ref = useRef(handlers);
  ref.current = handlers;
  const idKey = [...new Set(monitorIds)].sort().join(",");

  useEffect(() => {
    if (!idKey) return;
    return openLive({
      monitorIds: idKey.split(","),
      onUpdate: (u) => ref.current.onUpdate(u),
      onReady: () => ref.current.onReady(),
      onSignedOut: () => {
        qc.setQueryData(keys.me, null);
        void navigate("/login");
      },
      ...(open && { open }),
    });
  }, [idKey, qc, navigate, open]);
}
