import { joinCities } from "../components/regions";
import { cx } from "../landing/motion";
import ex from "../landing/exhibit.module.css";
import s from "./Breaker.module.css";
import { BREAKS, breakOf, type BreakId, type Scenario } from "./breaks";
import type { StepId } from "./round";

type Props = {
  scenario: Scenario | null;
  codes: string[];
  city(code: string): string;
  onChange(sc: Scenario | null): void;
};

/** Across the top of a worked example: what is broken, where, and what came before it. Each can be changed. */
export function BreakBand({ scenario, codes, city, onChange }: Props) {
  if (!scenario) return null;
  const everywhere = scenario.where.length === codes.length;
  const one = everywhere ? codes.at(-1)! : scenario.where[0]!;
  return (
    <div className={s.band} role="group" aria-label="Worked example">
      <p>
        <b>Worked example: {breakOf(scenario.id)!.label.toLowerCase()}.</b> Nothing real was broken.
      </p>
      <div className={s.seg} role="group" aria-label="Where it is broken">
        <button type="button" aria-pressed={everywhere} onClick={() => onChange({ ...scenario, where: codes })}>
          In every city
        </button>
        <button type="button" aria-pressed={!everywhere} onClick={() => onChange({ ...scenario, where: [one] })}>
          Only {city(one)}
        </button>
      </div>
      <div className={s.seg} role="group" aria-label="Which round it is">
        <button type="button" aria-pressed={scenario.earlier === 0} onClick={() => onChange({ ...scenario, earlier: 0 })}>
          First such round
        </button>
        <button type="button" aria-pressed={scenario.earlier > 0} onClick={() => onChange({ ...scenario, earlier: 1 })}>
          Second in a row
        </button>
      </div>
      <button type="button" className={s.undo} onClick={() => onChange(null)}>
        Back to the real round
      </button>
    </div>
  );
}

/** Under a step: the ways to break it, and once broken, what that means and where it leads. */
export function BreakStep({ scenario, codes, city, onChange, step, go }: Props & { step: StepId; go(to: StepId): void }) {
  const here = BREAKS.filter((b) => b.step === step);
  const on = breakOf(scenario?.id ?? null);
  const start = (id: BreakId, where = scenario?.where ?? codes) => onChange({ id, where, earlier: scenario?.earlier ?? 0 });
  if (!scenario && (step === "cities" || step === "vote")) {
    const last = codes.at(-1)!;
    return (
      <div className={s.break}>
        <h3>Break it</h3>
        <div className={s.choices}>
          <button type="button" onClick={() => start("silent-port", [last])}>
            <i className={cx(ex.cell, ex.deg)} aria-hidden="true" />
            {city(last)} can't connect
          </button>
        </div>
      </div>
    );
  }
  if (here.length === 0) return null;
  const active = on?.step === step ? on : null;
  return (
    <div className={s.break}>
      <h3>Break it</h3>
      <div className={s.choices}>
        {here.map((b) => (
          <button key={b.id} type="button" aria-pressed={on?.id === b.id} onClick={() => (on?.id === b.id ? onChange(null) : start(b.id))}>
            <i className={cx(ex.cell, ex.deg)} aria-hidden="true" />
            {b.label}
          </button>
        ))}
      </div>
      {active && (
        <div className={s.result}>
          <p>{active.what}</p>
          <p>
            Keepalive records <code>{active.errorClass}</code> for {joinCities(scenario!.where.map(city))}.
          </p>
          <p className={s.small}>{active.time}</p>
          <button type="button" className={s.next} onClick={() => go("vote")}>
            See how the cities vote
          </button>
        </div>
      )}
    </div>
  );
}
