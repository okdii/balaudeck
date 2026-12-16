// Line jumps ("hops"): where a straight or elbow line crosses one drawn below
// it, it hops over with a small arc so the two don't read as joined.
// Per line: customData.jumps === false switches it off.

import type { DrawElement, LinearElement } from "./types";
import { elementCenter, isLinear } from "./geometry";
import { rotatePoint, type Point } from "./util";

/** A hop on segment `seg` (points[seg] → points[seg+1]) at fraction t. */
export interface Jump {
  seg: number;
  t: number;
}

export const jumpRadius = (el: LinearElement) => 5 + el.strokeWidth;

/** Drawn as a polyline (not a smooth curve or closed shape)? */
const straight = (el: LinearElement) => !(el.type === "line" && el.polygon) && !(el.roundness && el.points.length > 2 && !el.elbowed);

export const jumpsOn = (el: DrawElement) => el.customData?.jumps !== false;

function worldPts(el: LinearElement): Point[] {
  const [cx, cy] = elementCenter(el);
  return el.points.map(([px, py]) => rotatePoint(el.x + px, el.y + py, cx, cy, el.angle));
}

const cache = new WeakMap<readonly DrawElement[], Map<string, Jump[]>>();

/** Line id → its hops, for every line that crosses a line below it. */
export function lineJumps(els: readonly DrawElement[]): Map<string, Jump[]> {
  const hit = cache.get(els);
  if (hit) return hit;
  const out = new Map<string, Jump[]>();
  const lines: { el: LinearElement; pts: Point[]; box: [number, number, number, number] }[] = [];
  for (const e of els) {
    if (e.isDeleted || !isLinear(e) || !straight(e) || e.points.length < 2) continue;
    const pts = worldPts(e);
    const xs = pts.map((p) => p[0]),
      ys = pts.map((p) => p[1]);
    const me = { el: e, pts, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as [number, number, number, number] };
    if (jumpsOn(e)) {
      const R = jumpRadius(e);
      const found: Jump[] = [];
      for (const o of lines) {
        if (o.box[0] > me.box[2] || o.box[2] < me.box[0] || o.box[1] > me.box[3] || o.box[3] < me.box[1]) continue;
        for (let k = 0; k < pts.length - 1; k++) {
          const a = pts[k],
            b = pts[k + 1];
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (len < R * 2 + 2) continue;
          for (let m = 0; m < o.pts.length - 1; m++) {
            const c = o.pts[m],
              d = o.pts[m + 1];
            const r = [b[0] - a[0], b[1] - a[1]],
              q = [d[0] - c[0], d[1] - c[1]];
            const den = r[0] * q[1] - r[1] * q[0];
            if (Math.abs(den) < 1e-9) continue;
            const t = ((c[0] - a[0]) * q[1] - (c[1] - a[1]) * q[0]) / den;
            const u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
            const olen = Math.hypot(q[0], q[1]);
            // Real crossings only: not at a bend or an end of either line.
            if (t * len < R + 1 || (1 - t) * len < R + 1) continue;
            if (u * olen < R || (1 - u) * olen < R) continue;
            if (u < 0 || u > 1) continue;
            found.push({ seg: k, t });
          }
        }
      }
      if (found.length) {
        found.sort((x, y) => x.seg - y.seg || x.t - y.t);
        // Hops closer than one hop width merge into the first.
        const kept: Jump[] = [];
        for (const j of found) {
          const prev = kept[kept.length - 1];
          if (prev && prev.seg === j.seg) {
            const a = pts[j.seg],
              b = pts[j.seg + 1];
            if ((j.t - prev.t) * Math.hypot(b[0] - a[0], b[1] - a[1]) < R * 2.2) continue;
          }
          kept.push(j);
        }
        out.set(e.id, kept);
      }
    }
    lines.push(me);
  }
  cache.set(els, out);
  return out;
}

/** SVG path (element-local) of the line with its hops. */
export function jumpPath(el: LinearElement, jumps: Jump[]): string {
  const R = jumpRadius(el);
  const pts = el.points;
  const f = (n: number) => n.toFixed(2);
  let d = `M ${f(pts[0][0])} ${f(pts[0][1])}`;
  for (let k = 0; k < pts.length - 1; k++) {
    const [ax, ay] = pts[k],
      [bx, by] = pts[k + 1];
    const len = Math.hypot(bx - ax, by - ay) || 1;
    const ux = (bx - ax) / len,
      uy = (by - ay) / len;
    // Hop upwards on horizontal legs, leftwards on vertical ones.
    const sweep = ux > 1e-6 || (Math.abs(ux) <= 1e-6 && uy < 0) ? 1 : 0;
    for (const j of jumps) {
      if (j.seg !== k) continue;
      const cx = ax + (bx - ax) * j.t,
        cy = ay + (by - ay) * j.t;
      d += ` L ${f(cx - ux * R)} ${f(cy - uy * R)} A ${R} ${R} 0 0 ${sweep} ${f(cx + ux * R)} ${f(cy + uy * R)}`;
    }
    d += ` L ${f(bx)} ${f(by)}`;
  }
  return d;
}
