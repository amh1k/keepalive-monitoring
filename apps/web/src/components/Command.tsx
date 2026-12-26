import { useRef, useState } from "react";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import st from "./DeployTokens.module.css";

export function useCopy() {
  const [said, setSaid] = useState("");
  const copy = async (what: string, text: string, el: HTMLElement | null) => {
    try {
      await navigator.clipboard.writeText(text);
      setSaid(`Copied the ${what}.`);
    } catch {
      // No clipboard on a page without HTTPS, or the browser refused.
      if (el) getSelection()?.selectAllChildren(el);
      setSaid(`Copying isn't available here. The ${what} is selected: copy it by hand.`);
    }
  };
  return { said, copy };
}

type Props = { intro: string; label: string; code: string; note: string; copyLabel: string; what?: string; prompt?: boolean };

/** Text to use elsewhere (a command, or with `prompt` one for an assistant), with a button that copies it. */
export function Command({ intro, label, code, note, copyLabel, what = "command", prompt = false }: Props) {
  const command = useRef<HTMLElement>(null);
  const { said, copy } = useCopy();
  return (
    <div className={cx(st.part, st.how)}>
      <p className={st.text}>{intro}</p>
      <pre tabIndex={0} aria-label={label} className={prompt ? st.wrap : undefined}>
        <code ref={command}>{code}</code>
      </pre>
      <p className={cx(s.muted, st.text)}>{note}</p>
      <div className={st.actions}>
        <button type="button" className={cx(s.btn, prompt ? s.primary : s.line, s.sm)} onClick={() => void copy(what, code, command.current)}>
          {copyLabel}
        </button>
        <span role="status" className={cx(s.muted, st.said)}>
          {said}
        </span>
      </div>
    </div>
  );
}
