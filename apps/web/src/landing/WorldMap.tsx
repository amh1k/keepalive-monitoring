import { AXIS, REGIONS, TARGET, type Place, type RegionId } from "./heroData";
import { failed, type Round, type SimVerdict } from "./heroSim";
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
            className={cx(s.pin, r.side === "l" && s.l)}
            style={{ left: `${left(r)}%`, top: `${top(r)}%` }}
            data-pin={r.id}
          >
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
        <div className={s.wrap}>Lit by the real time of day. Each square is one city's check, out to the server and back.</div>
      </div>
    </div>
  );
}

type Pin = RegionId | "TGT";
type Cell = { x: number; y: number; /** Distance to the server, in px. */ d: number; fill: string };

export type MapDriver = {
  /** Draws the checks of a round at time `t` (ms on the axis). `now` moves the dashes and waves; null draws them at rest. */
  frame(round: Round, t: number, now: number | null): void;
  pin(id: Pin, state: "ok" | "bad"): void;
  /** Every pin back to waiting. */
  clear(): void;
  /** The verdict spreads out from the server over the land, as far as it matters. */
  wave(verdict: SimVerdict): void;
  /** The land appears from the server outwards. Drawn by frame(). */
  reveal(): void;
  /** Drops any wave or reveal that is still running. */
  settle(): void;
  destroy(): void;
};

const REVEAL_MS = 1300;
const WAVE_MS = 1500;
const WAVE_REACH: Record<SimVerdict, number> = { UP: 0.55, DEGRADED: 0.3, DOWN: 0.95 };
/** A check that timed out stops this far along its way. */
const STUCK = 0.42;

/** Sizes the canvases, keeps the day/night shading and local clocks current, and draws the travelling checks. */
export function createMapDriver(root: HTMLElement, onResize: () => void): MapDriver {
  const cellsCv = root.querySelector<HTMLCanvasElement>("[data-cells]")!;
  const fxCv = root.querySelector<HTMLCanvasElement>("[data-fx]")!;
  const land = cellsCv.getContext("2d");
  const fx = fxCv.getContext("2d");
  const pins = new Map<string, HTMLElement>();
  root.querySelectorAll<HTMLElement>("[data-pin]").forEach((p) => pins.set(p.dataset.pin!, p));
  const color = (name: string) => getComputedStyle(root).getPropertyValue(`--${name}`).trim() || "#888888";
  const palette = { night: color("map-night"), day: color("day"), good: color("good"), alert: color("alert"), path: color("edge") };
  let W = 0;
  let H = 0;
  let side = 2;
  let reach = 0;
  let cells: Cell[] = [];
  let waves: { from: number | null; verdict: SimVerdict }[] = [];
  let revealing: { from: number | null } | null = null;
  const proj = (p: { lon: number; lat: number }): Pt => ({
    x: ((p.lon - LON_W) / (LON_E - LON_W)) * W,
    y: ((LAT_TOP - p.lat) / (LAT_TOP - LAT_BOT)) * H,
  });

  /** Places every land cell and lights it by the sun at this moment. */
  function layOut() {
    const now = new Date();
    const n = rgb(palette.night);
    const d = rgb(palette.day);
    const server = proj(TARGET);
    side = Math.max(2, Math.round((W / (LON_E - LON_W)) * STEP * 0.56));
    cells = getLandCells().map(([lon, lat]) => {
      const lit = Math.max(0, Math.min(1, (sunAlt(lon, lat, now) + 0.1) / 0.28)) * 0.62;
      const [r, g, b] = n.map((v, i) => Math.round(v + (d[i] - v) * lit));
      const p = proj({ lon, lat });
      return {
        x: Math.round(p.x - side / 2),
        y: Math.round(p.y - side / 2),
        d: Math.hypot(p.x - server.x, p.y - server.y),
        fill: `rgb(${r},${g},${b})`,
      };
    });
    reach = cells.reduce((m, c) => Math.max(m, c.d), 0);
  }

  /** Draws the land; `k` below 1 shows only what the reveal has reached. */
  function drawLand(k = 1) {
    if (!land) return;
    land.clearRect(0, 0, W, H);
    const radius = k * reach * 1.05;
    for (const c of cells) {
      if (k < 1 && c.d > radius) continue;
      const size = k < 1 ? side * Math.min(1, (radius - c.d) / 60) : side;
      const inset = (side - size) / 2;
      land.fillStyle = c.fill;
      land.fillRect(c.x + inset, c.y + inset, size, size);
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
    if (!land) return;
    layOut();
    if (!revealing) drawLand();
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

  function drawWaves(ctx: CanvasRenderingContext2D, now: number) {
    waves = waves.filter((w) => now - (w.from ??= now) < WAVE_MS);
    for (const w of waves) {
      const k = (now - w.from!) / WAVE_MS;
      const radius = (1 - (1 - k) ** 2) * reach * WAVE_REACH[w.verdict];
      ctx.fillStyle = w.verdict === "UP" ? palette.good : palette.alert;
      for (const c of cells) {
        const off = Math.abs(c.d - radius);
        if (off >= 42) continue;
        ctx.globalAlpha = (1 - off / 42) * (1 - k) * 0.95;
        ctx.fillRect(c.x, c.y, side, side);
      }
      ctx.globalAlpha = 1;
    }
  }

  size();
  clocks();
  const minute = setInterval(() => {
    clocks();
    if (!land) return;
    layOut();
    if (!revealing) drawLand();
  }, 60_000);
  let rz = 0;
  const resized = () => {
    clearTimeout(rz);
    rz = window.setTimeout(() => {
      const r = root.getBoundingClientRect();
      if (r.width === W && r.height === H) return;
      size();
      onResize();
    }, 120);
  };
  window.addEventListener("resize", resized);

  return {
    frame(round, t, now) {
      if (!fx) return;
      if (revealing && now !== null) {
        const k = Math.min(1, (now - (revealing.from ??= now)) / REVEAL_MS);
        drawLand(1 - (1 - k) ** 3);
        if (k === 1) revealing = null;
      }
      fx.clearRect(0, 0, W, H);
      if (now !== null) drawWaves(fx, now);
      const server = proj(TARGET);
      for (const r of REGIONS) {
        const l = round.lanes[r.id];
        const from = proj(r);
        const mid = ctrl(from, server);
        const path = (stroke: string, width: number, alpha: number) => {
          fx.beginPath();
          fx.moveTo(from.x, from.y);
          fx.quadraticCurveTo(mid.x, mid.y, server.x, server.y);
          fx.strokeStyle = stroke;
          fx.lineWidth = width;
          fx.globalAlpha = alpha;
          fx.stroke();
          fx.globalAlpha = 1;
        };
        fx.setLineDash([2, 5]);
        fx.lineDashOffset = now === null ? 0 : -now / 60;
        path(palette.path, 1, 1);
        fx.setLineDash([]);
        if (t <= 0) continue;

        const u = l.timedOut ? Math.min(t / AXIS, 1) * STUCK : Math.min(t / l.total, 1);
        if (!l.timedOut && u >= 1) {
          path(failed(l) ? palette.alert : palette.good, 1.5, 0.35);
          continue;
        }
        // There and back: the request goes out, and the answer comes home. A timeout never gets there.
        const back = l.timedOut ? 0 : Math.max(0, u * 2 - 1);
        const out = l.timedOut ? u : Math.min(1, u * 2);
        fx.fillStyle = l.timedOut || (back > 0 && failed(l)) ? palette.alert : palette.good;
        for (let i = 0; i < 14; i++) {
          const p = bez(from, mid, server, back > 0 ? Math.min(1, 1 - back + i * 0.018) : Math.max(0, out - i * 0.018));
          const sz = 7 - i * 0.35;
          fx.globalAlpha = (1 - i / 14) * 0.95;
          fx.fillRect(p.x - sz / 2, p.y - sz / 2, sz, sz);
        }
        fx.globalAlpha = 1;
        if (l.timedOut && t >= AXIS) {
          const p = bez(from, mid, server, STUCK);
          fx.strokeStyle = palette.alert;
          fx.lineWidth = 2;
          fx.beginPath();
          fx.moveTo(p.x - 6, p.y - 6);
          fx.lineTo(p.x + 6, p.y + 6);
          fx.moveTo(p.x + 6, p.y - 6);
          fx.lineTo(p.x - 6, p.y + 6);
          fx.stroke();
        }
      }
    },
    pin(id, state) {
      pins.get(id)?.classList.add(s[state]);
    },
    clear() {
      for (const p of pins.values()) p.classList.remove(s.ok, s.bad);
    },
    wave(verdict) {
      waves.push({ from: null, verdict });
    },
    reveal() {
      revealing = { from: null };
    },
    settle() {
      waves = [];
      if (revealing) {
        revealing = null;
        drawLand();
      }
    },
    destroy() {
      clearInterval(minute);
      clearTimeout(rz);
      window.removeEventListener("resize", resized);
    },
  };
}
