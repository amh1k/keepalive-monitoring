import { useCallback, useEffect, useRef, useState } from "react";
import type { BreakId } from "../breaks";
import type { Lane, Subject } from "../round";

/** What every drawing under "look inside" gets. */
export type SceneProps = {
  subject: Subject;
  /** The city that is followed. */
  lane: Lane | undefined;
  city: (code: string) => string;
  /** The name looked up and asked for in the drawings. */
  host: string;
  /** False: show the finished drawing, and change it without movement. */
  moving: boolean;
  /** What is broken, when the worked example is shown. */
  broken: BreakId | null;
  /** Call once when the drawing has finished by itself. */
  onDone(): void;
};

/**
 * Steps through `count` parts of a drawing, one after the other. `at` is how many are finished; the part `at` is the
 * one moving now. Without movement everything is there from the start. Picking a part by hand stops the run.
 */
export function useSequence(count: number, { moving, ms = 1500, onDone }: { moving: boolean; ms?: number | ((i: number) => number); onDone(): void }) {
  const [at, setAt] = useState(moving ? 0 : count);
  const [auto, setAuto] = useState(moving);
  const done = useRef(onDone);
  done.current = onDone;
  const length = useRef(ms);
  length.current = ms;

  useEffect(() => {
    if (!moving) {
      setAt(count);
      setAuto(false);
    }
  }, [moving, count]);
  useEffect(() => {
    if (at >= count) {
      done.current();
      return;
    }
    if (!auto) return;
    const t = setTimeout(() => setAt((n) => n + 1), typeof length.current === "number" ? length.current : length.current(at));
    return () => clearTimeout(t);
  }, [at, auto, count]);

  const pick = useCallback((n: number) => {
    setAuto(false);
    setAt(n);
  }, []);
  const replay = useCallback(() => {
    setAt(0);
    setAuto(true);
  }, []);
  return { at, auto: auto && at < count, pick, replay };
}
