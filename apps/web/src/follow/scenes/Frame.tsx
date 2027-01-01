import type { ReactNode } from "react";
import s from "./scene.module.css";

type Props<T extends string> = {
  /** Views of one step, e.g. the handshake and the packet. */
  tabs?: [NoInfer<T>, string][];
  tab?: T;
  onTab?(t: NoInfer<T>): void;
  onReplay?: (() => void) | undefined;
  /** Other than "How the protocol works, not measured": a drawing of our own steps says what it is. */
  claim?: string;
  children: ReactNode;
};

/** The top line of every drawing: what kind of thing it is, its views, and a way to see it again. */
export function Frame<T extends string>({ tabs, tab, onTab, onReplay, claim = "How the protocol works, not measured", children }: Props<T>) {
  return (
    <>
      <div className={s.bar}>
        {tabs && (
          <div className={s.tabs} role="group" aria-label="What to look at">
            {tabs.map(([id, name]) => (
              <button key={id} type="button" aria-pressed={tab === id} onClick={() => onTab?.(id)}>
                {name}
              </button>
            ))}
          </div>
        )}
        <p className={s.claim}>
          {claim}
          {onReplay && (
            <>
              {". "}
              <button type="button" className={s.replay} onClick={onReplay}>
                Show again
              </button>
            </>
          )}
        </p>
      </div>
      {children}
    </>
  );
}
