import { useId, useState, type ReactNode } from "react";
import type { Access, ConnectQuestion } from "../api/types";
import s from "../components/app.module.css";
import { TYPE_NAMES } from "../components/hostPort";
import { cx } from "../landing/motion";
import c from "./Connect.module.css";

/** As the API has it. */
const MOST = 50;

export const ALL_READ = "Monitors with their settings and checks, incidents, alerts and deploys. It can't change anything.";

/** What the user picks. It starts at reading and all monitors for every request, whatever the app asked for. */
export function useAccessChoice() {
  const [access, setAccess] = useState<Access>("read");
  const [some, setSome] = useState(false);
  const [ticked, setTicked] = useState<string[]>([]);
  const which = some ? (ticked.length === 1 ? "1 chosen monitor" : `${ticked.length} chosen monitors`) : "all your monitors";
  return {
    access, setAccess, some, setSome, ticked, setTicked,
    monitors: some ? ticked : ("all" as const),
    button: access === "write" ? "Allow reading and changes" : "Allow reading",
    /** "Claude can now …" */
    allowed: access === "write" ? `read and change ${which}` : `read ${which}, but not change anything`,
  };
}
export type AccessPick = ReturnType<typeof useAccessChoice>;

type OptionProps = { name: string; checked: boolean; onPick: () => void; title: string; disabled?: boolean; children: ReactNode };

function Option({ name, checked, onPick, title, disabled = false, children }: OptionProps) {
  const id = useId();
  return (
    <div className={cx(c.option, checked && c.on, disabled && c.off)}>
      <input id={id} type="radio" name={name} checked={checked} disabled={disabled} onChange={onPick} aria-describedby={`${id}-text`} />
      <label htmlFor={id}>{title}</label>
      <div id={`${id}-text`} className={c.about}>
        {children}
      </div>
    </div>
  );
}

type Props = { offered: NonNullable<ConnectQuestion["choice"]>; choice: AccessPick; missing: boolean };

/** What the app may do, and with which monitors. */
export function AccessChoice({ offered, choice, missing }: Props) {
  const uid = useId();
  const { access, some, ticked } = choice;
  const none = offered.monitors.length === 0;
  return (
    <>
      <fieldset className={c.choice}>
        <legend>Access</legend>
        {offered.asksToWrite && <p className={c.note}>The app asked to make changes too. You decide: it gets what you select here.</p>}
        <Option name={`${uid}-access`} title="Read only" checked={access === "read"} onPick={() => choice.setAccess("read")}>
          {ALL_READ}
        </Option>
        <Option
          name={`${uid}-access`}
          title="Read and write"
          checked={access === "write"}
          disabled={!offered.emailConfirmed}
          onPick={() => choice.setAccess("write")}
        >
          It can also create monitors, change their settings, pause and resume them, and acknowledge incidents.
          {!offered.emailConfirmed && (
            <strong className={c.why}>
              Confirm your email address first. We mail you when an app makes a change that can hide an outage, or renames a monitor.
            </strong>
          )}
        </Option>
        <div className={c.risk} role="note" aria-label="Risk of write access">
          <b>Write access is risky</b>
          <p>
            The assistant can change or pause monitors. A mistake, or a text on a website that misleads it, could stop your alerts. Every change
            is listed in Settings, and most can be undone.
          </p>
          <p>It can never delete monitors, and never read or change alert channels, passwords, tokens, ping URLs or the headers and body of a request.</p>
        </div>
      </fieldset>

      <fieldset className={c.choice}>
        <legend>Monitors</legend>
        <Option name={`${uid}-monitors`} title="All monitors" checked={!some} onPick={() => choice.setSome(false)}>
          Also the ones you add later.
        </Option>
        <Option name={`${uid}-monitors`} title="Only the ones I choose" checked={some} disabled={none} onPick={() => choice.setSome(true)}>
          {none ? "You have no monitors yet." : "The app can't create monitors, and new ones are not added to your choice."}
        </Option>
        {some && (
          <div role="group" aria-label="Monitors the app may use" aria-describedby={cx(`${uid}-count`, missing && `${uid}-missing`)}>
            <p id={`${uid}-count`} className={c.count} role="status">
              {`${ticked.length} of ${offered.monitors.length} chosen${offered.monitors.length > MOST ? `, at most ${MOST}` : ""}`}
            </p>
            <ul className={c.monitors}>
              {offered.monitors.map((m) => {
                const on = ticked.includes(m.id);
                return (
                  <li key={m.id}>
                    <label>
                      <input
                        type="checkbox"
                        name="monitor"
                        checked={on}
                        disabled={!on && ticked.length >= MOST}
                        onChange={() => choice.setTicked(on ? ticked.filter((id) => id !== m.id) : [...ticked, m.id])}
                      />
                      <span>
                        <b>{m.name}</b>
                        <span>{m.target === null ? TYPE_NAMES[m.type] : `${TYPE_NAMES[m.type]} · ${m.target}`}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
            {missing && (
              <p id={`${uid}-missing`} role="alert" className={s.err}>
                Choose at least one monitor.
              </p>
            )}
          </div>
        )}
      </fieldset>
    </>
  );
}
