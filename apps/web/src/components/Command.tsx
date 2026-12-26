import { useRef } from "react";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import st from "./DeployTokens.module.css";
import { useCopy } from "./useCopy";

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
