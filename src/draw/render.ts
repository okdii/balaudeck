// Canvas + SVG rendering of a scene.

import rough from "roughjs";
import type { RoughCanvas } from "roughjs/bin/canvas";
import type { BinaryFiles, DrawElement, TextElement, Viewport } from "./types";
import { shapeOf, shapeWithJumps } from "./shapes";
import { lineJumps, type Jump } from "./jumps";
import { k8sOf, k8sStatus, podStates } from "./k8s";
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

/** Isometric guide lines: two families at ±30°, spaced like the square grid. */
function drawIsoGrid(ctx: CanvasRenderingContext2D, r: StaticRender) {
  const { vp } = r;
  const step = (r.gridSize ?? 20) * vp.zoom * 2;
  if (step < 10) return;
  const t = Math.tan(Math.PI / 6);
  // Lines y = ±t·x + c; scene origin at screen (scrollX·zoom, scrollY·zoom).
  const ox = vp.scrollX * vp.zoom,
    oy = vp.scrollY * vp.zoom;
  ctx.save();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(128,128,128,0.13)";
  for (const sgn of [1, -1]) {
    // Intercepts at x = 0 covering the screen.
    const c0 = oy - sgn * t * ox;
    const lo = Math.min(0, -sgn * t * r.width) - step,
      hi = r.height + Math.max(0, -sgn * t * r.width) + step;
    const k0 = Math.ceil((lo - c0) / step),
      k1 = Math.floor((hi - c0) / step);
    ctx.beginPath();
    for (let k = k0; k <= k1; k++) {
      const c = c0 + k * step;
      ctx.moveTo(0, c);
      ctx.lineTo(r.width, c + sgn * t * r.width);
    }
    ctx.stroke();
  }
  ctx.restore();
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
      drawText(ctx, el);
      break;
    case "image": {
      const src = o.reinvert && el.customData?.iso && el.fileId && o.files[el.fileId] ? o.files[el.fileId] : null;
      const img = src
        ? imageFor(el.fileId + ":dk", { [el.fileId + ":dk"]: { ...src, dataURL: darkIsoDataURL(src.dataURL) } }, o.onImageLoad)
        : imageFor(el.fileId, o.files, o.onImageLoad);
      if (img) {
        ctx.save();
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
      for (const d of drawablesOf(el, o.jumps)) rc.draw(d);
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
  isoGrid?: boolean;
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
  if (r.gridSize) drawGrid(ctx, r);
  ctx.setTransform(dpr * vp.zoom, 0, 0, dpr * vp.zoom, dpr * vp.zoom * vp.scrollX, dpr * vp.zoom * vp.scrollY);
  const view: Bounds = [-vp.scrollX, -vp.scrollY, -vp.scrollX + r.width / vp.zoom, -vp.scrollY + r.height / vp.zoom];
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
      drawWithGap(ctx, r.opts.hidden?.size ? undefined : gaps.get(el.id), () => drawElement(ctx, rc, el, { ...opts, zoom: vp.zoom }));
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
    const cps = els.filter((e) => !e.isDeleted && k8sOf(e)?.role === "cp");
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

function drawGrid(ctx: CanvasRenderingContext2D, r: StaticRender) {
  if (r.isoGrid) return drawIsoGrid(ctx, r);
  const { vp } = r;
  const step = (r.gridSize ?? 20) * vp.zoom;
  if (step < 6) return;
  ctx.save();
  ctx.lineWidth = 1;
  const ox = (vp.scrollX * vp.zoom) % step;
  const oy = (vp.scrollY * vp.zoom) % step;
  const major = 5;
  const ix0 = Math.floor(-vp.scrollX * vp.zoom / step);
  const iy0 = Math.floor(-vp.scrollY * vp.zoom / step);
  for (let i = 0, x = ox; x < r.width; x += step, i++) {
    ctx.strokeStyle = (ix0 + i + 1) % major === 0 ? "rgba(128,128,128,0.22)" : "rgba(128,128,128,0.1)";
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, r.height);
    ctx.stroke();
  }
  for (let i = 0, y = oy; y < r.height; y += step, i++) {
    ctx.strokeStyle = (iy0 + i + 1) % major === 0 ? "rgba(128,128,128,0.22)" : "rgba(128,128,128,0.1)";
    ctx.beginPath();
    ctx.moveTo(0, Math.round(y) + 0.5);
    ctx.lineTo(r.width, Math.round(y) + 0.5);
    ctx.stroke();
  }
  ctx.restore();
}

// ---------------------------------------------------------------- export

export interface ExportOpts {
  files: BinaryFiles;
  background: string | null;
  padding?: number;
  scale?: number;
  dark?: boolean;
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
  const rc = rough.canvas(canvas);
  const gaps = labelGaps(els);
  const jumps = lineJumps(els);
  for (const el of els) drawWithGap(ctx, gaps.get(el.id), () => drawElement(ctx, rc, el, { files: o.files, onImageLoad: () => {}, frameTitles: false, reinvert: o.dark, jumps, zoom: 1 }));
  if (o.dark) {
    const out = document.createElement("canvas");
    out.width = canvas.width;
    out.height = canvas.height;
    const octx = out.getContext("2d")!;
    octx.filter = "invert(93%) hue-rotate(180deg)";
    octx.drawImage(canvas, 0, 0);
    return out;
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
  for (const el of els) {
    const g = document.createElementNS(NS, "g");
    const [cx, cy] = elementCenter(el);
    const rot = el.angle ? ` rotate(${(el.angle * 180) / Math.PI} ${cx} ${cy})` : "";
    g.setAttribute("transform", `translate(${ox} ${oy})${rot} translate(${el.x} ${el.y})`);
    if (el.opacity !== 100) g.setAttribute("opacity", String(el.opacity / 100));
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
      default:
        for (const d of drawablesOf(el, jumps)) g.appendChild(rs.draw(d));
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
