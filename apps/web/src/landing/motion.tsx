import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

/** What an animated exhibit can do: run, stop where it is, or show its still frame. */
export type ExhibitMotion = {
  start(): void;
  stop(): void;
  still(): void;
  /** Releases listeners and timers when the exhibit unmounts. */
  destroy?(): void;
};

type MotionState = { paused: boolean; toggle(): void };

const STORE_KEY = "ka-paused";
const MotionContext = createContext<MotionState>({ paused: false, toggle: () => {} });

function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function storedPause(): boolean {
  try {
    return localStorage.getItem(STORE_KEY) === "1";
  } catch {
    return false;
  }
}

/** The page-wide "Pause motion" switch. Starts paused for reduced-motion users; the choice is kept in localStorage. */
export function MotionProvider({ children }: { children: ReactNode }) {
  const [paused, setPaused] = useState(() => prefersReducedMotion() || storedPause());
  const toggle = useCallback(() => {
    setPaused((p) => {
      try {
        localStorage.setItem(STORE_KEY, p ? "0" : "1");
      } catch {
        // Private mode: the choice lasts for this page only.
      }
      return !p;
    });
  }, []);
  const value = useMemo(() => ({ paused, toggle }), [paused, toggle]);
  return <MotionContext value={value}>{children}</MotionContext>;
}

export function useMotion(): MotionState {
  return useContext(MotionContext);
}

/** A link-styled button that pauses or plays every exhibit on the page. */
export function MotionToggle({ className }: { className?: string }) {
  const { paused, toggle } = useMotion();
  return (
    <button type="button" className={className} aria-pressed={paused} onClick={toggle}>
      {paused ? "Play motion" : "Pause motion"}
    </button>
  );
}

/**
 * Runs an exhibit's animation only while it is on screen and motion is not paused.
 * `create` builds the imperative controller once the element is mounted; the still frame shows
 * on mount, whenever motion is paused, and whenever there is no IntersectionObserver.
 */
export function useExhibitMotion(ref: RefObject<HTMLElement | null>, create: (el: HTMLElement) => ExhibitMotion) {
  const { paused } = useMotion();
  const [visible, setVisible] = useState(false);
  const motion = useRef<ExhibitMotion | null>(null);
  const factory = useRef(create);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const m = factory.current(el);
    motion.current = m;
    m.still();
    return () => {
      m.stop();
      m.destroy?.();
      motion.current = null;
    };
  }, [ref]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((entries) => setVisible(entries.some((e) => e.isIntersecting)), {
      threshold: 0.12,
    });
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);

  useEffect(() => {
    const m = motion.current;
    if (!m) return;
    if (paused) {
      m.still();
      return;
    }
    if (!visible) return;
    m.start();
    return () => m.stop();
  }, [paused, visible]);
}

/** Timers and tweens that can all be cancelled at once: `clear()` drops every pending callback. */
export function makeClock() {
  let gen = 0;
  return {
    after(ms: number, fn: () => void) {
      const g = gen;
      setTimeout(() => {
        if (g === gen) fn();
      }, ms);
    },
    tween(ms: number, fn: (k: number) => void, done?: () => void) {
      const g = gen;
      const s = performance.now();
      const step = (n: number) => {
        if (g !== gen) return;
        const k = Math.min(1, Math.max(0, (n - s) / ms));
        fn(k);
        if (k < 1) requestAnimationFrame(step);
        else done?.();
      };
      requestAnimationFrame(step);
    },
    clear() {
      gen++;
    },
  };
}

export type Clock = ReturnType<typeof makeClock>;

const clockFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
export const formatClock = (d: Date = new Date()) => clockFmt.format(d);

/** Joins CSS module class names, skipping empty ones. */
export function cx(...names: (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(" ");
}
