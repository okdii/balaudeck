// Arrow / line "glue": an endpoint dropped on a shape binds to it, and follows
// the shape when it moves, resizes or rotates. Stored in the Excalidraw fields
// (startBinding / endBinding + the shape's boundElements); the anchor is kept
// as `fixedPoint` — a ratio of the shape's unrotated box, [0.5, 0.5] = centre.

import type { Binding, DrawElement, LinearElement } from "./types";
import { elementBounds, elementCenter, isLinear, normalizePoints } from "./geometry";
import { mutate } from "./scene";
import { clamp, rotatePoint, type Point } from "./util";
import { orthoRoute, ROUTE_PAD, simplify, type Box, type Dir } from "./route";

const BINDABLE = new Set(["rectangle", "diamond", "ellipse", "text", "image"]);
const GAP = 4;

export function isBindable(el: DrawElement): boolean {
  return BINDABLE.has(el.type) && !el.isDeleted && !(el.type === "text" && el.containerId);
}

/** Is world point p inside the shape's outline, grown by `pad`? */
export function insideShape(el: DrawElement, p: Point, pad = 0): boolean {
  const [cx, cy] = elementCenter(el);
  const [x, y] = rotatePoint(p[0], p[1], cx, cy, -el.angle);
  const lx = x - cx,
    ly = y - cy;
  const a = Math.abs(el.width) / 2 + pad,
    b = Math.abs(el.height) / 2 + pad;
  if (a <= 0 || b <= 0) return false;
  if (el.type === "ellipse") return (lx / a) ** 2 + (ly / b) ** 2 <= 1;
  if (el.type === "diamond") return Math.abs(lx) / a + Math.abs(ly) / b <= 1;
  return Math.abs(lx) <= a && Math.abs(ly) <= b;
}

/** How far outside its outline a shape still catches an endpoint (scene units). */
function catchGap(el: DrawElement, zoom: number): number {
  const small = Math.min(Math.abs(el.width), Math.abs(el.height));
  return Math.max(12 / zoom, clamp(small * 0.25, 16, 32));
}

/** Smallest pad at which p falls inside the shape (0 when already inside). */
function padTo(el: DrawElement, p: Point, max: number): number {
  if (insideShape(el, p)) return 0;
  let lo = 0,
    hi = max;
  for (let i = 0; i < 12; i++) {
    const m = (lo + hi) / 2;
    if (insideShape(el, p, m)) hi = m;
    else lo = m;
  }
  return hi;
}

/** Shape an endpoint at p would glue to: the topmost one under p, else the nearest within its catch gap. */
export function bindTargetAt(els: readonly DrawElement[], p: Point, zoom: number, exclude: Set<string>): DrawElement | null {
  let best: DrawElement | null = null,
    bestD = Infinity;
  for (let i = els.length - 1; i >= 0; i--) {
    const el = els[i];
    if (exclude.has(el.id) || !isBindable(el)) continue;
    if (insideShape(el, p)) return el;
    const gap = catchGap(el, zoom);
    if (!insideShape(el, p, gap)) continue;
    const d = padTo(el, p, gap);
    if (d < bestD) (best = el), (bestD = d);
  }
  return best;
}

/** Anchor ratio for a drop at p: centre when well inside, else the drop point. */
export function anchorFor(el: DrawElement, p: Point, zoom: number): [number, number] {
  const deep = 18 / zoom;
  if (Math.min(Math.abs(el.width), Math.abs(el.height)) > deep * 3 && insideShape(el, p, -deep)) return [0.5, 0.5];
  const [cx, cy] = elementCenter(el);
  const [x, y] = rotatePoint(p[0], p[1], cx, cy, -el.angle);
  const w = Math.abs(el.width) || 1,
    h = Math.abs(el.height) || 1;
  return [clamp((x - el.x) / w, 0, 1), clamp((y - el.y) / h, 0, 1)];
}

function anchorWorld(el: DrawElement, b: Binding): Point {
  const [fx, fy] = b.fixedPoint ?? [0.5, 0.5];
  const [cx, cy] = elementCenter(el);
  return rotatePoint(el.x + fx * el.width, el.y + fy * el.height, cx, cy, el.angle);
}

/** The label under an isometric icon: arrows that leave or arrive below stop at it instead of crossing it. */
export function labelOf(icon: DrawElement, scene: readonly DrawElement[]): DrawElement | null {
  const gid = icon.groupIds[0];
  if (icon.type !== "image" || !icon.customData?.iso || !gid || icon.angle) return null;
  return scene.find((e) => e.type === "rectangle" && !e.isDeleted && e.groupIds[0] === gid && !e.angle && e.y >= icon.y + icon.height - 1) ?? null;
}

/** An end that runs over the icon's own label moves to the label's edge, on the way to `from`. */
function clearLabel(p: Point, from: Point, label: DrawElement | null, gap: number): Point {
  if (!label || insideShape(label, from)) return p;
  // Last point, going from the end to `from`, that is on the label.
  const [x0, y0, x1, y1] = [label.x, label.y, label.x + label.width, label.y + label.height];
  let t0 = 0,
    t1 = 1;
  for (const [a, d, lo, hi] of [
    [p[0], from[0] - p[0], x0, x1],
    [p[1], from[1] - p[1], y0, y1],
  ]) {
    if (Math.abs(d) < 1e-9) {
      if (a <= lo || a >= hi) return p;
      continue;
    }
    const u = (lo - a) / d,
      v = (hi - a) / d;
    t0 = Math.max(t0, Math.min(u, v));
    t1 = Math.min(t1, Math.max(u, v));
  }
  if (t1 <= t0) return p;
  const len = Math.hypot(from[0] - p[0], from[1] - p[1]) || 1;
  const t = Math.min(1, t1 + gap / len);
  return [p[0] + (from[0] - p[0]) * t, p[1] + (from[1] - p[1]) * t];
}

/** The same for elbow lines, which leave straight down. */
const belowLabel = (p: Point, icon: DrawElement, label: DrawElement | null, gap: number): Point =>
  label && p[1] >= icon.y + icon.height && p[0] > label.x && p[0] < label.x + label.width ? [p[0], Math.max(p[1], label.y + label.height + gap)] : p;

/** Where an endpoint glued to `target` sits, seen from the neighbouring point `from`. */
function gluePoint(target: DrawElement, b: Binding, from: Point): Point {
  const a = anchorWorld(target, b);
  if (!insideShape(target, a, 0.5) || insideShape(target, from)) return a;
  // Walk from `from` towards the anchor until we cross the outline.
  let lo = 0,
    hi = 1;
  for (let i = 0; i < 26; i++) {
    const m = (lo + hi) / 2;
    if (insideShape(target, [from[0] + (a[0] - from[0]) * m, from[1] + (a[1] - from[1]) * m])) hi = m;
    else lo = m;
  }
  const dx = a[0] - from[0],
    dy = a[1] - from[1];
  const len = Math.hypot(dx, dy) || 1;
  const gap = b.gap ?? GAP;
  return [from[0] + dx * lo - (dx / len) * gap, from[1] + dy * lo - (dy / len) * gap];
}

/**
 * For elbow lines: an anchor pinned to the box edge (fixedPoint 0 or 1 on an
 * axis) is used as-is, pushed out by the gap — walking towards it could hit a
 * corner when both ends line up.
 */
function edgeGlue(target: DrawElement, b: Binding, from: Point): Point {
  const [fx, fy] = b.fixedPoint ?? [0.5, 0.5];
  const onX = fx <= 0.001 || fx >= 0.999,
    onY = fy <= 0.001 || fy >= 0.999;
  if (target.angle || target.type !== "rectangle" && target.type !== "image" && target.type !== "text" || !(onX || onY)) return gluePoint(target, b, from);
  const gap = b.gap ?? GAP;
  const [ax, ay] = anchorWorld(target, b);
  if (onX) return [ax + (fx < 0.5 ? -gap : gap), ay];
  return [ax, ay + (fy < 0.5 ? -gap : gap)];
}

/**
 * Auto-routed elbows: a centre anchor becomes the middle of the side facing
 * `toward`, so the route leaves square from the shape. Edge anchors stay put.
 */
function sideGlue(target: DrawElement, b: Binding, toward: Point): Point {
  const [fx, fy] = b.fixedPoint ?? [0.5, 0.5];
  const onEdge = fx <= 0.001 || fx >= 0.999 || fy <= 0.001 || fy >= 0.999;
  if (onEdge || target.angle) return edgeGlue(target, b, toward);
  const [cx, cy] = elementCenter(target);
  const w = Math.abs(target.width),
    h = Math.abs(target.height);
  const dx = (toward[0] - cx) / (w || 1),
    dy = (toward[1] - cy) / (h || 1);
  const gap = b.gap ?? GAP;
  if (Math.abs(dx) >= Math.abs(dy)) return [cx + Math.sign(dx || 1) * (w / 2 + gap), cy];
  return [cx, cy + Math.sign(dy || 1) * (h / 2 + gap)];
}

function worldPoint(el: LinearElement, i: number): Point {
  const [cx, cy] = elementCenter(el);
  const [px, py] = el.points[i];
  return rotatePoint(el.x + px, el.y + py, cx, cy, el.angle);
}

/** Does p sit on the left/right side of the shape (vs top/bottom)? */
function onSideEdge(el: DrawElement, p: Point): boolean {
  const [cx, cy] = elementCenter(el);
  const [x, y] = rotatePoint(p[0], p[1], cx, cy, -el.angle);
  return Math.abs((x - cx) / (Math.abs(el.width) || 1)) >= Math.abs((y - cy) / (Math.abs(el.height) || 1));
}

/**
 * Right-angled route from s to e; h = leave/arrive horizontally. `out` is the
 * x direction both ends face (+1 right, -1 left) when they sit on the same side
 * of their shapes: the route then loops round that side instead of cutting
 * through whatever lies between.
 */
export function elbowRoute(s: Point, e: Point, hs?: boolean, he?: boolean, out?: number): Point[] {
  const dx = e[0] - s[0],
    dy = e[1] - s[1];
  if (out && hs && he && Math.abs(dy) >= 1) {
    const x = out > 0 ? Math.max(s[0], e[0]) + 32 : Math.min(s[0], e[0]) - 32;
    return [s, [x, s[1]], [x, e[1]], e];
  }
  if (Math.abs(dx) < 1 || Math.abs(dy) < 1) return [s, e];
  const h0 = hs ?? Math.abs(dx) >= Math.abs(dy);
  const h1 = he ?? h0;
  if (h0 && h1) {
    const mx = s[0] + dx / 2;
    return [s, [mx, s[1]], [mx, e[1]], e];
  }
  if (!h0 && !h1) {
    const my = s[1] + dy / 2;
    return [s, [s[0], my], [e[0], my], e];
  }
  return h0 ? [s, [e[0], s[1]], e] : [s, [s[0], e[1]], e];
}

/**
 * Re-glue one linear element's bound ends (and re-route an elbow line).
 * Returns null when nothing moves.
 */
/** Boxes an elbow route between these shapes should go round (padded). */
export function routeObstacles(els: readonly DrawElement[], skip: string): Box[] {
  const out: Box[] = [];
  for (const o of els) {
    if (o.id === skip || o.isDeleted || !isBindable(o) || o.type === "text") continue;
    const [x0, y0, x1, y1] = elementBounds(o);
    out.push([x0 - ROUTE_PAD, y0 - ROUTE_PAD, x1 + ROUTE_PAD, y1 + ROUTE_PAD]);
  }
  return out;
}

/** Axis direction pointing out of the shape at p (the side p sits on). */
function outDir(el: DrawElement, p: Point): Dir {
  const [cx, cy] = elementCenter(el);
  if (onSideEdge(el, p)) return [p[0] >= cx ? 1 : -1, 0];
  return [0, p[1] >= cy ? 1 : -1];
}

/** A user-shaped elbow: keep its middle, slide the first/last bends so the ends stay square. */
function manualElbow(world: Point[], s: Point, e: Point): Point[] {
  const w = world.map((p) => [p[0], p[1]] as Point);
  const n = w.length;
  if (n < 3) return [s, e];
  const firstH = Math.abs(w[0][1] - w[1][1]) < 0.5;
  const lastH = Math.abs(w[n - 1][1] - w[n - 2][1]) < 0.5;
  w[0] = s;
  w[n - 1] = e;
  if (n === 3) {
    // L shape: the single bend takes x from one end, y from the other.
    w[1] = firstH ? [e[0], s[1]] : [s[0], e[1]];
    return w;
  }
  if (firstH) w[1] = [w[1][0], s[1]];
  else w[1] = [s[0], w[1][1]];
  if (lastH) w[n - 2] = [w[n - 2][0], e[1]];
  else w[n - 2] = [e[0], w[n - 2][1]];
  return simplify(w);
}

export function glueLinear(el: LinearElement, get: (id: string) => DrawElement | undefined, scene?: readonly DrawElement[]): LinearElement | null {
  const n = el.points.length;
  if (n < 2) return null;
  const st = el.startBinding ? get(el.startBinding.elementId) : undefined;
  const en = el.endBinding ? get(el.endBinding.elementId) : undefined;
  const sOk = st && !st.isDeleted ? st : null;
  const eOk = en && !en.isDeleted ? en : null;
  if (!sOk && !eOk && !el.elbowed) return null;
  let world = el.points.map((_, i) => worldPoint(el, i));
  const startLabel = sOk && scene ? labelOf(sOk, scene) : null;
  const sg = el.startBinding?.gap ?? GAP;
  const eg = el.endBinding?.gap ?? GAP;
  const endLabel = eOk && scene ? labelOf(eOk, scene) : null;
  if (el.elbowed) {
    let s = world[0],
      e = world[n - 1];
    const manual = !!el.customData?.elbowManual && n >= 3;
    const auto = !manual && !!scene;
    if (sOk) {
      const toward = manual ? world[1] : eOk ? elementCenter(eOk) : e;
      s = auto ? sideGlue(sOk, el.startBinding!, toward) : edgeGlue(sOk, el.startBinding!, toward);
      s = belowLabel(s, sOk, startLabel, sg);
    }
    if (eOk) {
      const toward = manual ? world[n - 2] : sOk ? elementCenter(sOk) : s;
      e = auto ? sideGlue(eOk, el.endBinding!, toward) : edgeGlue(eOk, el.endBinding!, toward);
      e = belowLabel(e, eOk, endLabel, eg);
    }
    let routed: Point[] | null = null;
    if (manual) routed = manualElbow(world, s, e);
    else if (scene) {
      const sd = sOk ? outDir(sOk, s) : null;
      const out = eOk ? outDir(eOk, e) : null;
      routed = orthoRoute(s, sd, e, out ? [-out[0], -out[1]] : null, routeObstacles(scene, el.id));
    }
    if (routed) world = routed;
    else {
      const hs = sOk ? onSideEdge(sOk, s) : undefined;
      const he = eOk ? onSideEdge(eOk, e) : undefined;
      // Both ends on the same side (right/right or left/left)?
      const face = (el: DrawElement, p: Point) => Math.sign(p[0] - elementCenter(el)[0]);
      const fs = sOk && hs ? face(sOk, s) : 0;
      const same = fs && eOk && he && face(eOk, e) === fs ? fs : undefined;
      world = elbowRoute(s, e, hs, he, same);
    }
  } else {
    // A curve given its bend automatically: glued like a straight line, then bent again.
    const bow = n === 3 && !!el.customData?.bow;
    if (sOk) {
      const from = (n === 2 || bow) && eOk ? anchorWorld(eOk, el.endBinding!) : world[1];
      world[0] = clearLabel(gluePoint(sOk, el.startBinding!, from), from, startLabel, sg);
    }
    if (eOk) {
      const from = bow ? (sOk ? anchorWorld(sOk, el.startBinding!) : world[0]) : world[n - 2];
      world[n - 1] = clearLabel(gluePoint(eOk, el.endBinding!, from), from, endLabel, eg);
    }
    if (bow) world[1] = bowPoint(world[0], world[2]);
  }
  const [cx, cy] = elementCenter(el);
  const pts = world.map(([x, y]) => {
    const [lx, ly] = rotatePoint(x, y, cx, cy, -el.angle);
    return [lx - el.x, ly - el.y] as [number, number];
  });
  const same = pts.length === n && pts.every((p, i) => Math.abs(p[0] - el.points[i][0]) < 0.01 && Math.abs(p[1] - el.points[i][1]) < 0.01);
  if (same) return null;
  return normalizePoints(mutate(el, { points: pts }));
}

/** Re-glue every linear element bound to one of `ids`. */
export function glueArrowsOf(els: readonly DrawElement[], ids: Set<string>, get: (id: string) => DrawElement | undefined): Map<string, DrawElement> {
  const out = new Map<string, DrawElement>();
  if (!ids.size) return out;
  for (const el of els) {
    if (!isLinear(el) || el.isDeleted) continue;
    if (!(el.startBinding && ids.has(el.startBinding.elementId)) && !(el.endBinding && ids.has(el.endBinding.elementId))) continue;
    const g = glueLinear(el, get, els);
    if (g) out.set(el.id, g);
  }
  return out;
}

export function newBinding(target: DrawElement, p: Point, zoom: number): Binding {
  return { elementId: target.id, focus: 0, gap: GAP, fixedPoint: anchorFor(target, p, zoom) };
}

/** The middle point of a gentle bend from a to b: to the left of a→b by 1/7 of the length (at most 70). */
export function bowPoint(a: Point, b: Point): [number, number] {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const len = Math.hypot(dx, dy) || 1;
  const k = Math.min(len / 7, 70) / len;
  return [(a[0] + b[0]) / 2 + dy * k, (a[1] + b[1]) / 2 - dx * k];
}
