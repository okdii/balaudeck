// Rough.js drawables per element, cached by element object (elements are
// immutable, so a changed element is a new object and gets a new shape).

import rough from "roughjs";
import type { Drawable, Options } from "roughjs/bin/core";
import { getStroke } from "perfect-freehand";
import type { Arrowhead, DrawElement, FreeDrawElement, LinearElement } from "./types";
import { jumpPath, type Jump } from "./jumps";

const gen = rough.generator();

export interface ElementShape {
  drawables: Drawable[];
  /** Freedraw outline (filled with the stroke colour). */
  freedraw?: { path: Path2D; d: string };
}

const cache = new WeakMap<DrawElement, ElementShape>();

const isTransparent = (c: string) => !c || c === "transparent" || c === "#00000000";

function adjustRoughness(el: DrawElement): number {
  const r = el.roughness;
  const max = Math.max(Math.abs(el.width), Math.abs(el.height));
  const min = Math.min(Math.abs(el.width), Math.abs(el.height));
  if ((min >= 20 && max >= 50) || r === 0) return r;
  return Math.min(r / (max < 10 ? 3 : 2), 2.5);
}

function options(el: DrawElement, fillable: boolean): Options {
  const dashed = el.strokeStyle === "dashed";
  const dotted = el.strokeStyle === "dotted";
  const o: Options = {
    seed: el.seed,
    strokeLineDash: dashed ? [8, 8 + el.strokeWidth] : dotted ? [1.5, 6 + el.strokeWidth] : undefined,
    disableMultiStroke: el.strokeStyle !== "solid",
    strokeWidth: el.strokeStyle !== "solid" ? el.strokeWidth + 0.5 : el.strokeWidth,
    fillWeight: el.strokeWidth / 2,
    hachureGap: el.strokeWidth * 4,
    roughness: adjustRoughness(el),
    stroke: isTransparent(el.strokeColor) ? "none" : el.strokeColor,
    preserveVertices: el.roughness < 2,
  };
  if (fillable && !isTransparent(el.backgroundColor)) {
    o.fill = el.backgroundColor;
    o.fillStyle = el.fillStyle;
  }
  return o;
}

/** Excalidraw's corner radius: adaptive (type 3) caps at 32px, proportional is 25%. */
export function cornerRadius(size: number, el: DrawElement): number {
  if (!el.roundness) return 0;
  if (el.roundness.type === 3) {
    const fixed = el.roundness.value ?? 32;
    return size <= fixed / 0.25 ? size * 0.25 : fixed;
  }
  return size * 0.25;
}

function rectPath(w: number, h: number, r: number): string {
  return `M ${r} 0 L ${w - r} 0 Q ${w} 0, ${w} ${r} L ${w} ${h - r} Q ${w} ${h}, ${w - r} ${h} L ${r} ${h} Q 0 ${h}, 0 ${h - r} L 0 ${r} Q 0 0, ${r} 0`;
}

function diamondPath(w: number, h: number, el: DrawElement): string {
  const tx = w / 2,
    ry = h / 2;
  const vr = cornerRadius(Math.abs(tx), el) * 0.6;
  const hr = cornerRadius(Math.abs(ry), el) * 0.6;
  return `M ${tx + vr} ${hr} L ${w - vr} ${ry - hr} C ${w} ${ry}, ${w} ${ry}, ${w - vr} ${ry + hr} L ${tx + vr} ${h - hr} C ${tx} ${h}, ${tx} ${h}, ${tx - vr} ${h - hr} L ${vr} ${ry + hr} C 0 ${ry}, 0 ${ry}, ${vr} ${ry - hr} L ${tx - vr} ${hr} C ${tx} 0, ${tx} 0, ${tx + vr} ${hr}`;
}

function arrowheadSize(head: Arrowhead): number {
  return head === "arrow" ? 25 : head === "diamond" || head === "diamond_outline" ? 12 : head === "bar" ? 15 : 15;
}

function arrowheadDrawables(el: LinearElement, head: Arrowhead, atEnd: boolean, o: Options): Drawable[] {
  const pts = el.points;
  if (pts.length < 2) return [];
  const tip = atEnd ? pts[pts.length - 1] : pts[0];
  // Direction from the previous distinct point.
  let prev = atEnd ? pts[pts.length - 2] : pts[1];
  for (let i = atEnd ? pts.length - 2 : 1; atEnd ? i >= 0 : i < pts.length; atEnd ? i-- : i++) {
    if (Math.hypot(pts[i][0] - tip[0], pts[i][1] - tip[1]) > 0.5) {
      prev = pts[i];
      break;
    }
  }
  const dx = tip[0] - prev[0];
  const dy = tip[1] - prev[1];
  const segLen = Math.hypot(dx, dy) || 1;
  const ux = dx / segLen,
    uy = dy / segLen;
  const total = pts.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);
  // Thin lines get smaller heads so they stay in proportion.
  const thin = el.strokeWidth <= 1 ? 0.6 : el.strokeWidth < 2 ? 0.8 : 1;
  const size = Math.min((arrowheadSize(head) + el.strokeWidth) * thin, total * (head === "arrow" ? 0.4 : 0.6));
  const [tx, ty] = tip;
  const headOpts: Options = { ...o, fill: undefined, strokeLineDash: undefined, disableMultiStroke: true };
  const filledOpts: Options = { ...headOpts, fill: el.strokeColor, fillStyle: "solid" };
  const side = (deg: number, len: number): [number, number] => {
    const a = (deg * Math.PI) / 180;
    const c = Math.cos(a),
      s = Math.sin(a);
    // Rotate the backwards unit vector by ±deg.
    const bx = -ux,
      by = -uy;
    return [tx + (bx * c - by * s) * len, ty + (bx * s + by * c) * len];
  };
  switch (head) {
    case "arrow": {
      const [x1, y1] = side(20, size);
      const [x2, y2] = side(-20, size);
      return [gen.line(x1, y1, tx, ty, headOpts), gen.line(x2, y2, tx, ty, headOpts)];
    }
    case "bar": {
      const [x1, y1] = side(90, size / 2);
      const [x2, y2] = side(-90, size / 2);
      return [gen.line(x1, y1, x2, y2, headOpts)];
    }
    case "dot":
    case "circle":
    case "circle_outline": {
      const d = Math.max(size * 0.6, el.strokeWidth * 3);
      const cx = tx - ux * (d / 2),
        cy = ty - uy * (d / 2);
      return [gen.circle(cx, cy, d, head === "circle_outline" ? { ...headOpts, fill: "#ffffff", fillStyle: "solid" } : filledOpts)];
    }
    case "triangle":
    case "triangle_outline": {
      const a = side(25, size);
      const b = side(-25, size);
      return [gen.polygon([[tx, ty], a, b], head === "triangle_outline" ? headOpts : filledOpts)];
    }
    case "diamond":
    case "diamond_outline": {
      const back: [number, number] = [tx - ux * size * 2, ty - uy * size * 2];
      const a = side(25, size * 1.1);
      const b = side(-25, size * 1.1);
      return [gen.polygon([[tx, ty], a, back, b], head === "diamond_outline" ? headOpts : filledOpts)];
    }
    default:
      return [];
  }
}

export function freedrawOutline(el: FreeDrawElement): { path: Path2D; d: string } {
  const input = el.points.map(([x, y], i) => [x, y, el.pressures[i] ?? 0.5]);
  const stroke = getStroke(input, {
    size: el.strokeWidth * 4.25,
    thinning: 0.6,
    smoothing: 0.5,
    streamline: 0.5,
    easing: (t) => Math.sin((t * Math.PI) / 2),
    simulatePressure: el.simulatePressure,
    last: true,
  });
  if (!stroke.length) return { path: new Path2D(), d: "" };
  const avg = (a: number, b: number) => (a + b) / 2;
  let d = `M ${stroke[0][0].toFixed(2)} ${stroke[0][1].toFixed(2)} Q`;
  for (let i = 0; i < stroke.length; i++) {
    const [x0, y0] = stroke[i];
    const [x1, y1] = stroke[(i + 1) % stroke.length];
    d += ` ${x0.toFixed(2)} ${y0.toFixed(2)} ${avg(x0, x1).toFixed(2)} ${avg(y0, y1).toFixed(2)}`;
  }
  d += " Z";
  return { path: new Path2D(d), d };
}

/** Drawables in element-local coordinates (origin = element x/y). */
export function shapeOf(el: DrawElement): ElementShape {
  const hit = cache.get(el);
  if (hit) return hit;
  let shape: ElementShape;
  const w = el.width,
    h = el.height;
  switch (el.type) {
    case "rectangle": {
      const o = options(el, true);
      if (el.customData?.shape === "database") {
        const ry = Math.max(4, Math.min(Math.abs(h) * 0.16, Math.abs(w) * 0.25, 28)) * Math.sign(h || 1);
        const rx = w / 2;
        const body = `M 0 ${ry} L 0 ${h - ry} A ${rx} ${ry} 0 0 0 ${w} ${h - ry} L ${w} ${ry} A ${rx} ${ry} 0 0 0 0 ${ry} Z`;
        shape = { drawables: [gen.path(body, o), gen.ellipse(w / 2, ry, w, ry * 2, { ...o, curveFitting: 1 })] };
        break;
      }
      const r = cornerRadius(Math.min(Math.abs(w), Math.abs(h)), el);
      shape = { drawables: [r ? gen.path(rectPath(w, h, r), o) : gen.rectangle(0, 0, w, h, o)] };
      break;
    }
    case "diamond": {
      const o = options(el, true);
      shape = {
        drawables: [
          el.roundness
            ? gen.path(diamondPath(w, h, el), o)
            : gen.polygon(
                [
                  [w / 2, 0],
                  [w, h / 2],
                  [w / 2, h],
                  [0, h / 2],
                ],
                o,
              ),
        ],
      };
      break;
    }
    case "ellipse":
      shape = { drawables: [gen.ellipse(w / 2, h / 2, w, h, { ...options(el, true), curveFitting: 1 })] };
      break;
    case "line":
    case "arrow": {
      const o = options(el, el.type === "line" && !!el.polygon);
      const pts = el.points;
      const main =
        el.type === "line" && el.polygon
          ? gen.polygon(pts, o)
          : el.roundness && pts.length > 2 && !el.elbowed
            ? gen.curve(pts, o)
            : gen.linearPath(pts, o);
      const drawables = [main];
      if (el.type === "arrow") {
        if (el.startArrowhead) drawables.push(...arrowheadDrawables(el, el.startArrowhead, false, o));
        if (el.endArrowhead) drawables.push(...arrowheadDrawables(el, el.endArrowhead, true, o));
      }
      shape = { drawables };
      break;
    }
    case "freedraw":
      shape = { drawables: [], freedraw: freedrawOutline(el) };
      break;
    default:
      shape = { drawables: [] };
  }
  cache.set(el, shape);
  return shape;
}

const jumpCache = new WeakMap<DrawElement, { key: string; shape: ElementShape }>();

/** A line's drawables with hops over the lines it crosses. */
export function shapeWithJumps(el: LinearElement, jumps: Jump[]): ElementShape {
  const key = jumps.map((j) => `${j.seg}:${j.t.toFixed(4)}`).join(",");
  const hit = jumpCache.get(el);
  if (hit && hit.key === key) return hit.shape;
  const base = shapeOf(el);
  const o = options(el, false);
  const shape = { drawables: [gen.path(jumpPath(el, jumps), o), ...base.drawables.slice(1)] };
  jumpCache.set(el, { key, shape });
  return shape;
}

export { gen as roughGenerator };

const outlines = new WeakMap<DrawElement, Path2D | null>();

/** Precise (non-rough) outline of a rectangle, diamond or ellipse, in element space. */
export function outlinePath(el: DrawElement): Path2D | null {
  if (outlines.has(el)) return outlines.get(el)!;
  const d = outlineD(el);
  const p = d ? new Path2D(d) : null;
  outlines.set(el, p);
  return p;
}

/** SVG path data for the same outline. */
export function outlineD(el: DrawElement): string | null {
  const w = el.width,
    h = el.height;
  if (el.type === "rectangle") {
    if (el.customData?.shape === "database") {
      const ry = Math.max(4, Math.min(Math.abs(h) * 0.16, Math.abs(w) * 0.25, 28)) * Math.sign(h || 1);
      const rx = w / 2;
      return `M 0 ${ry} L 0 ${h - ry} A ${rx} ${ry} 0 0 0 ${w} ${h - ry} L ${w} ${ry} A ${rx} ${ry} 0 0 0 0 ${ry} Z`;
    }
    const r = cornerRadius(Math.min(Math.abs(w), Math.abs(h)), el);
    return r ? rectPath(w, h, r) : `M 0 0 L ${w} 0 L ${w} ${h} L 0 ${h} Z`;
  }
  if (el.type === "diamond") return el.roundness ? diamondPath(w, h, el) : `M ${w / 2} 0 L ${w} ${h / 2} L ${w / 2} ${h} L 0 ${h / 2} Z`;
  if (el.type === "ellipse") {
    const rx = Math.abs(w) / 2,
      ry = Math.abs(h) / 2;
    return `M 0 ${ry} A ${rx} ${ry} 0 1 0 ${2 * rx} ${ry} A ${rx} ${ry} 0 1 0 0 ${ry} Z`;
  }
  return null;
}
