// Canvas + SVG rendering of a scene.

import rough from "roughjs";
import type { RoughCanvas } from "roughjs/bin/canvas";
import type { BinaryFiles, DrawElement, TextElement, Viewport } from "./types";
import { outlinePath, outlineD, shapeOf, shapeWithJumps } from "./shapes";
import { fxOf, isDarkColor, mix, type Pattern } from "./themes";
import type { Drawable } from "roughjs/bin/core";
import { lineJumps, type Jump } from "./jumps";
import { isControlPlane, k8sStatus, podStates } from "./k8s";
import { boundsIntersect, commonBounds, elementBounds, elementCenter, type Bounds } from "./geometry";
import { fontCss, fontString } from "./fonts";
import { darkCompensate, darkIsoDataURL } from "./iso";
import { downSets } from "./sim";

// ---------------------------------------------------------------- images

const images = new Map<string, HTMLImageElement>();
const loading = new Set<string>();

/** Decoded <img> for a file id; kicks off decoding and calls `onLoad` when ready. */
export function imageFor(fileId: string | null, files: BinaryFiles, onLoad: () => void): HTMLImageElement | null {
  if (!fileId) return null;
  const f = files[fileId];
  if (!f) return null;
  const key = fileId + ":" + f.dataURL.length;
  const img = images.get(key);
  if (img) return img.complete && img.naturalWidth ? img : null;
  if (!loading.has(key)) {
    loading.add(key);
    const el = new Image();
    el.onload = () => {
      loading.delete(key);
      onLoad();
    };
    el.onerror = () => loading.delete(key);
    el.src = f.dataURL;
    images.set(key, el);
  }
  return null;
}

/** Decode every image in the files map (before an export). */
export async function preloadImages(files: BinaryFiles, dark = false): Promise<void> {
  const all: BinaryFiles = { ...files };
  if (dark) for (const [id, f] of Object.entries(files)) if (id.startsWith("iso-")) all[id + ":dk"] = { ...f, dataURL: darkIsoDataURL(f.dataURL) };
  await Promise.all(
    Object.keys(all).map(
      (id) =>
        new Promise<void>((res) => {
          if (imageFor(id, all, res)) res();
          setTimeout(res, 3000);
        }),
    ),
  );
}

// ---------------------------------------------------------------- canvas

/** Pattern colours for a light or dark canvas. */
function patternInk(dark: boolean) {
  return dark ? { minor: "rgba(255,255,255,0.07)", major: "rgba(255,255,255,0.15)", dot: "rgba(255,255,255,0.22)" } : { minor: "rgba(128,128,128,0.1)", major: "rgba(128,128,128,0.22)", dot: "rgba(110,110,120,0.35)" };
}

/**
 * Canvas pattern (grid lines, dots or isometric guides) over `view`, drawn in
 * scene space. `unit` is one screen pixel in scene units.
 */
export function drawPattern(ctx: CanvasRenderingContext2D, pattern: Pattern, size: number, view: Bounds, unit: number, dark: boolean) {
  if (pattern === "none" || size <= 0) return;
  const ink = patternInk(dark);
  const [x0, y0, x1, y1] = view;
  ctx.save();
  ctx.lineWidth = unit;
  if (pattern === "lines") {
    if (size / unit < 6) return ctx.restore();
    for (const major of [false, true]) {
      ctx.strokeStyle = major ? ink.major : ink.minor;
      ctx.beginPath();
      for (let i = Math.ceil(x0 / size); i * size <= x1; i++) {
        if ((i % 5 === 0) !== major) continue;
        ctx.moveTo(i * size, y0);
        ctx.lineTo(i * size, y1);
      }
      for (let j = Math.ceil(y0 / size); j * size <= y1; j++) {
        if ((j % 5 === 0) !== major) continue;
        ctx.moveTo(x0, j * size);
        ctx.lineTo(x1, j * size);
      }
      ctx.stroke();
    }
  } else if (pattern === "dots") {
    let step = size;
    while (step / unit < 12) step *= 2;
    const r = Math.max(1, Math.min(1.6, (step / unit) * 0.06)) * unit;
    ctx.fillStyle = ink.dot;
    ctx.beginPath();
    for (let i = Math.ceil(x0 / step); i * step <= x1; i++)
      for (let j = Math.ceil(y0 / step); j * step <= y1; j++) {
        ctx.moveTo(i * step + r, j * step);
        ctx.arc(i * step, j * step, r, 0, Math.PI * 2);
      }
    ctx.fill();
  } else {
    const step = size * 2;
    if (step / unit < 10) return ctx.restore();
    const t = Math.tan(Math.PI / 6);
    ctx.strokeStyle = dark ? ink.major : "rgba(128,128,128,0.13)";
    ctx.beginPath();
    for (const sgn of [1, -1]) {
      // Lines y = sgn·t·x + c.
      const cs = [y0 - sgn * t * x0, y0 - sgn * t * x1, y1 - sgn * t * x0, y1 - sgn * t * x1];
      for (let k = Math.ceil(Math.min(...cs) / step); k * step <= Math.max(...cs); k++) {
        const c = k * step;
        ctx.moveTo(x0, sgn * t * x0 + c);
        ctx.lineTo(x1, sgn * t * x1 + c);
      }
    }
    ctx.stroke();
  }
  ctx.restore();
}

/** The same pattern as SVG markup over `view`. */
function svgPattern(pattern: Pattern, size: number, view: Bounds, dark: boolean, ox: number, oy: number): string {
  if (pattern === "none" || size <= 0) return "";
  const ink = patternInk(dark);
  const [x0, y0, x1, y1] = view;
  const f = (v: number) => +v.toFixed(2);
  if (pattern === "dots") {
    let d = "";
    for (let i = Math.ceil(x0 / size); i * size <= x1; i++)
      for (let j = Math.ceil(y0 / size); j * size <= y1; j++) d += `M${f(i * size + ox - 1.2)} ${f(j * size + oy)}a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0 -2.4 0`;
    return `<path d="${d}" fill="${ink.dot}"/>`;
  }
  if (pattern === "lines") {
    let minor = "",
      major = "";
    for (let i = Math.ceil(x0 / size); i * size <= x1; i++) {
      const seg = `M${f(i * size + ox)} ${f(y0 + oy)}V${f(y1 + oy)}`;
      if (i % 5 === 0) major += seg;
      else minor += seg;
    }
    for (let j = Math.ceil(y0 / size); j * size <= y1; j++) {
      const seg = `M${f(x0 + ox)} ${f(j * size + oy)}H${f(x1 + ox)}`;
      if (j % 5 === 0) major += seg;
      else minor += seg;
    }
    return `<path d="${minor}" stroke="${ink.minor}" stroke-width="1" fill="none"/><path d="${major}" stroke="${ink.major}" stroke-width="1" fill="none"/>`;
  }
  const step = size * 2,
    t = Math.tan(Math.PI / 6);
  let d = "";
  for (const sgn of [1, -1]) {
    const cs = [y0 - sgn * t * x0, y0 - sgn * t * x1, y1 - sgn * t * x0, y1 - sgn * t * x1];
    for (let k = Math.ceil(Math.min(...cs) / step); k * step <= Math.max(...cs); k++) {
      const c = k * step;
      d += `M${f(x0 + ox)} ${f(sgn * t * x0 + c + oy)}L${f(x1 + ox)} ${f(sgn * t * x1 + c + oy)}`;
    }
  }
  return `<path d="${d}" stroke="${dark ? ink.major : "rgba(128,128,128,0.13)"}" stroke-width="1" fill="none"/>`;
}

function drawText(ctx: CanvasRenderingContext2D, el: TextElement) {
  ctx.fillStyle = el.strokeColor;
  ctx.font = fontString(el.fontSize, el.fontFamily);
  ctx.textBaseline = "middle";
  ctx.textAlign = el.textAlign === "center" ? "center" : el.textAlign === "right" ? "right" : "left";
  const lh = el.fontSize * el.lineHeight;
  const x = el.textAlign === "center" ? el.width / 2 : el.textAlign === "right" ? el.width : 0;
  el.text.split("\n").forEach((line, i) => ctx.fillText(line, x, i * lh + lh / 2));
}

export interface RenderOpts {
  files: BinaryFiles;
  onImageLoad: () => void;
  /** Element ids drawn faded (eraser preview). */
  faded?: Set<string>;
  /** Element ids skipped (text being edited). */
  hidden?: Set<string>;
  /** Draw frame titles (off for exports). */
  frameTitles?: boolean;
  /** The canvas is shown through the dark-mode invert filter: pre-compensate isometric icons. */
  reinvert?: boolean;
  /** Simulation nodes switched off, and the arrows touching them: drawn greyed out. */
  down?: Set<string>;
  /** Line id → hops over lines it crosses. */
  jumps?: Map<string, Jump[]>;
  zoom: number;
  /** Device pixels per scene unit (shadow blur ignores the transform). */
  fxScale?: number;
  /** Canvas colour (silhouettes under hachure fills). */
  canvasBg?: string;
}

const noFill = (d: Drawable): Drawable => ({ ...d, sets: d.sets.filter((s) => s.type === "path") });
const clear = (c: string) => !c || c === "transparent" || c === "#00000000";

/** Effects drawn under an element: drop shadow and glow silhouettes. */
function drawFxUnder(ctx: CanvasRenderingContext2D, el: DrawElement, o: RenderOpts, path: Path2D) {
  const fx = fxOf(el);
  const k = o.fxScale ?? o.zoom;
  const filled = !clear(el.backgroundColor);
  const silhouette = () => {
    if (filled) {
      ctx.fillStyle = el.fillStyle === "solid" ? el.backgroundColor : o.canvasBg ?? "#ffffff";
      ctx.fill(path);
    }
    if (!clear(el.strokeColor) && (fx.glow || !filled)) {
      ctx.strokeStyle = el.strokeColor;
      ctx.lineWidth = el.strokeWidth;
      ctx.stroke(path);
    }
  };
  if (fx.shadow) {
    ctx.save();
    ctx.shadowColor = o.reinvert ? "rgba(255,255,255,0.5)" : "rgba(15,20,40,0.22)";
    ctx.shadowBlur = 16 * k;
    ctx.shadowOffsetY = 6 * k;
    silhouette();
    ctx.restore();
  }
  if (fx.card) {
    ctx.save();
    ctx.shadowColor = o.reinvert ? "rgba(255,255,255,0.45)" : "rgba(20,24,32,0.18)";
    ctx.shadowBlur = 1.5 * k;
    ctx.shadowOffsetX = 2 * k;
    ctx.shadowOffsetY = 2.5 * k;
    silhouette();
    ctx.restore();
  }
  if (fx.glow) {
    ctx.save();
    ctx.shadowColor = clear(el.strokeColor) ? el.backgroundColor : el.strokeColor;
    ctx.shadowBlur = 20 * k;
    silhouette();
    ctx.restore();
  }
}

/** Gradient fill: the fill colour easing into the stroke hue. */
function gradientFill(ctx: CanvasRenderingContext2D, el: DrawElement, path: Path2D) {
  const g = ctx.createLinearGradient(0, 0, el.width, el.height);
  g.addColorStop(0, el.backgroundColor);
  g.addColorStop(1, mix(el.backgroundColor, clear(el.strokeColor) ? "#000000" : el.strokeColor, 0.35));
  ctx.fillStyle = g;
  ctx.fill(path);
}

/** Rough drawables with BalauDeck effects (shadow, glow, gradient). */
function drawRoughFx(ctx: CanvasRenderingContext2D, rc: RoughCanvas, el: DrawElement, o: RenderOpts) {
  const ds = drawablesOf(el, o.jumps);
  const fx = fxOf(el);
  if (!fx.shadow && !fx.glow && !fx.gradient && !fx.card) {
    for (const d of ds) rc.draw(d);
    return;
  }
  const path = outlinePath(el);
  if (!path) {
    // Lines and arrows: the effect follows the stroke itself.
    const k = o.fxScale ?? o.zoom;
    ctx.save();
    if (fx.glow) {
      ctx.shadowColor = el.strokeColor;
      ctx.shadowBlur = 14 * k;
    } else if (fx.shadow || fx.card) {
      ctx.shadowColor = o.reinvert ? "rgba(255,255,255,0.5)" : "rgba(15,20,40,0.25)";
      ctx.shadowBlur = 8 * k;
      ctx.shadowOffsetY = 4 * k;
    }
    for (const d of ds) rc.draw(d);
    ctx.restore();
    return;
  }
  drawFxUnder(ctx, el, o, path);
  if (fx.gradient && el.fillStyle === "solid" && !clear(el.backgroundColor)) {
    gradientFill(ctx, el, path);
    for (const d of ds) rc.draw(noFill(d));
  } else for (const d of ds) rc.draw(d);
}

/** Shadow or glow for pictures (follows the image's alpha) and free text. */
function setPictureFx(ctx: CanvasRenderingContext2D, el: DrawElement, o: RenderOpts, color: string) {
  const fx = fxOf(el);
  const k = o.fxScale ?? o.zoom;
  if (fx.glow) {
    ctx.shadowColor = color;
    ctx.shadowBlur = (el.type === "text" ? 10 : 18) * k;
  } else if (fx.card && el.type === "image") {
    ctx.shadowColor = o.reinvert ? "rgba(255,255,255,0.45)" : "rgba(20,24,32,0.2)";
    ctx.shadowBlur = 2 * k;
    ctx.shadowOffsetX = 2 * k;
    ctx.shadowOffsetY = 2.5 * k;
  } else if (fx.shadow) {
    ctx.shadowColor = o.reinvert ? "rgba(255,255,255,0.5)" : "rgba(15,20,40,0.25)";
    ctx.shadowBlur = 12 * k;
    ctx.shadowOffsetY = 5 * k;
  }
}

/** Drawables for an element, with line hops when it has any. */
function drawablesOf(el: DrawElement, jumps?: Map<string, Jump[]>) {
  const j = (el.type === "arrow" || el.type === "line") && jumps?.get(el.id);
  return j ? shapeWithJumps(el, j).drawables : shapeOf(el).drawables;
}

/** Arrow/line id → box of its label, so the line can leave a gap there. */
function labelGaps(els: readonly DrawElement[]): Map<string, Bounds> {
  const out = new Map<string, Bounds>();
  const lines = new Set(els.filter((e) => !e.isDeleted && (e.type === "arrow" || e.type === "line")).map((e) => e.id));
  for (const t of els) {
    if (t.type !== "text" || t.isDeleted || !t.containerId || !lines.has(t.containerId) || !t.text.trim()) continue;
    const p = 4;
    out.set(t.containerId, [t.x - p, t.y - p / 2, t.x + t.width + p, t.y + t.height + p / 2]);
  }
  return out;
}

/** Draw a line with a hole where its label sits (no strike-through text). */
function drawWithGap(ctx: CanvasRenderingContext2D, gap: Bounds | undefined, draw: () => void) {
  if (!gap) return draw();
  ctx.save();
  ctx.beginPath();
  ctx.rect(-1e7, -1e7, 2e7, 2e7);
  ctx.rect(gap[0], gap[1], gap[2] - gap[0], gap[3] - gap[1]);
  ctx.clip("evenodd");
  try {
    draw();
  } finally {
    ctx.restore();
  }
}

export function drawElement(ctx: CanvasRenderingContext2D, rc: RoughCanvas, el: DrawElement, o: RenderOpts) {
  ctx.save();
  ctx.globalAlpha = (el.opacity / 100) * (o.faded?.has(el.id) ? 0.25 : 1) * (o.down?.has(el.id) ? 0.3 : 1);
  if (el.angle) {
    const [cx, cy] = elementCenter(el);
    ctx.translate(cx, cy);
    ctx.rotate(el.angle);
    ctx.translate(-cx, -cy);
  }
  ctx.translate(el.x, el.y);
  switch (el.type) {
    case "text":
      setPictureFx(ctx, el, o, el.strokeColor);
      drawText(ctx, el);
      break;
    case "image": {
      const src = o.reinvert && el.customData?.iso && el.fileId && o.files[el.fileId] ? o.files[el.fileId] : null;
      const img = src
        ? imageFor(el.fileId + ":dk", { [el.fileId + ":dk"]: { ...src, dataURL: darkIsoDataURL(src.dataURL) } }, o.onImageLoad)
        : imageFor(el.fileId, o.files, o.onImageLoad);
      if (img) {
        ctx.save();
        setPictureFx(ctx, el, o, ((el.customData?.iso as { color?: string } | undefined)?.color) ?? "#ffffff");
        ctx.scale(el.scale[0], el.scale[1]);
        ctx.drawImage(img, el.scale[0] < 0 ? -el.width : 0, el.scale[1] < 0 ? -el.height : 0, el.width, el.height);
        ctx.restore();
      } else {
        ctx.fillStyle = "rgba(128,128,128,0.15)";
        ctx.fillRect(0, 0, el.width, el.height);
      }
      break;
    }
    case "frame":
    case "magicframe": {
      // Tinted frames (group boxes from AI diagrams) keep their colours.
      const tinted = el.backgroundColor && el.backgroundColor !== "transparent";
      ctx.strokeStyle = tinted ? el.strokeColor : "#bbb";
      ctx.lineWidth = 2 / o.zoom;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(0, 0, el.width, el.height, 8 / o.zoom);
      else ctx.rect(0, 0, el.width, el.height);
      if (tinted) {
        ctx.save();
        ctx.globalAlpha *= 0.22;
        ctx.fillStyle = el.backgroundColor;
        ctx.fill();
        ctx.restore();
        if (el.strokeStyle === "dashed") ctx.setLineDash([8 / o.zoom, 6 / o.zoom]);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      // Group names are part of the diagram, so they stay in exports too.
      if (o.frameTitles !== false || tinted) {
        ctx.fillStyle = tinted ? el.strokeColor : "#999";
        ctx.font = `${14 / o.zoom}px system-ui, sans-serif`;
        ctx.textBaseline = "bottom";
        ctx.fillText(el.name || "Frame", 0, -6 / o.zoom);
      }
      break;
    }
    case "freedraw": {
      const s = shapeOf(el);
      ctx.fillStyle = el.strokeColor;
      if (s.freedraw) ctx.fill(s.freedraw.path);
      break;
    }
    default:
      drawRoughFx(ctx, rc, el, o);
  }
  ctx.restore();
}

export interface StaticRender {
  canvas: HTMLCanvasElement;
  elements: readonly DrawElement[];
  vp: Viewport;
  width: number;
  height: number;
  dpr: number;
  background: string;
  gridSize: number | null;
  pattern?: Pattern;
  opts: Omit<RenderOpts, "zoom">;
  onError?: (el: DrawElement, e: unknown) => void;
}

export function renderStatic(r: StaticRender) {
  const ctx = r.canvas.getContext("2d")!;
  const { vp, dpr } = r;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, r.width, r.height);
  ctx.fillStyle = r.background;
  ctx.fillRect(0, 0, r.width, r.height);
  ctx.setTransform(dpr * vp.zoom, 0, 0, dpr * vp.zoom, dpr * vp.zoom * vp.scrollX, dpr * vp.zoom * vp.scrollY);
  const view: Bounds = [-vp.scrollX, -vp.scrollY, -vp.scrollX + r.width / vp.zoom, -vp.scrollY + r.height / vp.zoom];
  if (r.gridSize && r.pattern && r.pattern !== "none") drawPattern(ctx, r.pattern, r.gridSize, view, 1 / vp.zoom, isDarkColor(r.background));
  const rc = rough.canvas(r.canvas);
  const gaps = labelGaps(r.elements);
  const down = downSets(r.elements);
  const pods = podStates(r.elements);
  const dim = new Set(down?.dim ?? []);
  for (const id of pods.keys()) {
    const el = r.elements.find((e) => e.id === id);
    const gid = el?.groupIds[el.groupIds.length - 1];
    dim.add(id);
    if (gid) for (const m of r.elements) if (m.groupIds.includes(gid)) dim.add(m.id);
  }
  const opts = { ...r.opts, jumps: lineJumps(r.elements), ...(dim.size ? { down: dim } : {}) };
  for (const el of r.elements) {
    if (el.isDeleted || r.opts.hidden?.has(el.id)) continue;
    const b = elementBounds(el);
    const pad = 50;
    if (!boundsIntersect([b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad], view)) continue;
    try {
      drawWithGap(ctx, r.opts.hidden?.size ? undefined : gaps.get(el.id), () => drawElement(ctx, rc, el, { ...opts, zoom: vp.zoom, fxScale: vp.zoom * dpr, canvasBg: r.background }));
    } catch (e) {
      // One bad element must not blank the whole canvas.
      ctx.restore();
      r.onError?.(el, e);
    }
  }
  if (down) drawDownBadges(ctx, r.elements, down.nodes, down.dim, vp.zoom, !!r.opts.reinvert);
  drawK8sBadges(ctx, r.elements, pods, vp.zoom, !!r.opts.reinvert);
}

function pill(ctx: CanvasRenderingContext2D, text: string, cx: number, cy: number, bg: string, s: number) {
  const fs = 11 * s;
  ctx.font = `700 ${fs}px system-ui, -apple-system, sans-serif`;
  const tw = ctx.measureText(text).width + 14 * s;
  const th = fs + 7 * s;
  ctx.fillStyle = bg;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(cx - tw / 2, cy - th / 2, tw, th, th / 2);
  else ctx.rect(cx - tw / 2, cy - th / 2, tw, th);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, cx, cy + 0.5 * s);
}

/** Pod phases ("Creating", "Unknown") and a lost control-plane quorum. */
function drawK8sBadges(ctx: CanvasRenderingContext2D, els: readonly DrawElement[], pods: Map<string, string>, zoom: number, dark: boolean) {
  const col = (c: string) => (dark ? darkCompensate(c) : c);
  const s = 1 / Math.max(0.35, Math.min(1.5, zoom));
  ctx.save();
  for (const [id, phase] of pods) {
    const el = els.find((e) => e.id === id);
    if (!el) continue;
    const b = elementBounds(el);
    pill(ctx, phase, (b[0] + b[2]) / 2, b[1] + 4 * s, col(phase === "Unknown" ? "#e03131" : "#1c7ed6"), s * 0.9);
  }
  const st = k8sStatus(els);
  if (st && st.cpTotal && !st.quorum) {
    const cps = els.filter((e) => !e.isDeleted && isControlPlane(e));
    const b = commonBounds(cps);
    if (b) pill(ctx, `Control plane lost quorum (${st.cpUp}/${st.cpTotal} up) — no rescheduling`, (b[0] + b[2]) / 2, b[1] - 34 * s, col("#e03131"), s);
  }
  ctx.restore();
}

/** "DOWN" marker over a simulation node that is switched off. */
function drawDownBadges(ctx: CanvasRenderingContext2D, els: readonly DrawElement[], nodes: Set<string>, dim: Set<string>, zoom: number, dark: boolean) {
  const col = (c: string) => (dark ? darkCompensate(c) : c);
  const RED = "#e03131";
  for (const el of els) {
    if (!nodes.has(el.id) || el.isDeleted) continue;
    // The node with its label pill.
    const gid = el.groupIds[el.groupIds.length - 1];
    const parts = els.filter((e) => !e.isDeleted && (e.id === el.id || (gid && e.groupIds.includes(gid) && dim.has(e.id))));
    const b = commonBounds(parts) ?? elementBounds(el);
    const pad = 8;
    const s = 1 / Math.max(0.35, Math.min(1.5, zoom));
    ctx.save();
    ctx.strokeStyle = col(RED);
    ctx.lineWidth = 2 * s;
    ctx.setLineDash([6 * s, 5 * s]);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(b[0] - pad, b[1] - pad, b[2] - b[0] + pad * 2, b[3] - b[1] + pad * 2, 12);
    else ctx.rect(b[0] - pad, b[1] - pad, b[2] - b[0] + pad * 2, b[3] - b[1] + pad * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    // Cross over the icon.
    const ib = elementBounds(el);
    const cx = (ib[0] + ib[2]) / 2,
      cy = (ib[1] + ib[3]) / 2,
      r = Math.min(ib[2] - ib[0], ib[3] - ib[1]) * 0.22;
    ctx.lineWidth = 5 * s;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(cx - r, cy - r);
    ctx.lineTo(cx + r, cy + r);
    ctx.moveTo(cx + r, cy - r);
    ctx.lineTo(cx - r, cy + r);
    ctx.stroke();
    // Pill on the top edge.
    const fs = 12 * s;
    ctx.font = `700 ${fs}px system-ui, -apple-system, sans-serif`;
    const label = "DOWN";
    const tw = ctx.measureText(label).width + 16 * s;
    const th = fs + 8 * s;
    const px = (b[0] + b[2]) / 2 - tw / 2,
      py = b[1] - pad - th / 2;
    ctx.fillStyle = col(RED);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(px, py, tw, th, th / 2);
    else ctx.rect(px, py, tw, th);
    ctx.fill();
    ctx.fillStyle = col("#ffffff");
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, px + tw / 2, py + th / 2 + 0.5 * s);
    ctx.restore();
  }
}

// ---------------------------------------------------------------- export

export interface ExportOpts {
  files: BinaryFiles;
  background: string | null;
  padding?: number;
  scale?: number;
  dark?: boolean;
  /** Canvas pattern behind the drawing (with the background). */
  pattern?: Pattern;
  gridSize?: number | null;
}

/** What the dark canvas does on screen with a CSS filter: invert(93%) hue-rotate(180deg). */
export function darken(d: Uint8ClampedArray) {
  for (let i = 0; i < d.length; i += 4) {
    const r = 237.15 - 0.86 * d[i],
      g = 237.15 - 0.86 * d[i + 1],
      b = 237.15 - 0.86 * d[i + 2];
    d[i] = -0.574 * r + 1.43 * g + 0.144 * b;
    d[i + 1] = 0.426 * r + 0.43 * g + 0.144 * b;
    d[i + 2] = 0.426 * r + 1.43 * g - 0.856 * b;
  }
}

export function exportCanvas(elements: readonly DrawElement[], o: ExportOpts): HTMLCanvasElement {
  const els = elements.filter((e) => !e.isDeleted);
  const pad = o.padding ?? 10;
  const scale = o.scale ?? 2;
  const b = commonBounds(els) ?? [0, 0, 100, 100];
  const w = b[2] - b[0] + pad * 2;
  const h = b[3] - b[1] + pad * 2;
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(w * scale);
  canvas.height = Math.ceil(h * scale);
  const ctx = canvas.getContext("2d")!;
  if (o.background) {
    ctx.fillStyle = o.background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.setTransform(scale, 0, 0, scale, (pad - b[0]) * scale, (pad - b[1]) * scale);
  if (o.background && o.pattern && o.gridSize) drawPattern(ctx, o.pattern, o.gridSize, [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad], 1 / scale, isDarkColor(o.background));
  const rc = rough.canvas(canvas);
  const gaps = labelGaps(els);
  const jumps = lineJumps(els);
  for (const el of els) drawWithGap(ctx, gaps.get(el.id), () => drawElement(ctx, rc, el, { files: o.files, onImageLoad: () => {}, frameTitles: false, reinvert: o.dark, jumps, zoom: 1, fxScale: scale, canvasBg: o.background ?? "#ffffff" }));
  if (o.dark) {
    // By hand: Safari's engine (the Mac and iOS apps) has no canvas filter.
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    darken(img.data);
    ctx.putImageData(img, 0, 0);
  }
  return canvas;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function exportSvg(elements: readonly DrawElement[], o: ExportOpts): string {
  const els = elements.filter((e) => !e.isDeleted);
  const pad = o.padding ?? 10;
  const b = commonBounds(els) ?? [0, 0, 100, 100];
  const w = b[2] - b[0] + pad * 2;
  const h = b[3] - b[1] + pad * 2;
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("xmlns", NS);
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.setAttribute("width", String(w));
  svg.setAttribute("height", String(h));
  if (o.dark) svg.setAttribute("style", "filter: invert(93%) hue-rotate(180deg)");
  if (o.background) {
    const bg = document.createElementNS(NS, "rect");
    bg.setAttribute("width", "100%");
    bg.setAttribute("height", "100%");
    bg.setAttribute("fill", o.background);
    svg.appendChild(bg);
  }
  const rs = rough.svg(svg);
  const jumps = lineJumps(els);
  const ox = pad - b[0],
    oy = pad - b[1];
  if (o.background && o.pattern && o.gridSize) {
    const pg = document.createElementNS(NS, "g");
    pg.innerHTML = svgPattern(o.pattern, o.gridSize, [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad], isDarkColor(o.background), ox, oy);
    svg.appendChild(pg);
  }
  // Effects as SVG filters and gradients.
  const defs = document.createElementNS(NS, "defs");
  svg.appendChild(defs);
  const filters = new Map<string, string>();
  const filter = (key: string, inner: string) => {
    let id = filters.get(key);
    if (!id) {
      id = `bdfx${filters.size}`;
      filters.set(key, id);
      const f = document.createElementNS(NS, "filter");
      f.setAttribute("id", id);
      f.setAttribute("x", "-30%");
      f.setAttribute("y", "-30%");
      f.setAttribute("width", "160%");
      f.setAttribute("height", "160%");
      f.innerHTML = inner;
      defs.appendChild(f);
    }
    return `url(#${id})`;
  };
  let grads = 0;
  for (const el of els) {
    const g = document.createElementNS(NS, "g");
    const [cx, cy] = elementCenter(el);
    const rot = el.angle ? ` rotate(${(el.angle * 180) / Math.PI} ${cx} ${cy})` : "";
    g.setAttribute("transform", `translate(${ox} ${oy})${rot} translate(${el.x} ${el.y})`);
    if (el.opacity !== 100) g.setAttribute("opacity", String(el.opacity / 100));
    const fx = fxOf(el);
    const glowColor = el.type === "image" ? ((el.customData?.iso as { color?: string } | undefined)?.color ?? "#ffffff") : clear(el.strokeColor) ? el.backgroundColor : el.strokeColor;
    const shadows = [
      fx.shadow ? `<feDropShadow dx="0" dy="6" stdDeviation="7" flood-color="#0f1428" flood-opacity="0.22"/>` : "",
      fx.card ? `<feDropShadow dx="2" dy="2.5" stdDeviation="0.75" flood-color="#141820" flood-opacity="0.18"/>` : "",
      fx.glow ? `<feDropShadow dx="0" dy="0" stdDeviation="${el.type === "text" ? 4 : 8}" flood-color="${esc(glowColor)}" flood-opacity="0.9"/>` : "",
    ].filter(Boolean);
    if (shadows.length) g.setAttribute("filter", filter(shadows.join(""), shadows.join("")));
    switch (el.type) {
      case "text": {
        const lh = el.fontSize * el.lineHeight;
        const anchor = el.textAlign === "center" ? "middle" : el.textAlign === "right" ? "end" : "start";
        const x = el.textAlign === "center" ? el.width / 2 : el.textAlign === "right" ? el.width : 0;
        el.text.split("\n").forEach((line, i) => {
          const t = document.createElementNS(NS, "text");
          t.setAttribute("x", String(x));
          t.setAttribute("y", String(i * lh + lh / 2));
          t.setAttribute("font-family", fontCss(el.fontFamily));
          t.setAttribute("font-size", `${el.fontSize}px`);
          t.setAttribute("fill", el.strokeColor);
          t.setAttribute("text-anchor", anchor);
          t.setAttribute("dominant-baseline", "middle");
          t.setAttribute("style", "white-space: pre");
          t.textContent = line;
          g.appendChild(t);
        });
        break;
      }
      case "image": {
        const f = el.fileId ? o.files[el.fileId] : null;
        if (f) {
          const im = document.createElementNS(NS, "image");
          im.setAttribute("href", o.dark && el.customData?.iso ? darkIsoDataURL(f.dataURL) : f.dataURL);
          im.setAttribute("width", String(el.width));
          im.setAttribute("height", String(el.height));
          im.setAttribute("preserveAspectRatio", "none");
          g.appendChild(im);
        }
        break;
      }
      case "frame":
      case "magicframe": {
        const r = document.createElementNS(NS, "rect");
        r.setAttribute("width", String(el.width));
        r.setAttribute("height", String(el.height));
        r.setAttribute("rx", "8");
        const tinted = el.backgroundColor && el.backgroundColor !== "transparent";
        r.setAttribute("fill", tinted ? el.backgroundColor : "none");
        if (tinted) {
          r.setAttribute("fill-opacity", "0.22");
          if (el.strokeStyle === "dashed") r.setAttribute("stroke-dasharray", "8 6");
        }
        r.setAttribute("stroke", tinted ? el.strokeColor : "#bbb");
        r.setAttribute("stroke-width", "2");
        g.appendChild(r);
        if (tinted && el.name) {
          const t = document.createElementNS(NS, "text");
          t.setAttribute("y", "-6");
          t.setAttribute("fill", el.strokeColor);
          t.setAttribute("font-size", "14");
          t.setAttribute("font-family", "system-ui, sans-serif");
          t.textContent = el.name;
          g.appendChild(t);
        }
        break;
      }
      case "freedraw": {
        const s = shapeOf(el);
        const p = document.createElementNS(NS, "path");
        p.setAttribute("d", s.freedraw?.d ?? "");
        p.setAttribute("fill", el.strokeColor);
        g.appendChild(p);
        break;
      }
      default: {
        const od = fx.gradient && el.fillStyle === "solid" && !clear(el.backgroundColor) ? outlineD(el) : null;
        if (od) {
          const id = `bdgr${grads++}`;
          const lg = document.createElementNS(NS, "linearGradient");
          lg.setAttribute("id", id);
          lg.setAttribute("x1", "0");
          lg.setAttribute("y1", "0");
          lg.setAttribute("x2", "1");
          lg.setAttribute("y2", "1");
          lg.innerHTML = `<stop offset="0" stop-color="${esc(el.backgroundColor)}"/><stop offset="1" stop-color="${esc(mix(el.backgroundColor, clear(el.strokeColor) ? "#000000" : el.strokeColor, 0.35))}"/>`;
          defs.appendChild(lg);
          const p = document.createElementNS(NS, "path");
          p.setAttribute("d", od);
          p.setAttribute("fill", `url(#${id})`);
          g.appendChild(p);
          for (const d of drawablesOf(el, jumps)) g.appendChild(rs.draw(noFill(d)));
        } else for (const d of drawablesOf(el, jumps)) g.appendChild(rs.draw(d));
      }
    }
    svg.appendChild(g);
  }
  return '<?xml version="1.0" standalone="no"?>\n' + new XMLSerializer().serializeToString(svg).replace(/^<svg/, "<svg") + "\n<!-- " + esc("BalauDeck drawing") + " -->\n";
}

export function canvasToPng(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((res, rej) =>
    canvas.toBlob(async (b) => {
      if (!b) return rej(new Error("PNG encode failed"));
      res(new Uint8Array(await b.arrayBuffer()));
    }, "image/png"),
  );
}
