// One-click colour themes, canvas patterns and per-element effects (shadow,
// glow, gradient). A theme recolours every element by colour *role* (hue
// family, or neutral ink/surface), and remembers the role on the element so
// switching themes again maps each colour back to the same role.

import type { DrawElement } from "./types";

export type Pattern = "none" | "lines" | "dots" | "iso";
export type Hue = "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "violet" | "pink";
const HUES: Hue[] = ["red", "orange", "yellow", "green", "teal", "blue", "violet", "pink"];

/** BalauDeck-only element effects (customData.fx; ignored by excalidraw.com). */
export interface Fx {
  /** Crisp offset "card" shadow. */
  card?: boolean;
  shadow?: boolean;
  glow?: boolean;
  gradient?: boolean;
}
export const fxOf = (el: DrawElement): Fx => (el.customData?.fx as Fx | undefined) ?? {};

export type FlowStyle = "dots" | "dash" | "pulse" | "comet" | "chevron";
export type FlowSpeed = "slow" | "normal" | "fast";
export const FLOW_STYLES: [FlowStyle, string][] = [
  ["dots", "Dots"],
  ["dash", "Dash"],
  ["pulse", "Pulse"],
  ["comet", "Comet"],
  ["chevron", "Chevron"],
];

/** customData for an animated edge built by the AI layouts. */
export const flowData = (e: { flow?: boolean; flowStyle?: FlowStyle }) =>
  e.flow ? { customData: { flow: true, ...(e.flowStyle && e.flowStyle !== "dots" ? { flowStyle: e.flowStyle } : {}) } } : {};

export interface Theme {
  id: string;
  name: string;
  bg: string;
  pattern: Pattern;
  /** Text / outline colour for neutral strokes. */
  ink: string;
  /** Neutral lines and arrows. */
  line: string;
  /** Light neutral fills (cards). */
  surface: string;
  /** Dark neutral fills (pills, badges). */
  strong: string;
  /** Text on a strong fill. */
  onStrong: string;
  stroke: Record<Hue, string>;
  fill: Record<Hue, string>;
  icon: Record<Hue, string>;
  iconNeutral: string;
  /** Effects given to shapes, icons and lines. */
  fx: Fx;
  /** Also restyle geometry: sloppiness, stroke width, text font. */
  look?: { roughness: number; strokeWidth: number; font: number };
}

const hues = (v: string[]) => Object.fromEntries(HUES.map((h, i) => [h, v[i]])) as Record<Hue, string>;
const same = (c: string) => hues(HUES.map(() => c));

export const THEMES: Theme[] = [
  {
    id: "clean",
    name: "Clean",
    bg: "#fbfaf8",
    pattern: "none",
    ink: "#1f2328",
    line: "#3d434b",
    surface: "#ffffff",
    strong: "#24292f",
    onStrong: "#ffffff",
    stroke: hues(["#d6455d", "#e8590c", "#c99400", "#2b9a66", "#0e9aa7", "#3b6fd8", "#8b5cf6", "#d6409f"]),
    fill: hues(["#fdecee", "#fff1e6", "#fff8db", "#e8f7ef", "#e3f7f9", "#eaf1fd", "#f3eefe", "#fdedf6"]),
    icon: hues(["#f0604d", "#ff922b", "#f6c343", "#40c057", "#3ec7a9", "#4c6ef5", "#9775fa", "#f783ac"]),
    iconNeutral: "#adb5bd",
    fx: { card: true },
    look: { roughness: 0, strokeWidth: 1, font: 6 },
  },
  {
    id: "classic",
    name: "Classic",
    bg: "#ffffff",
    pattern: "none",
    ink: "#1e1e1e",
    line: "#1e1e1e",
    surface: "#ffffff",
    strong: "#343a40",
    onStrong: "#ffffff",
    stroke: hues(["#e03131", "#e8590c", "#f08c00", "#2f9e44", "#0c8599", "#1971c2", "#6741d9", "#c2255c"]),
    fill: hues(["#ffc9c9", "#ffd8a8", "#ffec99", "#b2f2bb", "#99e9f2", "#a5d8ff", "#d0bfff", "#fcc2d7"]),
    icon: hues(["#f0604d", "#ff922b", "#f6c343", "#51cf66", "#3ec7a9", "#4c6ef5", "#9775fa", "#f783ac"]),
    iconNeutral: "#adb5bd",
    fx: {},
  },
  {
    id: "pastel",
    name: "Pastel",
    bg: "#fdf8f6",
    pattern: "dots",
    ink: "#495057",
    line: "#868e96",
    surface: "#ffffff",
    strong: "#5c5f66",
    onStrong: "#ffffff",
    stroke: hues(["#e8686e", "#f2994a", "#d9a92e", "#5cb87a", "#3fb4b4", "#5b8def", "#9b7be0", "#e07aa8"]),
    fill: hues(["#ffe3e3", "#ffe8cc", "#fff3bf", "#d3f9d8", "#c5f6fa", "#dbe4ff", "#e5dbff", "#ffdeeb"]),
    icon: hues(["#f48c94", "#f7b26e", "#f2cf63", "#7fd39a", "#66cccc", "#86a8f5", "#b59cf0", "#f09cc2"]),
    iconNeutral: "#ced4da",
    fx: { shadow: true },
  },
  {
    id: "neon",
    name: "Neon",
    bg: "#0f0d1f",
    pattern: "lines",
    ink: "#ecebff",
    line: "#9d9bff",
    surface: "#1a1833",
    strong: "#2f2c5c",
    onStrong: "#ffffff",
    stroke: hues(["#ff4d6d", "#ff9f43", "#ffe14d", "#39ff9f", "#22e5ff", "#4d8bff", "#b37bff", "#ff4fd8"]),
    fill: hues(["#3a1424", "#3a2414", "#35300f", "#0f3326", "#0c2f3a", "#13214a", "#26174a", "#3a1238"]),
    icon: hues(["#ff4d6d", "#ff9f43", "#ffe14d", "#39ff9f", "#22e5ff", "#4d8bff", "#b37bff", "#ff4fd8"]),
    iconNeutral: "#8a8fb0",
    fx: { glow: true },
  },
  {
    id: "blueprint",
    name: "Blueprint",
    bg: "#0b3a6e",
    pattern: "lines",
    ink: "#f1f7ff",
    line: "#cfe3ff",
    surface: "#0f4580",
    strong: "#e7f1ff",
    onStrong: "#0b3a6e",
    stroke: hues(["#ffb3b3", "#ffd0a1", "#fff3a1", "#b8f5c9", "#b3f0f5", "#cfe6ff", "#ded1ff", "#ffc9e3"]),
    fill: same("#124b86"),
    icon: hues(["#ff9b9b", "#ffbf80", "#ffe680", "#8fe8a8", "#80e4ee", "#8ec5ff", "#c3adff", "#ffa8d1"]),
    iconNeutral: "#cfe0f5",
    fx: {},
  },
  {
    id: "sunset",
    name: "Sunset",
    bg: "#fff7ed",
    pattern: "none",
    ink: "#5c2b1e",
    line: "#b0573a",
    surface: "#fffaf3",
    strong: "#7a2e1f",
    onStrong: "#ffffff",
    stroke: hues(["#e03e52", "#f76707", "#f59f00", "#66a80f", "#0ca678", "#4263eb", "#ae3ec9", "#d6336c"]),
    fill: hues(["#ffe0e6", "#ffe3c2", "#fff0b3", "#e9fac8", "#c3fae8", "#dde4ff", "#f8d9ff", "#ffdce8"]),
    icon: hues(["#ff6b6b", "#ff922b", "#fcc419", "#94d82d", "#20c997", "#5c7cfa", "#cc5de8", "#f06595"]),
    iconNeutral: "#d8b4a0",
    fx: { gradient: true, shadow: true },
  },
  {
    id: "mono",
    name: "Mono",
    bg: "#f8f9fa",
    pattern: "dots",
    ink: "#212529",
    line: "#495057",
    surface: "#ffffff",
    strong: "#212529",
    onStrong: "#ffffff",
    stroke: hues(["#e03131", "#343a40", "#343a40", "#343a40", "#343a40", "#1c7ed6", "#343a40", "#343a40"]),
    fill: hues(["#ffe3e3", "#f1f3f5", "#f8f9fa", "#e9ecef", "#dee2e6", "#e7f5ff", "#f1f3f5", "#e9ecef"]),
    icon: hues(["#f0604d", "#868e96", "#adb5bd", "#868e96", "#adb5bd", "#4c6ef5", "#868e96", "#adb5bd"]),
    iconNeutral: "#adb5bd",
    fx: { shadow: true },
  },
];

// ---------------------------------------------------------------- colour maths

export function rgbOf(c: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})([0-9a-f]{2})?$/i.exec(c.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].replace(/./g, (x) => x + x) : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function hsl([r, g, b]: [number, number, number]): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

/** Relative luminance 0..1 (sRGB, unlinearised: good enough for light/dark). */
export function luma(c: string): number {
  const v = rgbOf(c);
  if (!v) return 1;
  return (0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2]) / 255;
}
export const isDarkColor = (c: string | undefined) => !!c && c !== "transparent" && luma(c) < 0.45;

/** Mix two hex colours (t = 0 → a, 1 → b). */
export function mix(a: string, b: string, t: number): string {
  const x = rgbOf(a),
    y = rgbOf(b);
  if (!x || !y) return a;
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}

function hueOf(c: string): Hue | null {
  const v = rgbOf(c);
  if (!v) return null;
  const [h, s, l] = hsl(v);
  if (s < 0.2 || l < 0.08 || l > 0.97) return null;
  if (h < 15 || h >= 345) return "red";
  if (h < 40) return "orange";
  if (h < 65) return "yellow";
  if (h < 160) return "green";
  if (h < 195) return "teal";
  if (h < 250) return "blue";
  if (h < 290) return "violet";
  return "pink";
}

// ---------------------------------------------------------------- roles

/** Stroke roles: a hue, or neutral ink/line/onStrong. Fill roles: hue (soft), hue! (strong), surface, strong. */
type Role = string;
interface Tone {
  s?: Role;
  sv?: string;
  f?: Role;
  fv?: string;
}

const transparent = (c: string) => !c || c === "transparent" || c === "#00000000";

function strokeRole(el: DrawElement, c: string): Role | null {
  if (transparent(c)) return null;
  const h = hueOf(c);
  if (h) return h;
  if (!rgbOf(c)) return null;
  if (luma(c) >= 0.6) return "onStrong";
  return el.type === "arrow" || el.type === "line" ? "line" : "ink";
}

function fillRole(c: string): Role | null {
  if (transparent(c)) return null;
  const h = hueOf(c);
  if (h) return luma(c) < 0.62 ? `${h}!` : h;
  if (!rgbOf(c)) return null;
  return luma(c) >= 0.75 ? "surface" : "strong";
}

function strokeValue(t: Theme, r: Role): string {
  if (r === "ink" || r === "line" || r === "onStrong") return t[r];
  return t.stroke[r as Hue] ?? t.ink;
}

function fillValue(t: Theme, r: Role, frame: boolean): string {
  if (r === "surface" || r === "strong") return t[r];
  const strong = r.endsWith("!");
  const h = (strong ? r.slice(0, -1) : r) as Hue;
  // Frames are filled at low alpha: on light canvases a faint tint (eraser-style
  // group boxes), on dark ones the full colour so the group still shows.
  if (frame) return isDarkColor(t.bg) ? t.stroke[h] : mix(t.bg, t.stroke[h], 0.35);
  return strong ? t.stroke[h] : t.fill[h];
}

const SHAPES = new Set(["rectangle", "diamond", "ellipse", "image"]);

/**
 * Recolour elements for a theme. Iso icons need a new picture: `recolorIcon`
 * returns the updated element (and registers its file).
 */
export function themeElements(els: readonly DrawElement[], t: Theme, recolorIcon: (el: DrawElement, color: string) => DrawElement | null): DrawElement[] {
  return els.map((e) => {
    if (e.isDeleted) return e;
    const tone = (e.customData?.tone as Tone | undefined) ?? {};
    const next: Tone = {};
    const patch: Record<string, unknown> = {};
    // Iso icon colour lives in customData.iso.
    const iso = e.type === "image" ? (e.customData?.iso as { color?: string } | undefined) : undefined;
    if (iso?.color) {
      const h = hueOf(iso.color);
      const color = h ? t.icon[h] : t.iconNeutral;
      if (color !== iso.color) {
        const r = recolorIcon(e, color);
        if (r) Object.assign(patch, { fileId: (r as { fileId?: string }).fileId, customData: r.customData });
      }
    }
    if (e.type !== "image") {
      const sr = tone.s && tone.sv === e.strokeColor ? tone.s : strokeRole(e, e.strokeColor);
      if (sr) {
        const v = strokeValue(t, sr);
        next.s = sr;
        next.sv = v;
        if (v !== e.strokeColor) patch.strokeColor = v;
      }
      if (e.type !== "text" && e.type !== "freedraw") {
        const fr = tone.f && tone.fv === e.backgroundColor ? tone.f : fillRole(e.backgroundColor);
        if (fr) {
          const v = fillValue(t, fr, e.type === "frame" || e.type === "magicframe");
          next.f = fr;
          next.fv = v;
          if (v !== e.backgroundColor) patch.backgroundColor = v;
        }
      }
    }
    // Effects: shapes, icons and lines take the theme's; text only glows.
    const base = (patch.customData as Record<string, unknown> | undefined) ?? e.customData ?? {};
    let fx: Fx | undefined;
    if (SHAPES.has(e.type)) fx = { ...t.fx };
    else if (e.type === "arrow" || e.type === "line") fx = t.fx.glow ? { glow: true } : {};
    else if (e.type === "text" && !e.containerId) fx = t.fx.glow ? { glow: true } : {};
    if (fx && !Object.keys(fx).length) fx = undefined;
    if (t.look) {
      if (e.type !== "text" && e.type !== "image" && e.type !== "freedraw" && e.type !== "frame" && e.type !== "magicframe") {
        if (e.roughness !== t.look.roughness) patch.roughness = t.look.roughness;
        if (e.strokeWidth > t.look.strokeWidth && e.strokeWidth <= 2) patch.strokeWidth = t.look.strokeWidth;
      }
      if ((e.type === "frame" || e.type === "magicframe") && e.strokeStyle === "dashed") patch.strokeStyle = "solid";
      // Small filled heads, as in tidy architecture diagrams.
      if (e.type === "arrow") {
        if (e.endArrowhead === "arrow") patch.endArrowhead = "triangle";
        if (e.startArrowhead === "arrow") patch.startArrowhead = "triangle";
      }
      if (e.type === "text" && e.fontFamily !== t.look.font && e.fontFamily !== 8 && e.fontFamily !== 3) patch.fontFamily = t.look.font;
    }
    const cd: Record<string, unknown> = { ...base, tone: Object.keys(next).length ? next : undefined, fx };
    for (const k of Object.keys(cd)) if (cd[k] === undefined) delete cd[k];
    patch.customData = Object.keys(cd).length ? cd : undefined;
    return { ...e, ...patch } as DrawElement;
  });
}

export const themeById = (id: string) => THEMES.find((t) => t.id === id);
