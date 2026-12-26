import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { api, type ApiError } from "../api/client";
import { keys } from "../api/queries";
import type { User } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { CONNECT_PATH, keptRequest } from "../auth/connectRequest";
import { useMe } from "../auth/session";
import s from "../components/app.module.css";
import { cx } from "../landing/motion";
import ex from "../landing/exhibit.module.css";
import a from "./Auth.module.css";
import k from "./KeepMonitors.module.css";

const after = () => (keptRequest() ? CONNECT_PATH : "/app");

/**
 * /app/keep-monitors: once, after signing in as a guest whose monitors don't all fit (guest-to-account design).
 * The guest's monitors wait on the server until this is answered.
 */
export function KeepMonitors() {
  usePageTitle("Bring your guest monitors");
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [picked, setPicked] = useState<string[]>([]);
  // Deleting every guest monitor is the one choice that loses everything: it takes a second press.
  const [sure, setSure] = useState(false);
  const save = useMutation<{ user: User }, ApiError, string[]>({
    mutationFn: (keep) =>
      api<{ user: User }>("/api/v2/auth/merge", {
        method: "POST",
        json: { keep },
      }),
    onSuccess: async ({ user }) => {
      qc.setQueryData(keys.me, user);
      await qc.invalidateQueries({ queryKey: ["monitors"] });
      // An app may be waiting for an answer (auth/connectRequest.ts).
      await navigate(after(), { replace: true });
    },
  });
  const merge = me.data?.pendingMerge;
  if (!merge) return <Navigate to={after()} replace />;
  const { room, cronRoom, monitors } = merge;
  const crons = monitors.filter((m) => m.type === "HEARTBEAT").map((m) => m.id);
  const pickedCrons = crons.filter((id) => picked.includes(id)).length;
  // Said only when it can matter; an older API doesn't say it at all.
  const showCrons = cronRoom !== undefined && crons.length > 0;
  const over = picked.length > room || (cronRoom !== undefined && pickedCrons > cronRoom);
  const toggle = (id: string) => {
    setSure(false);
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  };
  const deleting = monitors.length - picked.length;
  const none = picked.length === 0;
  const label = none
    ? sure
      ? `Yes, delete all ${monitors.length}`
      : `Delete all ${monitors.length}`
    : `Keep ${picked.length}, delete ${deleting}`;
  const submit = () => (none && !sure ? setSure(true) : save.mutate(picked));

  return (
    <section className={cx(a.page, k.page)}>
      <h1>Bring your guest monitors</h1>
      <div className={cx(ex.ex, a.panel)}>
        <p className={k.lead}>
          Your account has room for {room} more{showCrons && `, and ${cronRoom} of them can be cron jobs`}. Pick the guest monitors to
          keep; the rest will be deleted.
        </p>
        <ul className={k.list}>
          {monitors.map((m) => (
            <li key={m.id}>
              <label className={cx(k.row, picked.includes(m.id) && k.on)}>
                <input
                  type="checkbox"
                  checked={picked.includes(m.id)}
                  onChange={() => toggle(m.id)}
                />
                <span className={k.name}>{m.name}</span>
                <span className={k.target}>{m.target ?? (m.type === "HEARTBEAT" ? "Cron job" : m.type)}</span>
              </label>
            </li>
          ))}
        </ul>
        <p className={cx(k.count, over && k.over)} aria-live="polite">
          {picked.length} picked, room for {room}.
          {showCrons && ` ${pickedCrons} ${pickedCrons === 1 ? "cron job" : "cron jobs"} picked, room for ${cronRoom}.`}
        </p>
        <div>
          <button
            type="button"
            className={cx(s.btn, none ? s.line : s.primary)}
            disabled={over || save.isPending}
            onClick={submit}
          >
            {label}
          </button>
        </div>
        {save.error && (
          <p role="alert" className={s.err}>
            {save.error.message}
          </p>
        )}
      </div>
    </section>
  );
}

export default KeepMonitors;
