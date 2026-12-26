import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { refreshSession } from "../api/client";
import { keys } from "../api/queries";
import s from "../components/app.module.css";
import { cx } from "../landing/motion";
import { fetchMe } from "./session";

/** For someone who confirmed the address in another browser: this one still has a guest's session until it is renewed. */
export function Recheck({ onMember }: { onMember?: () => void }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const look = async () => {
    setBusy(true);
    setSaid("");
    try {
      await refreshSession();
      const me = await fetchMe();
      if (me?.isGuest) setSaid("Your email isn't confirmed yet. Open the link we sent you.");
      qc.setQueryData(keys.me, me);
      if (!me?.isGuest) onMember?.();
    } catch {
      setSaid("Keepalive didn't answer. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <button type="button" className={cx(s.btn, s.line)} disabled={busy} onClick={() => void look()}>
        I confirmed my email
      </button>
      <p role="status" className={s.muted}>
        {said}
      </p>
    </div>
  );
}
