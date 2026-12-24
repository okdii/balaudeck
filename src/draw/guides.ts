// Alignment guides while objects are moved or resized: when the middle or an
// edge lines up with another object, or the space to the next object is the same
// as another space in that row or column, it snaps there and a line shows it.

import type { DrawElement } from "./types";
import { commonBounds, elementBounds, isLinear, type Bounds } from "./geometry";
import { isoOf } from "./iso";

/** A line on the canvas: x is fixed for "x" (a vertical line), y for "y". */
export interface Guide {
  axis: "x" | "y";
  at: number;
  from: number;
  to: number;
  /** The line measures a space that is as wide as another one. */
  gap?: boolean;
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

/** The spaces between neighbours in a row (axis 0) or a column (axis 1), as [end of one, start of the next]. */
function spaces(row: readonly Bounds[], i: 0 | 1): [Bounds, Bounds][] {
  const by = [...row].sort((p, q) => p[i] - q[i]);
  const out: [Bounds, Bounds][] = [];
  for (const a of by) {
    // First one that starts after `a` ends.
    let lo = 0,
      hi = by.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (by[m][i] > a[i + 2] + 0.5) hi = m;
      else lo = m + 1;
    }
    if (lo < by.length) out.push([a, by[lo]]);
  }
  return out;
}

const width = ([a, b]: [Bounds, Bounds], i: 0 | 1) => b[i] - a[i + 2];

/** The targets beside `box` (in its row for axis 0, its column for axis 1); what it lies inside does not count. */
function rowOf(box: Bounds, targets: readonly Bounds[], i: 0 | 1): Bounds[] {
  const o = (1 - i) as 0 | 1;
  return targets.filter((t) => {
    const over = Math.min(box[o + 2], t[o + 2]) - Math.max(box[o], t[o]);
    if (over <= 0 || over < 0.3 * Math.min(box[o + 2] - box[o], t[o + 2] - t[o])) return false;
    return !(t[0] <= box[0] && t[1] <= box[1] && t[2] >= box[2] && t[3] >= box[3]);
  });
}

/** Nearest neighbours of `box` along an axis, and how wide the other spaces in its row are. */
function neighbours(box: Bounds, targets: readonly Bounds[], i: 0 | 1, tol: number) {
  const row = rowOf(box, targets, i);
  let before: number | null = null,
    after: number | null = null;
  for (const t of row) {
    if (t[i + 2] <= box[i] + tol && (before === null || t[i + 2] > before)) before = t[i + 2];
    if (t[i] >= box[i + 2] - tol && (after === null || t[i] < after)) after = t[i];
  }
  const gaps = spaces(row, i)
    .filter(([a, b]) => b[i] <= box[i] + tol || a[i + 2] >= box[i + 2] - tol)
    .map((s) => width(s, i));
  return { before, after, gaps };
}

/** Keeps the nearest place within `tol`; `cost` (a share of `tol`) lets one kind go before another. */
function nearest(tol: number) {
  let best: number | null = null,
    score = Infinity;
  return {
    add(d: number, cost: number) {
      const s = Math.abs(d) + cost * tol;
      if (Math.abs(d) <= tol && s < score) (score = s), (best = d);
    },
    get: () => best,
  };
}

/** How far to push `box` along an axis so it lines up or is evenly spaced; middles go before edges. 0 = nothing near. */
export function guideSnap(box: Bounds, targets: readonly Bounds[], axis: 0 | 1, tol: number): number {
  const [mid, lo, hi] = spots(box, axis);
  const n = nearest(tol);
  for (const t of targets) {
    const [m, a, b] = spots(t, axis);
    n.add(m - mid, 0);
    for (const d of [a - lo, b - hi, a - hi, b - lo]) n.add(d, 0.25);
  }
  const { before, after, gaps } = neighbours(box, targets, axis, tol);
  if (before !== null && after !== null) n.add((before + after) / 2 - mid, 0.1);
  for (const g of gaps) {
    if (before !== null) n.add(before + g - lo, 0.1);
    if (after !== null) n.add(after - g - hi, 0.1);
  }
  return n.get() ?? 0;
}

/** How far to push one edge of `box` while it is resized (`end`: the right or bottom one); null = nothing near. */
export function edgeSnap(box: Bounds, targets: readonly Bounds[], axis: 0 | 1, end: boolean, tol: number): number | null {
  const at = box[end ? axis + 2 : axis];
  // Never down to nothing.
  if (box[axis + 2] - box[axis] <= 2 * tol) return null;
  const n = nearest(tol);
  for (const t of targets) n.add(t[axis] - at, 0), n.add(t[axis + 2] - at, 0);
  const { before, after, gaps } = neighbours(box, targets, axis, tol);
  if (end && after !== null) {
    if (before !== null) gaps.push(box[axis] - before);
    for (const g of gaps) if (g > 0) n.add(after - g - at, 0.1);
  }
  if (!end && before !== null) {
    if (after !== null) gaps.push(after - box[axis + 2]);
    for (const g of gaps) if (g > 0) n.add(before + g - at, 0.1);
  }
  return n.get();
}

/** Marks on every space that is as wide as the one before or after `box`. */
function gapLines(box: Bounds, targets: readonly Bounds[], i: 0 | 1): Guide[] {
  const o = (1 - i) as 0 | 1;
  const all = spaces([...rowOf(box, targets, i), box], i);
  const mine = all.filter((s) => s[0] === box || s[1] === box).map((s) => width(s, i));
  // The space before `box` is measured from the nearest one only.
  const own = Math.min(...all.filter((s) => s[1] === box).map((s) => width(s, i)));
  const same = all.filter((s) => (s[1] !== box || width(s, i) === own) && mine.some((g) => Math.abs(g - width(s, i)) < 0.5));
  return same
    .filter((s) => same.some((t) => t !== s && Math.abs(width(s, i) - width(t, i)) < 0.5))
    .map(([a, b]) => {
      const lo = Math.max(a[o], b[o]),
        hi = Math.min(a[o + 2], b[o + 2]);
      // Off the middle, where the alignment line runs.
      return { axis: i ? "x" : "y", at: lo + (hi - lo) / 4, from: a[i + 2], to: b[i], gap: true };
    });
}

/** An edge that is dragged; null = none on this axis, undefined = both. */
type Edge = "lo" | "hi" | null | undefined;

/**
 * Lines through everything `box` lines up with where it is now, and marks on
 * equal spaces. `edges`: only these edges of the box count (it is resized).
 */
export function guideLines(box: Bounds, targets: readonly Bounds[], edges?: { x: Edge; y: Edge }): Guide[] {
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
    const only = edges && edges[i ? "y" : "x"];
    if (only === null) continue;
    out.push(...gapLines(box, targets, i));
    if (!edges && line(mid, true)) continue;
    if (only !== "hi") line(lo, false);
    if (only !== "lo") line(hi, false);
  }
  return out;
}
