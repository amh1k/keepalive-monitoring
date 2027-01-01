import { useCallback, useEffect, useRef, useState } from "react";
import { segOf, STEPS, type Lane, type StepId } from "./round";

/** How long a step stays after its drawing has finished, so its text can be read. */
const READ_MS = 3200;
/** Steps without movement (reduced motion) get this long. */
const STILL_MS = 7000;
/** A step whose drawing never reports its end moves on after this. */
const GIVE_UP_MS = 45_000;

export type Player = {
  step: StepId;
  index: number;
  playing: boolean;
  /** The lanes show the clock's position instead of the finished round. */
  clock: boolean;
  /** Rises every time a step starts, so its drawing starts again. */
  run: number;
  play(): void;
  /** Paused in the middle of a step: its drawing stands still too. */
  held: boolean;
  pause(): void;
  /** Ends playback because the drawing is being used. */
  stop(): void;
  goTo(i: number): void;
  /** Puts the clock inside a step: `k` runs from 0 to 1. */
  scrub(i: number, k: number): void;
  /** The drawing of the current step has finished. */
  sceneDone(): void;
};

/** The stopwatch's times at the start and the end of a step, for the city that is followed. */
export function spanOf(step: StepId, lane: Lane | undefined, end: number): [number, number] {
  const i = STEPS.indexOf(step);
  if (i < STEPS.indexOf("dns") || !lane) return i < STEPS.indexOf("answers") ? [0, 0] : [end, end];
  if (i > STEPS.indexOf("answers")) return [end, end];
  if (step === "answers") return [lane.total, Math.max(end, lane.total)];
  const seg = segOf(lane, step);
  if (seg) return [seg.start, seg.start + seg.ms];
  // A step that isn't there takes no time: the clock waits where the last one ended.
  const before = lane.segs.filter((x) => STEPS.indexOf(x.step) < i).at(-1);
  const at = before ? before.start + before.ms : 0;
  return [at, at];
}

type Options = {
  first: number;
  lane: Lane | undefined;
  /** When the last city was done, on the lanes' own scale. */
  end: number;
  /** Lanes play this many times slower than real. */
  pace: number;
  still: boolean;
  /** Draws the stopwatch. Called every frame, so it must not go through React. */
  paint(ms: number): void;
  onStep(i: number): void;
};

/** Moves through the twelve steps. In each, the stopwatch runs for that step's real length times `pace`, then stands still. */
export function usePlayer(o: Options): Player {
  const [index, setIndex] = useState(o.first);
  const [playing, setPlaying] = useState(false);
  const [clock, setClock] = useState(false);
  const [run, setRun] = useState(0);
  const [held, setHeld] = useState(false);
  const k = useRef(1);
  const ready = useRef({ clock: false, scene: false, at: 0 });
  const now = useRef(o.first);
  const opts = useRef(o);
  opts.current = o;
  const step = STEPS[index]!;

  const draw = useCallback((i: number) => {
    const { lane, end, paint } = opts.current;
    const [a, b] = spanOf(STEPS[i]!, lane, end);
    paint(a + (b - a) * k.current);
  }, []);

  const enter = useCallback((i: number, from = 0) => {
    k.current = from;
    setHeld(false);
    ready.current = { clock: false, scene: false, at: 0 };
    now.current = i;
    setIndex(i);
    setRun((n) => n + 1);
    opts.current.onStep(i);
  }, []);

  const pause = useCallback(() => {
    setPlaying(false);
    setHeld(true);
  }, []);
  const stop = useCallback(() => {
    setPlaying(false);
    setHeld(false);
  }, []);
  const goTo = useCallback(
    (i: number) => {
      const to = Math.min(STEPS.length - 1, Math.max(0, i));
      setPlaying(false);
      setClock(false);
      enter(to, 1);
    },
    [enter],
  );
  const scrub = useCallback(
    (i: number, at: number) => {
      stop();
      setClock(true);
      const to = Math.min(STEPS.length - 1, Math.max(0, i));
      k.current = Math.min(1, Math.max(0, at));
      // What was finished in the step it came from says nothing about this one.
      const moved = to !== now.current;
      ready.current = { clock: false, scene: !moved && ready.current.scene, at: 0 };
      if (moved) {
        now.current = to;
        setIndex(to);
        opts.current.onStep(to);
      }
      draw(to);
    },
    [draw, stop],
  );
  const play = useCallback(() => {
    setClock(!opts.current.still);
    setPlaying(true);
    setHeld(false);
    if (held) return; // it goes on where it was paused
    // From the end it starts again; otherwise the step on screen starts from its beginning, or from where it was paused.
    if (index === STEPS.length - 1) enter(0);
    else if (k.current >= 1 || k.current === 0) enter(index);
  }, [enter, index, held]);
  const sceneDone = useCallback(() => {
    ready.current.scene = true;
  }, []);

  useEffect(() => {
    if (o.still) setClock(false);
  }, [o.still]);
  useEffect(() => {
    if (!playing) return;
    if (o.still) {
      const t = setTimeout(() => (index === STEPS.length - 1 ? setPlaying(false) : enter(index + 1, 1)), STILL_MS);
      return () => clearTimeout(t);
    }
    let raf = 0;
    let last = performance.now();
    const began = last;
    const frame = (now: number) => {
      const { lane, end, pace } = opts.current;
      const [a, b] = spanOf(STEPS[index]!, lane, end);
      const length = (b - a) * pace;
      // A tab that was in the background doesn't jump ahead.
      const dt = Math.min(now - last, 100);
      last = now;
      k.current = length === 0 ? 1 : Math.min(1, k.current + dt / length);
      draw(index);
      const r = ready.current;
      r.clock = k.current >= 1;
      if (r.clock && (r.scene || now - began > GIVE_UP_MS)) r.at ||= now;
      if (r.at && now - r.at > READ_MS) {
        if (index === STEPS.length - 1) setPlaying(false);
        else enter(index + 1);
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [playing, index, run, o.still, draw, enter]);

  return { step, index, playing, held, clock, run, play, pause, stop, goTo, scrub, sceneDone };
}
