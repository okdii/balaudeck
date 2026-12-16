import type { DrawElement, LinearElement, FreeDrawElement } from "./types";
import { distToSegment, rotatePoint, type Point } from "./util";

export type Bounds = [minX: number, minY: number, maxX: number, maxY: number];

export const isLinear = (el: DrawElement): el is LinearElement => el.type === "line" || el.type === "arrow";
export const isPointBased = (el: DrawElement): el is LinearElement | FreeDrawElement =>
  isLinear(el) || el.type === "freedraw";

/** Bounding box of an element's points, relative to (x, y). */
export function pointsBounds(points: [number, number][]): Bounds {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!points.length) return [0, 0, 0, 0];
  return [minX, minY, maxX, maxY];
}

/** Unrotated box in scene coordinates. */
export function elementBox(el: DrawElement): Bounds {
  if (isPointBased(el)) {
    const [a, b, c, d] = pointsBounds(el.points);
    return [el.x + a, el.y + b, el.x + c, el.y + d];
  }
  return [el.x, el.y, el.x + el.width, el.y + el.height];
}

/** Rotation centre (Excalidraw rotates every element around its box centre). */
export function elementCenter(el: DrawElement): Point {
  const [a, b, c, d] = elementBox(el);
  return [(a + c) / 2, (b + d) / 2];
}

/** Axis-aligned bounds including rotation. */
export function elementBounds(el: DrawElement): Bounds {
  const [a, b, c, d] = elementBox(el);
  if (!el.angle) return [a, b, c, d];
  const [cx, cy] = [(a + c) / 2, (b + d) / 2];
  let pts: Point[];
  if (isPointBased(el)) {
    pts = el.points.map(([px, py]) => rotatePoint(el.x + px, el.y + py, cx, cy, el.angle));
  } else {
    pts = [
      [a, b],
      [c, b],
      [c, d],
      [a, d],
    ].map(([px, py]) => rotatePoint(px, py, cx, cy, el.angle));
  }
  return pointsBounds(pts);
}

export function commonBounds(els: readonly DrawElement[]): Bounds | null {
  if (!els.length) return null;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const el of els) {
    const [a, b, c, d] = elementBounds(el);
    minX = Math.min(minX, a);
    minY = Math.min(minY, b);
    maxX = Math.max(maxX, c);
    maxY = Math.max(maxY, d);
  }
  return [minX, minY, maxX, maxY];
}

/** A scene point in the element's own unrotated frame. */
export function toLocal(el: DrawElement, x: number, y: number): Point {
  const [cx, cy] = elementCenter(el);
  return rotatePoint(x, y, cx, cy, -el.angle);
}

function distToPolyline(pts: Point[], x: number, y: number, closed = false): number {
  let best = Infinity;
  const n = pts.length;
  for (let i = 0; i < n - (closed ? 0 : 1); i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[(i + 1) % n];
    best = Math.min(best, distToSegment(x, y, ax, ay, bx, by));
  }
  if (n === 1) best = Math.hypot(x - pts[0][0], y - pts[0][1]);
  return best;
}

function pointInPolygon(pts: Point[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi) inside = !inside;
  }
  return inside;
}

const filled = (el: DrawElement) => el.backgroundColor && el.backgroundColor !== "transparent";

/**
 * Does (x, y) hit the element? Filled shapes, text and images hit anywhere
 * inside; transparent shapes only near their outline (like Excalidraw), so
 * you can click "through" an empty box to what's behind it.
 */
export function hitElement(el: DrawElement, x: number, y: number, tol: number): boolean {
  const [lx, ly] = toLocal(el, x, y);
  const t = tol + el.strokeWidth / 2;
  switch (el.type) {
    case "text":
    case "image":
      return lx >= el.x - t && lx <= el.x + el.width + t && ly >= el.y - t && ly <= el.y + el.height + t;
    case "frame":
    case "magicframe": {
      const onTitle = lx >= el.x && lx <= el.x + Math.max(60, el.width) && ly >= el.y - 24 && ly <= el.y;
      const rect: Point[] = [
        [el.x, el.y],
        [el.x + el.width, el.y],
        [el.x + el.width, el.y + el.height],
        [el.x, el.y + el.height],
      ];
      return onTitle || distToPolyline(rect, lx, ly, true) <= t;
    }
    case "rectangle": {
      const rect: Point[] = [
        [el.x, el.y],
        [el.x + el.width, el.y],
        [el.x + el.width, el.y + el.height],
        [el.x, el.y + el.height],
      ];
      if (filled(el) && pointInPolygon(rect, lx, ly)) return true;
      return distToPolyline(rect, lx, ly, true) <= t;
    }
    case "diamond": {
      const { x: ex, y: ey, width: w, height: h } = el;
      const poly: Point[] = [
        [ex + w / 2, ey],
        [ex + w, ey + h / 2],
        [ex + w / 2, ey + h],
        [ex, ey + h / 2],
      ];
      if (filled(el) && pointInPolygon(poly, lx, ly)) return true;
      return distToPolyline(poly, lx, ly, true) <= t;
    }
    case "ellipse": {
      const a = Math.abs(el.width) / 2;
      const b = Math.abs(el.height) / 2;
      const cx = el.x + el.width / 2;
      const cy = el.y + el.height / 2;
      if (a < 1 || b < 1) return Math.hypot(lx - cx, ly - cy) <= t + Math.max(a, b);
      const nx = (lx - cx) / a;
      const ny = (ly - cy) / b;
      const r = Math.hypot(nx, ny);
      if (filled(el) && r <= 1) return true;
      // Distance to the outline, approximated along the ray from the centre.
      const ex = cx + (nx / (r || 1)) * a;
      const ey = cy + (ny / (r || 1)) * b;
      return Math.hypot(lx - ex, ly - ey) <= t;
    }
    case "line":
    case "arrow":
    case "freedraw": {
      const pts = el.points.map(([px, py]) => [el.x + px, el.y + py] as Point);
      const closed = el.type === "line" && !!el.polygon;
      if (closed && filled(el) && pointInPolygon(pts, lx, ly)) return true;
      return distToPolyline(pts, lx, ly, closed) <= t + (el.type === "freedraw" ? el.strokeWidth * 2 : 0);
    }
    default:
      return false;
  }
}

/** Is the element's whole rotated box inside the rectangle? (marquee selection) */
export function insideBox(el: DrawElement, box: Bounds): boolean {
  const [a, b, c, d] = elementBounds(el);
  return a >= box[0] && b >= box[1] && c <= box[2] && d <= box[3];
}

export function boundsIntersect(a: Bounds, b: Bounds): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/** Translate the free coordinate of an element's points so points[0] is [0,0]
 *  and (x, y, width, height) match the points' box. */
export function normalizePoints<T extends LinearElement | FreeDrawElement>(el: T): T {
  if (!el.points.length) return el;
  const [ox, oy] = el.points[0];
  const points = el.points.map(([px, py]) => [px - ox, py - oy] as [number, number]);
  const [a, b, c, d] = pointsBounds(points);
  return { ...el, x: el.x + ox, y: el.y + oy, points, width: c - a, height: d - b };
}
