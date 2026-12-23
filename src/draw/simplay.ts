// Drives a live simulation from the animation clock and paints it on the
// engine's animation layer: envelopes moving along arrows, waiting at busy
// nodes, and "busy/capacity" badges.

import type { DrawEngine } from "./engine";
import type { Point } from "./util";
import { elementBounds } from "./geometry";
import { darkCompensate } from "./iso";
import type { LiveSim, ReqTrace, Seg } from "./sim";

export const OUTCOME_COLOR = { going: "#ffd43b", hit: "#38d9a9", edge: "#38d9a9", db: "#ffa94d", fail: "#ff6b6b", job: "#b197fc" } as const;
/** Requests that read and requests that write. */
export const RW_COLOR = { R: "#4dabf7", W: "#ff922b" } as const;
/** Colour of a request: red once it failed, green when a cache answered, else read or write. */
export const requestColor = (r: ReqTrace) =>
  r.outcome === "fail" || r.outcome === "hit" || r.outcome === "edge" ? OUTCOME_COLOR[r.outcome] : r.rw ? RW_COLOR[r.rw] : OUTCOME_COLOR.going;

export function along(pts: Point[], k: number): Point {
  if (pts.length < 2) return pts[0] ?? [0, 0];
  const seg: number[] = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    seg.push(d);
    total += d;
  }
  let want = Math.max(0, Math.min(1, k)) * total;
  for (let i = 0; i < seg.length; i++) {
    if (want <= seg[i] || i === seg.length - 1) {
      const f = seg[i] ? Math.min(1, want / seg[i]) : 0;
      return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f];
    }
    want -= seg[i];
  }
  return pts[pts.length - 1];
}

/** Waiting envelopes drawn at one node; the badge has the full number. */
const PILE = 18;

export class SimPlayer {
  /** Wall-clock ms per simulated ms. */
  private slowBy = 40;
  private startWall = 0;
  private pausedAt: number | null = null;
  private running = false;
  onFrame: (t: number) => void = () => {};

  constructor(
    private eng: DrawEngine,
    public sim: LiveSim,
  ) {}

  get slow() {
    return this.slowBy;
  }
  /** Change speed without jumping in simulated time. */
  setSlow(v: number) {
    const t = this.now();
    this.slowBy = v;
    this.startWall = (this.pausedAt ?? performance.now()) - t * v;
  }

  /** `at`: the clock now (exports run on their own clock, from 0). */
  start(at = performance.now()) {
    this.startWall = at - this.sim.now * this.slowBy;
    this.pausedAt = null;
    this.running = true;
    this.eng.setAnim(this.paint);
  }
  /** Make sure the clock is ticking (after new requests were added). */
  wake() {
    if (!this.running) this.start();
  }
  stop() {
    this.running = false;
    this.eng.setAnim(null);
  }
  get paused() {
    return this.pausedAt !== null;
  }
  pause() {
    if (this.pausedAt === null) this.pausedAt = performance.now();
  }
  resume() {
    if (this.pausedAt === null) return;
    this.startWall += performance.now() - this.pausedAt;
    this.pausedAt = null;
    this.wake();
  }
  /** Current simulated time (ms). */
  now(wall = performance.now()) {
    return Math.max(0, ((this.pausedAt ?? wall) - this.startWall) / this.slowBy);
  }

  private center(id: string): Point | null {
    const el = this.eng.get(id);
    if (!el) return null;
    const b = elementBounds(el);
    return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  }

  private hopPath(s: Extract<Seg, { k: "hop" }>): Point[] | null {
    const raw = s.arrow ? this.eng.linePath(s.arrow) : null;
    if (raw) return s.forward ? raw : [...raw].reverse();
    const a = this.center(s.from),
      b = this.center(s.to);
    return a && b ? [a, b] : null;
  }

  private where(r: ReqTrace, t: number): { p: Point; back: boolean; wait: boolean; rw?: "R" | "W" } | null {
    if (t < r.start || t > r.end) return null;
    let last: Seg | null = null;
    for (const s of r.segs) {
      if (t >= s.t0 && t <= s.t1) {
        if (s.k === "hop") {
          const path = this.hopPath(s);
          if (!path) return null;
          return { p: along(path, (t - s.t0) / Math.max(0.001, s.t1 - s.t0)), back: s.back, wait: false, rw: s.rw };
        }
        const c = this.center(s.node);
        return c ? { p: c, back: false, wait: s.wait } : null;
      }
      if (s.t0 <= t) last = s;
    }
    if (last) {
      const node = last.k === "hop" ? last.to : last.node;
      const c = this.center(node);
      return c ? { p: c, back: last.k === "hop" && last.back, wait: false } : null;
    }
    return null;
  }

  private paint = (ctx: CanvasRenderingContext2D, wall: number): boolean => {
    const t = this.now(wall);
    const sim = this.sim;
    sim.advance(t);
    const eng = this.eng;
    const z = eng.vp.zoom;
    const col = (c: string) => (eng.isDark ? darkCompensate(c) : c);
    const W = Math.max(13, Math.min(20, 16 * z)),
      H = W * 0.68;
    const env = (x: number, y: number, fill: string, alpha = 1) => {
      ctx.globalAlpha = alpha;
      ctx.fillStyle = col(fill);
      ctx.strokeStyle = col("#232136");
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.rect(x - W / 2, y - H / 2, W, H);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x - W / 2, y - H / 2);
      ctx.lineTo(x, y + H * 0.08);
      ctx.lineTo(x + W / 2, y - H / 2);
      ctx.stroke();
    };
    // Envelopes sitting at the same node fan out a little.
    const atNode = new Map<string, number>();
    // Failed ones last, on top: they matter most and there may be few.
    const all = [...sim.reqs, ...sim.jobs];
    for (const r of [...all.filter((x) => x.outcome !== "fail"), ...all.filter((x) => x.outcome === "fail")]) {
      const w = this.where(r, t);
      if (!w) continue;
      let [x, y] = eng.toScreen(w.p[0], w.p[1]);
      if (!w.back && w.wait) {
        const k = `${Math.round(x)}|${Math.round(y)}`;
        const n = atNode.get(k) ?? 0;
        atNode.set(k, n + 1);
        if (n >= PILE) continue;
        x += ((n % 6) - 2.5) * W * 0.55;
        y -= Math.floor(n / 6) * H * 0.9 + H * 0.6;
      }
      const fill = r.job ? OUTCOME_COLOR.job : w.back ? requestColor(r) : r.rw ? RW_COLOR[r.rw] : OUTCOME_COLOR.going;
      env(x, y, fill, w.wait ? 0.75 : 1);
      // A letter too, for those who cannot tell the colours apart.
      const rw = r.job ? w.rw : r.rw;
      if (rw && !w.wait) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = col(rw === "W" ? "#e8590c" : "#1c7ed6");
        ctx.beginPath();
        ctx.arc(x + W / 2, y - H / 2, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = col("#ffffff");
        ctx.font = "700 10px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(rw, x + W / 2, y - H / 2 + 0.5);
      }
    }
    ctx.globalAlpha = 1;
    // Busy badges.
    for (const u of sim.poolStates()) {
      if (!u.busy && !u.queued && !u.mem?.used) continue;
      const el = eng.get(u.node);
      if (!el) continue;
      const b = elementBounds(el);
      const [x, y] = eng.toScreen((b[0] + b[2]) / 2, b[1]);
      const txt = `${u.busy}/${u.cap}${u.queued ? ` +${u.queued}` : ""}${u.full ? " full" : ""}${u.mem ? ` · ${Math.round(u.mem.used)}/${u.mem.of} MB` : ""}`;
      ctx.font = "600 11px system-ui, sans-serif";
      const tw = ctx.measureText(txt).width + 12;
      const full = u.busy >= u.cap || (!!u.mem && u.mem.used > u.mem.of * 0.85);
      ctx.fillStyle = col(full ? "#ff6b6b" : "#232136");
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x - tw / 2, y - 22, tw, 18, 9);
      else ctx.rect(x - tw / 2, y - 22, tw, 18);
      ctx.fill();
      ctx.fillStyle = col("#ffffff");
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(txt, x, y - 13);
    }
    // Crashed servers.
    for (const [id, back] of sim.crashed) {
      const el = eng.get(id);
      if (!el) continue;
      const b = elementBounds(el);
      const [x0, y0] = eng.toScreen(b[0], b[1]),
        [x1, y1] = eng.toScreen(b[2], b[3]);
      const cx = (x0 + x1) / 2,
        cy = (y0 + y1) / 2,
        d = Math.min(x1 - x0, y1 - y0) / 4;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(cx - d, cy - d);
      ctx.lineTo(cx + d, cy + d);
      ctx.moveTo(cx + d, cy - d);
      ctx.lineTo(cx - d, cy + d);
      // A white edge, to stand out on any icon.
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(6, 11 * z);
      ctx.stroke();
      ctx.strokeStyle = col("#e03131");
      ctx.lineWidth = Math.max(3, 6 * z);
      ctx.stroke();
      const txt = `${sim.oom.has(id) ? "OUT OF MEMORY" : "CRASHED"}${back === Infinity ? "" : " · restarting"}`;
      ctx.font = "700 11px system-ui, sans-serif";
      const tw = ctx.measureText(txt).width + 14;
      ctx.fillStyle = col("#e03131");
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(cx - tw / 2, y0 - 22, tw, 18, 9);
      else ctx.rect(cx - tw / 2, y0 - 22, tw, 18);
      ctx.fill();
      ctx.fillStyle = col("#ffffff");
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(txt, cx, y0 - 13);
    }
    this.onFrame(t);
    // Keep ticking while anything is in flight, looping or paused; one more frame clears the canvas.
    const busy = !sim.idle || sim.reqs.some((r) => r.end >= t) || sim.jobs.some((r) => r.end >= t) || this.paused;
    if (!busy) this.running = false;
    return busy;
  };
}
