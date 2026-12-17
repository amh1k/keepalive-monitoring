import { AXIS, REGIONS, TARGET, type Place, type RegionId, type Scenario } from "./heroData";
import { LAND } from "./land";
import { cx } from "./motion";
import s from "./WorldMap.module.css";

const LAT_TOP = 76;
const LAT_BOT = -48;
const LON_W = -180;
const LON_E = 180;
const STEP = 2.6;

const inPoly = (x: number, y: number, poly: [number, number][]) => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

let landCells: [number, number][] | null = null;
/** The centre of every 2.6° square that falls on land, computed once. */
function getLandCells() {
  if (!landCells) {
    landCells = [];
    for (let lat = LAT_TOP; lat >= LAT_BOT; lat -= STEP)
      for (let lon = LON_W; lon < LON_E; lon += STEP) if (LAND.some((p) => inPoly(lon, lat, p))) landCells.push([lon, lat]);
  }
  return landCells;
}

/** Sine of the sun's altitude at a place and time: above zero is daylight. */
function sunAlt(lon: number, lat: number, d: Date) {
  const doy = (d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 0)) / 864e5;
  const decl = (-23.44 * Math.cos((2 * Math.PI * (doy + 10)) / 365) * Math.PI) / 180;
  const ha = (((d.getUTCHours() + d.getUTCMinutes() / 60 - 12) * 15 + lon) * Math.PI) / 180;
  const phi = (lat * Math.PI) / 180;
  return Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(ha);
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.trim().slice(i, i + 2), 16));
const left = (p: Place) => ((p.lon - LON_W) / (LON_E - LON_W)) * 100;
const top = (p: Place) => ((LAT_TOP - p.lat) / (LAT_TOP - LAT_BOT)) * 100;

type Pt = { x: number; y: number };
const bez = (a: Pt, c: Pt, b: Pt, t: number): Pt => {
  const u = 1 - t;
  return { x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y };
};
const ctrl = (a: Pt, b: Pt): Pt => {
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - d * 0.28 };
};

/** The dotted world map, lit by the real time of day, with a pin per city and one for the target. */
export function WorldMap() {
  return (
    <div className={s.map} aria-hidden="true">
      <div className={s.mapIn} data-map>
        <canvas data-cells />
        <canvas data-fx />
        {REGIONS.map((r) => (
          <div
            key={r.id}
            className={cx(s.pin, r.side === "l" && s.l, r.flipSm && s.flipSm)}
            style={{ left: `${left(r)}%`, top: `${top(r)}%` }}
            data-pin={r.id}
          >
            <span className={s.ring} />
            <div className={s.sq} />
            <div className={s.lab}>
              {r.name}
              <small />
            </div>
          </div>
        ))}
        <div className={cx(s.pin, s.target)} style={{ left: `${left(TARGET)}%`, top: `${top(TARGET)}%` }} data-pin="TGT">
          <div className={s.sq} />
          <div className={s.lab}>
            {TARGET.name}
            <small>shop.example.com</small>
          </div>
        </div>
      </div>
      <div className={s.cap}>
        <div className={s.wrap}>Lit by the real time of day. Each square is one city's check travelling to the server.</div>
      </div>
    </div>
  );
}

export type PinState = "ok" | "bad" | null;

export type MapDriver = {
  /** Draws the checks of a round at time `t` (ms on the axis); `doneAt` holds when each city finished, in elapsed ms. */
  frame(scen: Scenario, t: number, elapsed: number, doneAt: Partial<Record<RegionId, number>>): void;
  pin(id: RegionId, state: PinState): void;
  targetError(on: boolean): void;
  ping(): void;
  destroy(): void;
};

/** Sizes the canvases, keeps the day/night shading and local clocks current, and draws the travelling checks. */
export function createMapDriver(root: HTMLElement, onResize: () => void): MapDriver {
  const cellsCv = root.querySelector<HTMLCanvasElement>("[data-cells]")!;
  const fxCv = root.querySelector<HTMLCanvasElement>("[data-fx]")!;
  const fx = fxCv.getContext("2d");
  const pins = new Map<string, HTMLElement>();
  root.querySelectorAll<HTMLElement>("[data-pin]").forEach((p) => pins.set(p.dataset.pin!, p));
  const color = (name: string) => getComputedStyle(root).getPropertyValue(`--${name}`).trim() || "#888888";
  let W = 0;
  let H = 0;
  const proj = (p: Place): Pt => ({ x: ((p.lon - LON_W) / (LON_E - LON_W)) * W, y: ((LAT_TOP - p.lat) / (LAT_TOP - LAT_BOT)) * H });

  function drawCells() {
    const ctx = cellsCv.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    const now = new Date();
    const n = rgb(color("map-night"));
    const d = rgb(color("day"));
    const size = Math.max(1.5, (W / (LON_E - LON_W)) * STEP * 0.56);
    for (const [lon, lat] of getLandCells()) {
      const t = Math.max(0, Math.min(1, (sunAlt(lon, lat, now) + 0.1) / 0.28));
      const c = n.map((v, i) => Math.round(v + (d[i] - v) * t * 0.62));
      ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
      const p = proj({ name: "", lon, lat });
      ctx.fillRect(Math.round(p.x - size / 2), Math.round(p.y - size / 2), Math.round(size), Math.round(size));
    }
  }

  function size() {
    const r = root.getBoundingClientRect();
    W = r.width;
    H = r.height;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const cv of [cellsCv, fxCv]) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
      cv.getContext("2d")?.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    drawCells();
  }

  const tzFmt = new Map(
    REGIONS.map((r) => [r.id, new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: r.tz })]),
  );
  function clocks() {
    for (const r of REGIONS) {
      const small = pins.get(r.id)?.querySelector("small");
      if (small) small.textContent = `${tzFmt.get(r.id)!.format(new Date())} local`;
    }
  }

  function arc(ctx: CanvasRenderingContext2D, a: Pt, c: Pt, b: Pt, from: number, to: number) {
    ctx.beginPath();
    const n = 48;
    for (let i = 0; i <= n; i++) {
      const p = bez(a, c, b, from + ((to - from) * i) / n);
      if (i) ctx.lineTo(p.x, p.y);
      else ctx.moveTo(p.x, p.y);
    }
  }

  size();
  clocks();
  const minute = setInterval(() => {
    clocks();
    drawCells();
  }, 60_000);
  let rz = 0;
  let lastW = W;
  const resized = () => {
    clearTimeout(rz);
    rz = window.setTimeout(() => {
      if (root.getBoundingClientRect().width === lastW) return;
      size();
      lastW = W;
      onResize();
    }, 120);
  };
  window.addEventListener("resize", resized);
  // Web fonts can shift the layout after the first paint.
  void document.fonts?.ready.then(() => {
    size();
    onResize();
  });

  return {
    frame(scen, t, elapsed, doneAt) {
      if (!fx) return;
      const P = { line2: color("line-2"), alert: color("alert"), day: color("day") };
      fx.clearRect(0, 0, W, H);
      const tp = proj(TARGET);
      for (const r of REGIONS) {
        const l = scen.lanes[r.id];
        const a = proj(r);
        const c = ctrl(a, tp);
        fx.setLineDash([2, 5]);
        fx.strokeStyle = P.line2;
        fx.lineWidth = 1;
        arc(fx, a, c, tp, 0, 1);
        fx.stroke();
        fx.setLineDash([]);
        if (t <= 0) continue;
        const stopped = l.fail && t >= AXIS;
        const pr = l.fail ? Math.min(t / AXIS, 1) * 0.42 : Math.min(t / l.total, 1);
        fx.strokeStyle = l.fail ? P.alert : P.day;
        fx.globalAlpha = 0.85;
        fx.lineWidth = 1.5;
        arc(fx, a, c, tp, 0, pr);
        fx.stroke();
        fx.globalAlpha = 1;
        const p = bez(a, c, tp, pr);
        if (stopped) {
          fx.strokeStyle = P.alert;
          fx.lineWidth = 2;
          fx.beginPath();
          fx.moveTo(p.x - 5, p.y - 5);
          fx.lineTo(p.x + 5, p.y + 5);
          fx.moveTo(p.x + 5, p.y - 5);
          fx.lineTo(p.x - 5, p.y + 5);
          fx.stroke();
        } else if (pr < 1) {
          fx.fillStyle = l.fail ? P.alert : P.day;
          fx.fillRect(Math.round(p.x - 3), Math.round(p.y - 3), 6, 6);
        }
        const done = doneAt[r.id];
        if (done != null && !l.fail) {
          const age = elapsed - done;
          if (age >= 0 && age < 900) {
            const k = age / 900;
            const sz = 14 + k * 30;
            fx.strokeStyle = l.status ? P.alert : P.day;
            fx.globalAlpha = 1 - k;
            fx.lineWidth = 1;
            fx.strokeRect(Math.round(tp.x - sz / 2) + 0.5, Math.round(tp.y - sz / 2) + 0.5, Math.round(sz), Math.round(sz));
            fx.globalAlpha = 1;
          }
        }
      }
    },
    pin(id, state) {
      const p = pins.get(id);
      if (!p) return;
      p.classList.toggle(s.ok, state === "ok");
      p.classList.toggle(s.bad, state === "bad");
    },
    targetError(on) {
      pins.get("TGT")?.classList.toggle(s.err, on);
    },
    ping() {
      for (const r of REGIONS) {
        const p = pins.get(r.id);
        if (!p) continue;
        p.classList.remove(s.ping);
        void p.offsetWidth;
        p.classList.add(s.ping);
      }
    },
    destroy() {
      clearInterval(minute);
      clearTimeout(rz);
      window.removeEventListener("resize", resized);
    },
  };
}
