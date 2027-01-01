import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useCityName } from "../components/regions";
import { utcWhen } from "../components/when";
import ex from "../landing/exhibit.module.css";
import { cx, useMotion } from "../landing/motion";
import type { Scenario } from "./breaks";
import { breakOf } from "./breaks";
import s from "./Follow.module.css";
import { hostOf, isTimed, lanesOf, outerOf, paceOf, stepState, STEPS, type StepId, type Subject } from "./round";
import { SCENE } from "./scenes";
import { Held } from "./scenes/scene";
import { scaleEnd, Scope } from "./Scope";
import { usePlayer } from "./usePlayer";
import { factsOf, noteOf, sentences, STEP } from "./words";

/** The name used in the drawings when the round's own target isn't known. */
const EXAMPLE_HOST = "kalive.dev";

type Props = {
  subject: Subject;
  /** What is broken, for a worked example. */
  scenario?: Scenario | null;
  step: StepId;
  region: string | null;
  /** The step or the city changed: the page puts them in its address. */
  onPlace(step: StepId, region: string): void;
  /** Above the two clocks, in the frame's header. */
  title: ReactNode;
  meta?: ReactNode;
  /** Between the header and the clocks: what this is an example of. */
  banner?: ReactNode;
  /** Under the text of a step. `go` opens another step. */
  controls?(step: StepId, go: (to: StepId) => void): ReactNode;
};

/** One round, step by step: two clocks on top, and under them the chosen step in words, numbers and a drawing. */
export function Follow({ subject, scenario = null, step: firstStep, region: wanted, onPlace, title, meta, banner, controls }: Props) {
  const city = useCityName();
  const still = useMotion().paused;
  const lanes = useMemo(() => lanesOf(subject), [subject]);
  const outer = outerOf(subject);
  const [picked, setPicked] = useState<string | null>(wanted);
  // A city that failed explains more than one that passed.
  const fallback = lanes.find((l) => l.state === "fail") ?? lanes.find((l) => l.state === "pass") ?? lanes[0];
  // Breaking one city follows that city, or its drawing would show nothing broken.
  const [shownFor, setShownFor] = useState(scenario);
  if (shownFor !== scenario) {
    setShownFor(scenario);
    if (scenario && picked !== null && !scenario.where.includes(picked)) setPicked(scenario.where[0]!);
  }
  const lane = lanes.find((l) => l.region === picked) ?? fallback;
  const region = lane?.region ?? "";
  const longest = Math.max(0, ...lanes.map((l) => Math.max(l.total, l.window ?? 0)));
  const pace = paceOf(longest);
  const end = scaleEnd(lanes);

  const lanesRef = useRef<HTMLDivElement>(null);
  const paint = useCallback((ms: number) => lanesRef.current?.style.setProperty("--at", `${(ms / end) * 100}%`), [end]);
  const [said, setSaid] = useState("");
  const place = useRef(onPlace);
  place.current = onPlace;
  const where = useRef(region);
  where.current = region;
  const stage = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const refocus = useRef(false);
  const p = usePlayer({
    first: Math.max(0, STEPS.indexOf(firstStep)),
    lane,
    end: longest,
    pace,
    still,
    paint,
    onStep: (i) => {
      refocus.current = stage.current?.contains(document.activeElement) ?? false;
      place.current(STEPS[i]!, where.current);
    },
  });
  const { step, index, playing } = p;
  // The drawing that had the focus is gone: the heading of the new step takes it, so the keys go on working.
  useLayoutEffect(() => {
    if (refocus.current && (document.activeElement === document.body || document.activeElement === null)) heading.current?.focus({ preventScroll: true });
    refocus.current = false;
  }, [index, p.run]);
  // Something else is broken now: show this step again, finished, and leave the time to read it.
  const restart = useRef(() => {});
  restart.current = () => p.goTo(index);
  const wasBroken = useRef(scenario);
  useEffect(() => {
    if (wasBroken.current === scenario) return;
    wasBroken.current = scenario;
    restart.current();
  }, [scenario]);

  const list = useMemo(() => sentences(subject, lanes, city), [subject, lanes, city]);
  const go = (i: number) => {
    const to = Math.min(STEPS.length - 1, Math.max(0, i));
    if (i !== to) return;
    p.goTo(to);
    setSaid(`Step ${to + 1} of ${STEPS.length}, ${STEP[STEPS[to]!].short}. ${list[to]!.text}`);
  };
  const root = useRef<HTMLElement>(null);
  const toggle = () => {
    if (playing) return p.pause();
    // The clocks and the drawing should both be in view while it plays.
    const top = root.current?.getBoundingClientRect().top ?? 0;
    if (top > 80 || top < -200) root.current?.scrollIntoView?.({ block: "start", behavior: still ? "auto" : "smooth" });
    p.play();
  };
  const pickCity = (code: string) => {
    setPicked(code);
    onPlace(step, code);
  };

  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const el = e.target as HTMLElement;
    // Sliders inside a drawing keep their own keys. The one that stands for the steps moves them.
    if (el.matches("input, textarea, select") && !el.matches("[data-steps]")) return;
    const to = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: STEPS.length - 1 }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      go(to);
    } else if (e.key === " " && !el.matches("button, a, summary, [role=button]")) {
      e.preventDefault();
      toggle();
    }
  };

  // Dragging along the strip moves the clock inside a step, not only from step to step.
  const drag = useRef<{ id: number; x: number; on: boolean } | null>(null);
  const onDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button === 0) drag.current = { id: e.pointerId, x: e.clientX, on: false };
  };
  const onMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (e.buttons === 0) {
      drag.current = null; // released outside the strip
      return;
    }
    if (!d.on && Math.abs(e.clientX - d.x) > 5) {
      d.on = true;
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    if (!d.on) return;
    const box = e.currentTarget.getBoundingClientRect();
    const at = Math.min(STEPS.length - 0.001, Math.max(0, ((e.clientX - box.left) / box.width) * STEPS.length));
    p.scrub(Math.floor(at), at % 1);
  };
  const swallow = useRef(false);
  const onUp = () => {
    swallow.current = drag.current?.on ?? false;
    drag.current = null;
  };

  const state = stepState(subject, step, lane);
  const skipped = state.is === "skipped";
  const facts = factsOf(subject, step, lanes, city);
  const note = noteOf(subject, step, lanes, city);
  const Scene = SCENE[step];
  const host = hostOf(subject.monitor.target) || EXAMPLE_HOST;
  const broken = breakOf(scenario?.id ?? null);
  const reached = (i: number) => stepState(subject, STEPS[i]!, lane).is;

  return (
    <section ref={root} className={cx(ex.ex, s.follow)} aria-label="The round, step by step" onKeyDown={onKey} data-kind={subject.kind} data-testid="follow">
      <div className={cx(ex.head, s.head)}>
        <span className={ex.title}>{title}</span>
        {meta && <span className={ex.meta}>{meta}</span>}
      </div>

      {banner}
      {outer && (
        <Scope
          subject={subject}
          lanes={lanes}
          outer={outer}
          step={step}
          clock={p.clock}
          pace={pace}
          region={region}
          onRegion={pickCity}
          city={city}
          lanesRef={lanesRef}
        />
      )}

      <div
        className={s.strip}
        role="group"
        aria-label="Steps"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onClickCapture={(e) => {
          if (!swallow.current) return;
          swallow.current = false;
          e.stopPropagation();
        }}
      >
        {STEPS.map((id, i) => (
          <button
            key={id}
            type="button"
            aria-current={i === index ? "step" : undefined}
            data-state={reached(i)}
            data-broken={broken?.step === id || undefined}
            data-past={i < index || undefined}
            onClick={() => go(i)}
          >
            <span className={s.num}>{i + 1}</span>
            <span className={s.name}>{STEP[id].short}</span>
          </button>
        ))}
      </div>

      {lanes.length > 1 && outer && (
        <div className={s.cities} role="group" aria-label="City to follow">
          {lanes.map((l) => (
            <button key={l.region} type="button" aria-pressed={l.region === region} onClick={() => pickCity(l.region)}>
              {city(l.region)}
            </button>
          ))}
        </div>
      )}

      <div className={s.stage} ref={stage}>
        <div className={s.say}>
          <h2 ref={heading} tabIndex={-1}>{STEP[step].title}</h2>
          <p>{STEP[step].lead}</p>
          {facts.length > 0 && !(skipped && lanes.length < 2) && (
            <dl className={s.facts} aria-label={subject.kind === "example" ? "In this example" : "Measured in this round"}>
              {facts.map((f) => (
                <div key={f.label} data-repeats={f.repeats || undefined} data-followed={(f.region === region && lanes.length > 1) || undefined}>
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {/* After the verdict the note itself says why nothing more happened. */}
          {skipped && <p className={s.skipped}>{isTimed(step) || !note ? state.why : note}</p>}
          {controls?.(step, (to) => go(STEPS.indexOf(to)))}
          {note && !skipped && <p className={s.note}>{note}</p>}
        </div>
        <div className={s.scene} data-held={p.held || undefined} onPointerDown={p.stop} onClickCapture={p.stop} onInputCapture={p.stop} role="group" aria-label={`Look inside: ${STEP[step].short}`}>
          <Held value={p.held}>
          <Scene
            key={`${step}-${p.run}-${scenario ? `${scenario.id}-${scenario.where.join()}-${scenario.earlier}` : ""}`}
            subject={subject}
            lane={lane}
            city={city}
            host={host}
            moving={!still}
            broken={broken?.step === step && scenario!.where.includes(region) ? broken.id : null}
            onDone={p.sceneDone}
          />
          </Held>
        </div>
      </div>

      <div className={s.controls} role="group" aria-label="Playback">
        <button type="button" onClick={() => go(index - 1)} aria-disabled={index === 0} aria-label="Previous step">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3h2v10H3zM13 3v10L6 8z" /></svg>
        </button>
        <button type="button" className={s.play} onClick={toggle}>
          <svg viewBox="0 0 16 16" aria-hidden="true">{playing ? <path d="M3 2h4v12H3zM9 2h4v12H9z" /> : <path d="M3 2v12l11-6z" />}</svg>
          {playing ? "Pause" : "Play"}
        </button>
        <button type="button" onClick={() => go(index + 1)} aria-disabled={index === STEPS.length - 1} aria-label="Next step">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11 3h2v10h-2zM3 3v10l7-5z" /></svg>
        </button>
        <input
          type="range"
          data-steps=""
          min={1}
          max={STEPS.length}
          step={1}
          value={index + 1}
          onChange={(e) => go(Number(e.target.value) - 1)}
          aria-label="Step"
          aria-valuetext={`Step ${index + 1} of ${STEPS.length}: ${STEP[step].short}`}
        />
        <span className={s.where} aria-hidden="true">
          <b>{index + 1}</b> of {STEPS.length} <span>{STEP[step].short}</span>
        </span>
      </div>

      <p className={ex.vh} role="status">
        {said}
      </p>
      <details className={s.list}>
        <summary>The round in 12 sentences</summary>
        <ol>
          {list.map((l) => (
            <li key={l.step}>{l.text}</li>
          ))}
        </ol>
      </details>
    </section>
  );
}

export const roundTitle = (s: Subject) => `${s.monitor.name}, ${utcWhen(s.round.scheduledAt)} UTC`;
