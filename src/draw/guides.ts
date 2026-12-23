// Alignment guides while objects are moved: when the middle or an edge of what
// is moved lines up with another object, it snaps there and a line shows it.

import type { DrawElement } from "./types";
import { commonBounds, elementBounds, isLinear, type Bounds } from "./geometry";
import { isoOf } from "./iso";

/** A line on the canvas: x is fixed for "x" (a vertical line), y for "y". */
export interface Guide {
  axis: "x" | "y";
  at: number;
  from: number;
  to: number;
}

/**
 * The objects that things are lined up with. Lines, scribbles and text inside
 * a shape do not count; an icon counts without the label under it.
 */
function solid(els: readonly DrawElement[]): DrawElement[] {
  const icons = new Set(els.filter((e) => !e.isDeleted && isoOf(e)).map((e) => e.groupIds[0]));
  return els.filter((e) => {
    if (e.isDeleted || isLinear(e) || e.type === "freedraw" || (e.type === "text" && e.containerId)) return false;
    return !e.groupIds[0] || !icons.has(e.groupIds[0]) || !!isoOf(e);
  });
}

/** What is being moved, as one box; null when there is nothing to line up (only arrows). */
export function movingBox(els: readonly DrawElement[]): Bounds | null {
  const s = solid(els);
  return s.length ? commonBounds(s) : null;
}

/** Boxes of everything else in `view`. */
export function guideTargets(els: readonly DrawElement[], moving: ReadonlySet<string>, view: Bounds): Bounds[] {
  return solid(els)
    .filter((e) => !moving.has(e.id))
    .map(elementBounds)
    .filter((b) => b[2] > view[0] && b[0] < view[2] && b[3] > view[1] && b[1] < view[3]);
}

const spots = (b: Bounds, i: 0 | 1) => [(b[i] + b[i + 2]) / 2, b[i], b[i + 2]];

/** How far to push `box` along an axis so it lines up; middles go before edges. 0 = nothing near. */
export function guideSnap(box: Bounds, targets: readonly Bounds[], axis: 0 | 1, tol: number): number {
  const [mid, lo, hi] = spots(box, axis);
  let best = 0,
    score = Infinity;
  for (const t of targets) {
    const [m, a, b] = spots(t, axis);
    for (const [d, edge] of [[m - mid, 0], [a - lo, 1], [b - hi, 1], [a - hi, 1], [b - lo, 1]]) {
      const s = Math.abs(d) + edge * tol * 0.25;
      if (Math.abs(d) <= tol && s < score) (score = s), (best = d);
    }
  }
  return best;
}

/** Lines through everything `box` lines up with where it is now. */
export function guideLines(box: Bounds, targets: readonly Bounds[]): Guide[] {
  const out: Guide[] = [];
  for (const i of [0, 1] as const) {
    const o = (1 - i) as 0 | 1;
    const [mid, lo, hi] = spots(box, i);
    const line = (at: number, middle: boolean) => {
      const on = targets.filter((t) => (middle ? spots(t, i).slice(0, 1) : spots(t, i).slice(1)).some((v) => Math.abs(v - at) < 0.5));
      if (!on.length) return false;
      out.push({ axis: i ? "y" : "x", at, from: Math.min(box[o], ...on.map((t) => t[o])), to: Math.max(box[o + 2], ...on.map((t) => t[o + 2])) });
      return true;
    };
    if (line(mid, true)) continue;
    line(lo, false);
    line(hi, false);
  }
  return out;
}
