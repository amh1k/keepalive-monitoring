/** Moves the alert path from what it shows to what is true, one step at a time: rounds, incident, channels. */
import { flushSync } from "react-dom";

export type PathRound = {
  label: string;
  /** Its time, or a word for it ("waiting"). */
  time: string;
  look: "none" | "fail" | "deg" | "ok";
};
export type PathIncident = { status: "none" | "open" | "acknowledged" | "resolved"; text: string };
export type PathChannel = {
  id: string;
  name: string;
  type: string;
  /** "idle": nothing is on its way to it. */
  status: "idle" | "waiting" | "sending" | "delivered" | "failed";
  /** The status in words, with its time. */
  label: string;
  /** Why it failed or was not sent. */
  note?: string;
  /** Which message this is about: a new one travels the wire again. */
  message?: string;
  /** The message says the site is back. */
  recovered?: boolean;
};
export type PathModel = {
  /** The incident's id; another one starts the path from the beginning. */
  id: string | null;
  /** The one or two rounds that decided it. */
  rounds: PathRound[];
  incident: PathIncident;
  channels: PathChannel[];
  /** Which message the channels are about, e.g. "Down message". */
  caption?: string;
  /** The channel the acknowledgement came from. */
  ackFrom?: string;
};

type Point = [number, number];
export type Wires = { rounds: Point[][]; channels: Point[][] };

const LAND =
  "linear(0, 0.12 6%, 0.47 15%, 0.82 25%, 1.02 34%, 1.075 42%, 1.06 50%, 1.015 62%, 0.994 74%, 1)";
const MOVE = "cubic-bezier(0.65, 0, 0.35, 1)";
const COLOR: Record<PathRound["look"], string> = { none: "", fail: "var(--alert)", deg: "var(--alert)", ok: "var(--good)" };

/** Where the wires run, from the boxes as they are laid out now. On a phone the boxes are stacked. */
export function measure(box: HTMLElement): Wires {
  const b = box.getBoundingClientRect();
  const at = (e: Element) => {
    const r = e.getBoundingClientRect();
    const l = r.left - b.left;
    const t = r.top - b.top;
    return { l, t, r: l + r.width, b: t + r.height, x: l + r.width / 2, y: t + r.height / 2 };
  };
  const inc = at(box.querySelector("[data-incident]")!);
  const rounds = [...box.querySelectorAll("[data-round]")].map((e) => ({ cell: at(e.firstElementChild!), text: at(e.lastElementChild!) }));
  const stacked = rounds.length > 0 && rounds[0]!.cell.b <= inc.t;
  return {
    rounds: rounds.map(({ cell, text }) =>
      stacked
        ? [[cell.x, cell.b + 4], [cell.x, inc.t]]
        : [[Math.min(text.r, inc.l - 46) + 12, cell.y], [inc.l - 26, cell.y], [inc.l - 26, inc.y], [inc.l, inc.y]],
    ),
    channels: [...box.querySelectorAll("[data-channel]")].map(at).map((c) =>
      stacked
        ? [[inc.l + 14, inc.b], [inc.l + 14, c.y], [c.l, c.y]]
        : [[inc.r, inc.y], [inc.r + 34, inc.y], [inc.r + 34, c.y], [c.l, c.y]],
    ),
  };
}

export const roundColor = (r: PathRound | undefined) => COLOR[r?.look ?? "none"];
export const channelColor = (c: PathChannel | undefined) =>
  !c || c.status === "idle" || c.status === "waiting" ? "" : c.status === "failed" ? "var(--alert)" : c.recovered ? "var(--good)" : "var(--accent)";

const arrived = (c: PathChannel) => c.status === "delivered" || c.status === "failed";

/** The path with nothing on it yet, keeping its boxes. */
const cleared = (m: PathModel): PathModel => ({
  ...m,
  rounds: m.rounds.map((r) => ({ ...r, look: "none", time: "waiting" })),
  incident: { status: "none", text: m.incident.status === "none" ? m.incident.text : "" },
  channels: m.channels.map((c) => ({ id: c.id, name: c.name, type: c.type, status: "idle", label: "not needed" })),
});

export type Director = ReturnType<typeof createDirector>;

/**
 * `show` puts a model on the page. With motion the difference plays step by step, and a newer model that arrives
 * meanwhile is picked up after the step in progress. Without it (paused, hidden, off screen) the end state shows at once.
 */
export function createDirector(first: PathModel, show: (m: PathModel) => void) {
  let box: HTMLElement | null = null;
  let layer: HTMLElement | null = null;
  let shown = first;
  let target = first;
  let playing = false;
  let gen = 0;
  /** Where on the page the acknowledgement was pressed. */
  let pressed: Point | null = null;
  const running = new Set<Animation>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const commit = (m: PathModel) => {
    shown = m;
    // At once, so the next step measures and moves the new boxes.
    flushSync(() => show(m));
  };
  const sleep = (ms: number) =>
    new Promise<void>((done) => {
      const t = setTimeout(() => {
        timers.delete(t);
        done();
      }, ms);
      timers.add(t);
    });
  const animate = async (el: Element | null | undefined, frames: Keyframe[], options: KeyframeAnimationOptions) => {
    if (!el) return;
    const a = el.animate(frames, { fill: "backwards", ...options });
    running.add(a);
    await a.finished.catch(() => {});
    running.delete(a);
  };
  const pop = (el: Element | null | undefined) =>
    void animate(el, [{ transform: "translateY(-9px) scale(.6)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 420, easing: LAND });
  const find = (selector: string, i = 0) => box?.querySelectorAll(selector)[i];

  const runner = (color: string) => {
    const i = document.createElement("i");
    i.dataset.run = "";
    i.style.background = color;
    layer?.append(i);
    return i;
  };

  /** Sends a square down a wire, which is drawn behind it. */
  async function travel(kind: keyof Wires, i: number, color: string, duration: number, back = false) {
    const wire = box && measure(box)[kind][i];
    if (!wire) return;
    const pts = back ? [...wire].reverse() : wire;
    const steps = pts.map((p, k) => (k ? Math.hypot(p[0] - pts[k - 1]![0], p[1] - pts[k - 1]![1]) : 0));
    const length = steps.reduce((a, s) => a + s, 0);
    if (!length) return;
    let along = 0;
    const frames = pts.map((p, k) => {
      along += steps[k]!;
      return { transform: `translate(${p[0]}px, ${p[1]}px)`, offset: Math.min(1, along / length), easing: "linear" };
    });
    const square = runner(color);
    const dash = { strokeDasharray: `${length}` };
    void animate(find(`[data-wire="${kind}"]`, i), [{ ...dash, strokeDashoffset: `${back ? -length : length}` }, { ...dash, strokeDashoffset: "0" }], { duration, easing: MOVE });
    await animate(square, frames, { duration, easing: MOVE, fill: "both" });
    square.remove();
  }

  /** The press flies from the button to the incident's strip. */
  async function fly(from: Point) {
    const strip = find("[data-strip]")?.getBoundingClientRect();
    const b = box?.getBoundingClientRect();
    if (!strip || !b) return;
    const [x0, y0] = [from[0] - window.scrollX - b.left, from[1] - window.scrollY - b.top];
    const [x1, y1] = [strip.left + strip.width / 2 - b.left, strip.top + strip.height / 2 - b.top];
    const frames = Array.from({ length: 11 }, (_, i) => {
      const t = i / 10;
      const e = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
      return { transform: `translate(${x0 + (x1 - x0) * e}px, ${y0 + (y1 - y0) * e - Math.sin(Math.PI * t) * 30}px)` };
    });
    const square = runner("var(--accent)");
    await animate(square, frames, { duration: 620, fill: "both" });
    square.remove();
  }

  async function step(to: PathModel, on: () => boolean) {
    // Another incident, or none any more: from the beginning.
    if ((shown.id && to.id !== shown.id) || (to.incident.status === "none" && shown.incident.status !== "none")) commit(cleared(to));

    const turned = to.rounds.map((_, i) => i).filter((i) => to.rounds[i]!.look !== "none" && to.rounds[i]!.look !== shown.rounds[i]?.look);
    commit({
      ...shown,
      rounds: to.rounds.map((r, i) => (turned.includes(i) ? (shown.rounds[i] ?? { ...r, look: "none", time: "waiting" }) : r)),
    });
    await Promise.all(
      turned.map(async (i, n) => {
        await sleep(n * 260);
        if (!on()) return;
        commit({ ...shown, rounds: shown.rounds.map((r, k) => (k === i ? to.rounds[i]! : r)) });
        pop(find("[data-round]", i)?.firstElementChild);
        await travel("rounds", i, roundColor(to.rounds[i]), 560);
      }),
    );
    if (!on()) return;

    const was = (c: PathChannel) => shown.channels.find((p) => p.id === c.id);
    const moves = to.channels.filter((c) => {
      const p = was(c);
      return (arrived(c) || c.status === "sending") && (p?.message !== c.message || p?.status !== c.status);
    });
    const ready = to.channels.map((c): PathChannel => {
      if (!moves.includes(c)) return c;
      const p = was(c);
      return p && p.message === c.message && p.status !== "idle" ? p : { ...c, status: "waiting", label: "queued", note: undefined };
    });

    if (to.incident.status !== shown.incident.status) {
      if (to.incident.status === "acknowledged") {
        const from = to.channels.findIndex((c) => c.id === to.ackFrom);
        const button = pressed;
        pressed = null;
        if (button) await fly(button);
        else if (from >= 0) await travel("channels", from, "var(--accent)", 760, true);
        if (!on()) return;
      }
      commit({ ...to, rounds: shown.rounds, channels: ready });
      void animate(find("[data-incident]"), [{ transform: "scale(.985)" }, { transform: "none" }], { duration: 420, easing: LAND });
      if (moves.length > 0) await sleep(260);
      if (!on()) return;
    } else {
      commit({ ...to, rounds: shown.rounds, channels: ready });
    }

    const put = (c: PathChannel) => commit({ ...shown, channels: shown.channels.map((p) => (p.id === c.id ? c : p)) });
    const apart = Math.min(300, 1500 / Math.max(1, moves.length));
    await Promise.all(
      moves.map(async (c, n) => {
        const i = to.channels.indexOf(c);
        await sleep(n * apart);
        if (!on()) return;
        if (was(c)?.status !== "sending") {
          const sending: PathChannel = c.status === "sending" ? c : { ...c, status: "sending", label: "sending", note: undefined };
          put(sending);
          await travel("channels", i, channelColor(sending), 900);
          if (!on()) return;
        }
        if (!arrived(c)) return;
        put(c);
        const row = find("[data-channel]", i);
        if (c.status === "delivered") pop(row?.firstElementChild);
        else
          void animate(row, [{ transform: "none" }, { transform: "translateX(7px)" }, { transform: "translateX(-3px)" }, { transform: "none" }], { duration: 340, easing: "linear" });
      }),
    );
    if (on()) commit(to);
  }

  async function play() {
    playing = true;
    const g = gen;
    const on = () => g === gen;
    // After React's commit, which may be in progress.
    await Promise.resolve();
    while (on() && shown !== target) await step(target, on);
    if (on()) playing = false;
  }

  /** Drops everything in flight. */
  function stop() {
    gen++;
    playing = false;
    pressed = null;
    timers.forEach(clearTimeout);
    timers.clear();
    running.forEach((a) => a.cancel());
    running.clear();
    layer?.replaceChildren();
  }

  /** Shows the end state now. */
  function settle() {
    stop();
    if (shown === target) return;
    shown = target;
    show(target);
  }

  return {
    attach(boxEl: HTMLElement | null, layerEl: HTMLElement | null) {
      box = boxEl;
      layer = layerEl;
    },
    update(next: PathModel, moving: boolean) {
      target = next;
      if (!moving) settle();
      else if (!playing) void play();
    },
    /** The next acknowledgement starts here (page coordinates). */
    pressedAt(p: Point | null) {
      pressed = p;
    },
    settle,
    stop,
  };
}
