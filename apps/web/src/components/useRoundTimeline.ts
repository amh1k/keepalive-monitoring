import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keys } from "../api/queries";
import type { CheckPoint, LatestResult, MonitorDetail, RoundRow } from "../api/types";
import { isIpTarget, isPortType } from "./hostPort";
import { buildRounds, checkMinutes, MAX_ROUNDS, SETTLE_MS, type Round } from "./rounds";

/** Full results this page has seen, so an earlier round keeps its status code and detail after the next one lands. */
function useSeenResults(latest: LatestResult[]): LatestResult[] {
  const [seen, setSeen] = useState({ from: latest, all: latest });
  if (seen.from === latest) return seen.all;
  const byKey = new Map([...seen.all, ...latest].map((l) => [`${l.region}|${l.scheduledAt}`, l]));
  const all = [...byKey.values()].slice(-MAX_ROUNDS * 3);
  setSeen({ from: latest, all });
  return all;
}

/**
 * The live stream carries answers, not closed rounds. So the rounds are read again when an open round has every
 * answer, and when its deadline has passed. Returns which rounds are still open.
 */
function useOpenRounds(monitorId: string, rounds: Round[], loaded: boolean): (r: Round) => boolean {
  const qc = useQueryClient();
  const [gaveUp, setGaveUp] = useState(0);
  const newest = rounds.at(-1);
  const isOpen = useCallback(
    (r: Round) => !r.row && r.t > gaveUp && (r.t === newest?.t || Date.now() - r.t < SETTLE_MS),
    [gaveUp, newest?.t],
  );
  const waiting = rounds.filter(isOpen);
  // Before the closed rounds are loaded, every round looks open.
  const complete = !loaded ? "" : waiting.filter((r) => r.expected.every((c) => r.answers[c])).map((r) => r.t).join();
  const last = waiting.at(-1)?.t;

  const reload = useCallback(() => void qc.invalidateQueries({ queryKey: keys.rounds(monitorId) }), [qc, monitorId]);
  useEffect(() => {
    if (!complete) return;
    // Once more in case the first read came before the round was stored.
    const timers = [200, 4000].map((after) => setTimeout(reload, after));
    return () => timers.forEach(clearTimeout);
  }, [complete, reload]);
  useEffect(() => {
    if (last === undefined) return;
    const timer = setTimeout(() => {
      setGaveUp(last);
      reload();
    }, Math.max(5000, last + SETTLE_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [last, reload]);
  return isOpen;
}

/** A round the user went back to, with the rounds around it as they were, so nothing moves while they read. */
type Pin = { t: number; view: Round[]; from: Round[] };

/** Pinned rounds still learn what arrives late (an answer, the verdict), but no round is added or dropped. */
function refresh(view: Round[], all: Round[]): Round[] {
  const now = new Map(all.map((r) => [r.t, r]));
  return view.map((r) => {
    const fresh = now.get(r.t);
    return fresh && Object.keys(fresh.answers).length >= Object.keys(r.answers).length
      ? { ...fresh, row: fresh.row ?? r.row, gapBefore: r.gapBefore }
      : r;
  });
}

type Input = {
  monitor: MonitorDetail;
  checks: CheckPoint[] | undefined;
  /** When the checks were last loaded or added to (ms). */
  checksAt: number;
  rows: RoundRow[] | undefined;
  /** How many rounds fit side by side. */
  fit: number;
};

/** The rounds on the time line, and which one is being looked at: the newest one, until the user picks another. */
export function useRoundTimeline({ monitor: m, checks, checksAt, rows, fit }: Input) {
  const latest = useSeenResults(m.latest);
  const windowMs = checkMinutes(m.intervalS) * 60_000;
  const noDns = isPortType(m.type) && isIpTarget(m.target ?? "");
  const all = useMemo(
    () =>
      buildRounds({
        checks: checks ?? [],
        latest,
        rows: rows ?? [],
        regions: m.regions,
        intervalS: m.intervalS,
        since: (checksAt || Date.now()) - windowMs,
        noDns,
      }),
    [checks, checksAt, latest, rows, m.regions, m.intervalS, windowMs, noDns],
  );
  const isOpen = useOpenRounds(m.id, all, rows !== undefined);
  // Nothing ran lately (a long pause): the last results are still worth showing, without a line.
  const lastEver = useMemo(
    () =>
      all.length > 0
        ? null
        : (buildRounds({ checks: [], latest, rows: rows ?? [], regions: m.regions, intervalS: m.intervalS, since: 0, noDns }).at(-1) ?? null),
    [all, latest, rows, m.regions, m.intervalS, noDns],
  );

  const [pin, setPin] = useState<Pin | null>(null);
  let pinned = pin;
  if (pin && pin.from !== all) {
    pinned = { ...pin, from: all, view: refresh(pin.view, all) };
    setPin(pinned);
  }

  const slots = Math.min(fit, Math.max(12, Math.ceil(windowMs / 1000 / m.intervalS)));
  const live = all.slice(-slots);
  let view = live;
  if (pinned) {
    const at = pinned.view.findIndex((r) => r.t === pinned.t);
    const from = Math.min(at, Math.max(0, pinned.view.length - slots));
    view = pinned.view.slice(from, from + slots);
  }
  const index = pinned ? view.findIndex((r) => r.t === pinned.t) : view.length - 1;
  const newest = pinned?.view.at(-1)?.t ?? 0;

  /** Goes to a round by its time. The newest one means following again. */
  const goTo = (t: number) => {
    const home = view.some((r) => r.t === t) ? view : live.some((r) => r.t === t) ? live : null;
    if (!home) return;
    if (t === home.at(-1)?.t) setPin(null);
    else setPin({ t, view: home, from: all });
  };

  return {
    view,
    slots,
    index,
    round: view[index] ?? lastEver,
    /** The verdict of the round before it. */
    before: view.slice(0, Math.max(0, index)).findLast((r) => r.row?.verdict)?.row?.verdict ?? null,
    following: pinned === null,
    /** Rounds that arrived since the user went back. */
    missed: pinned ? all.filter((r) => r.t > newest).length : 0,
    isOpen,
    goTo,
    follow: () => setPin(null),
    has: (t: number) => view.some((r) => r.t === t) || live.some((r) => r.t === t),
  };
}

/** Measures how many bars fit in an element, and again when its size changes. */
export function useFit(): [(el: HTMLElement | null) => void, number] {
  const [fit, setFit] = useState(60);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0) setFit(Math.max(12, Math.min(MAX_ROUNDS, Math.floor((el.clientWidth + 2) / MIN_PITCH))));
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    observer.current = new ResizeObserver(measure);
    observer.current.observe(el);
  }, []);
  return [ref, fit];
}

/** The narrowest a bar and its gap may get, in px. */
const MIN_PITCH = 8;
