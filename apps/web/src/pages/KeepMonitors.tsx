import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { api, type ApiError } from "../api/client";
import { keys } from "../api/queries";
import type { User } from "../api/types";
import { useMe } from "../auth/session";
import s from "../components/app.module.css";
import { cx } from "../landing/motion";
import k from "./KeepMonitors.module.css";

/**
 * /app/keep-monitors: once, after signing in as a guest whose monitors don't all fit (guest-to-account design).
 * The guest's monitors wait on the server until this is answered.
 */
export function KeepMonitors() {
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [picked, setPicked] = useState<string[]>([]);
  const save = useMutation<{ user: User }, ApiError, string[]>({
    mutationFn: (keep) => api<{ user: User }>("/api/v2/auth/merge", { method: "POST", json: { keep } }),
    onSuccess: async ({ user }) => {
      qc.setQueryData(keys.me, user);
      await qc.invalidateQueries({ queryKey: ["monitors"] });
      await navigate("/app", { replace: true });
    },
  });
  const merge = me.data?.pendingMerge;
  if (!merge) return <Navigate to="/app" replace />;
  const { room, monitors } = merge;
  const over = picked.length > room;
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const deleting = monitors.length - picked.length;

  return (
    <section className={k.page}>
      <span className={s.kicker}>Guest monitors</span>
      <h1>Bring your guest monitors</h1>
      <p className={k.lead}>
        Your account has room for {room} more. Pick the guest monitors to keep; the rest will be deleted.
      </p>
      <ul className={k.list}>
        {monitors.map((m) => (
          <li key={m.id}>
            <label className={cx(k.row, picked.includes(m.id) && k.on)}>
              <input type="checkbox" checked={picked.includes(m.id)} onChange={() => toggle(m.id)} />
              <span className={k.name}>{m.name}</span>
              <span className={k.target}>{m.target ?? m.type}</span>
            </label>
          </li>
        ))}
      </ul>
      <p className={cx(k.count, over && k.over)} aria-live="polite">
        {picked.length} picked, room for {room}.
      </p>
      <div>
        <button
          type="button"
          className={cx(s.btn, s.primary)}
          disabled={over || save.isPending}
          onClick={() => save.mutate(picked)}
        >
          {picked.length === 0 ? `Delete all ${monitors.length}` : `Keep ${picked.length}, delete ${deleting}`}
        </button>
      </div>
      {save.error && (
        <p role="alert" className={s.err}>
          {save.error.message}
        </p>
      )}
    </section>
  );
}

export default KeepMonitors;
