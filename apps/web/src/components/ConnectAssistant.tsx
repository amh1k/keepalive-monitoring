import { useRef, useState } from "react";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";
import { ASSISTANTS, setupPrompt, type Assistant, type Step } from "./assistants";
import { Command, useCopy } from "./Command";
import st from "./DeployTokens.module.css";

function StepItem({ step, name }: { step: Step; name: string }) {
  const code = useRef<HTMLElement>(null);
  const { said, copy } = useCopy();
  return (
    <li>
      <p className={st.text}>{step.text}</p>
      {step.code !== undefined && (
        <>
          <pre tabIndex={0} aria-label={`${name}: ${step.text}`}>
            <code ref={code}>{step.code}</code>
          </pre>
          <div className={st.actions}>
            <button type="button" className={s.linkbtn} aria-label={`Copy. ${step.text}`} onClick={() => void copy("text", step.code!, code.current)}>
              Copy
            </button>
            <span role="status" className={cx(s.muted, st.said)}>
              {said}
            </span>
          </div>
        </>
      )}
    </li>
  );
}

/** The steps by hand, for one assistant at a time. */
function ByHand({ assistants }: { assistants: Assistant[] }) {
  const [id, setId] = useState(assistants[0]!.id);
  const picked = assistants.find((a) => a.id === id) ?? assistants[0]!;
  return (
    <div className={cx(st.part, st.how)}>
      <p className={st.text}>Or do it by hand. The steps differ:</p>
      <div className={s.seg} role="group" aria-label="Your assistant">
        {assistants.map((a) => (
          <button key={a.id} type="button" aria-pressed={a.id === picked.id} onClick={() => setId(a.id)}>
            {a.name}
          </button>
        ))}
      </div>
      {/* A new key: what one assistant's buttons said isn't about the next one. */}
      <ol key={picked.id} className={st.steps} aria-label={`Steps for ${picked.id === "other" ? "any other assistant" : picked.name}`}>
        {picked.steps.map((step) => (
          <StepItem key={step.text} step={step} name={picked.name} />
        ))}
      </ol>
    </div>
  );
}

/** How to connect a coding assistant: a prompt that it can follow itself, and the steps by hand. */
export function ConnectAssistant() {
  const assistants = ASSISTANTS.filter((a) => !a.needsRegistration || features.mcpRegistration);
  return (
    <section className={ex.ex} aria-labelledby="assistant-h">
      <div className={s.exHead}>
        <h2 id="assistant-h" className={st.heading}>
          Connect an assistant
        </h2>
        <span className={s.m}>{features.mcpWrite ? "you choose what it may do" : "it can read, not change"}</span>
      </div>
      <Command
        intro={`Paste this into your coding assistant. It adds Keepalive and opens a page here, where you ${
          features.mcpWrite ? "choose between reading and making changes, and press Allow" : "press Allow"
        }.`}
        label="Setup prompt for your assistant"
        code={setupPrompt(assistants, features.mcpWrite)}
        copyLabel="Copy setup prompt"
        what="setup prompt"
        prompt
        note="What an assistant reads goes to the company that runs it."
      />
      <ByHand assistants={assistants} />
    </section>
  );
}
