// Element factories, immutable updates and `.excalidraw` restore.

import type {
  DocExtra,
  StoryStep,
  BinaryFiles,
  DrawElement,
  FreeDrawElement,
  ImageElement,
  ItemStyle,
  LinearElement,
  SceneAppState,
  SceneDoc,
  ShapeElement,
  FrameElement,
  TextElement,
} from "./types";
import { randomId, randomInteger } from "./util";
import { DEFAULT_FONT_FAMILY, DEFAULT_LINE_HEIGHT, measureText, wrapText } from "./fonts";
import { elementCenter, isLinear, normalizePoints } from "./geometry";

export const DEFAULT_STYLE: ItemStyle = {
  strokeColor: "#1e1e1e",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 2,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  fontFamily: DEFAULT_FONT_FAMILY,
  fontSize: 20,
  textAlign: "left",
  startArrowhead: null,
  endArrowhead: "arrow",
  roundness: "round",
  arrowType: "round",
};

export const DEFAULT_APP_STATE: SceneAppState = {
  viewBackgroundColor: "#ffffff",
  gridSize: null,
};

function base(x: number, y: number, s: ItemStyle) {
  return {
    id: randomId(),
    x,
    y,
    width: 0,
    height: 0,
    angle: 0,
    strokeColor: s.strokeColor,
    backgroundColor: s.backgroundColor,
    fillStyle: s.fillStyle,
    strokeWidth: s.strokeWidth,
    strokeStyle: s.strokeStyle,
    roughness: s.roughness,
    opacity: s.opacity,
    roundness: null,
    seed: randomInteger(),
    version: 1,
    versionNonce: randomInteger(),
    isDeleted: false,
    groupIds: [] as string[],
    frameId: null,
    boundElements: null,
    updated: Date.now(),
    link: null,
    locked: false,
  };
}

export function newShape(type: ShapeElement["type"], x: number, y: number, s: ItemStyle): ShapeElement {
  const roundness = s.roundness === "round" ? { type: type === "rectangle" ? 3 : 2 } : null;
  return { ...base(x, y, s), type, roundness };
}

/** A database cylinder: an Excalidraw rectangle tagged in customData (shows as a box elsewhere). */
export function newDatabase(x: number, y: number, s: ItemStyle): ShapeElement {
  return { ...newShape("rectangle", x, y, s), roundness: null, customData: { shape: "database" } };
}

export const isDatabase = (el: DrawElement) => el.type === "rectangle" && el.customData?.shape === "database";

export function newFrame(x: number, y: number, name: string): FrameElement {
  return {
    ...base(x, y, { ...DEFAULT_STYLE, strokeColor: "#bbb", backgroundColor: "transparent", roughness: 0, strokeWidth: 2 }),
    type: "frame",
    name,
  };
}

export function newLinear(type: LinearElement["type"], x: number, y: number, s: ItemStyle): LinearElement {
  return {
    ...base(x, y, s),
    type,
    roundness: s.arrowType === "round" ? { type: 2 } : null,
    ...(s.arrowType === "elbow" ? { elbowed: true } : {}),
    points: [
      [0, 0],
      [0, 0],
    ],
    lastCommittedPoint: null,
    startBinding: null,
    endBinding: null,
    startArrowhead: type === "arrow" ? s.startArrowhead : null,
    endArrowhead: type === "arrow" ? s.endArrowhead : null,
  };
}

export function newFreeDraw(x: number, y: number, s: ItemStyle, simulatePressure: boolean): FreeDrawElement {
  return {
    ...base(x, y, { ...s, backgroundColor: "transparent" }),
    type: "freedraw",
    points: [[0, 0]],
    pressures: [],
    simulatePressure,
    lastCommittedPoint: null,
  };
}

export function newText(x: number, y: number, text: string, s: ItemStyle, containerId: string | null = null): TextElement {
  const { width, height } = measureText(text, s.fontSize, s.fontFamily, DEFAULT_LINE_HEIGHT);
  return {
    ...base(x, y, { ...s, backgroundColor: "transparent" }),
    type: "text",
    width,
    height,
    text,
    originalText: text,
    fontSize: s.fontSize,
    fontFamily: s.fontFamily,
    textAlign: containerId ? "center" : s.textAlign,
    verticalAlign: containerId ? "middle" : "top",
    containerId,
    autoResize: true,
    lineHeight: DEFAULT_LINE_HEIGHT,
  };
}

export function newImage(x: number, y: number, w: number, h: number, fileId: string, s: ItemStyle): ImageElement {
  return {
    ...base(x, y, { ...s, backgroundColor: "transparent", strokeColor: "transparent" }),
    type: "image",
    width: w,
    height: h,
    fileId,
    status: "saved",
    scale: [1, 1],
  };
}

/** Immutable update: bumps version/versionNonce so caches and exports see a change. */
export function mutate<T extends DrawElement>(el: T, patch: Partial<T>): T {
  return { ...el, ...patch, version: el.version + 1, versionNonce: randomInteger(), updated: Date.now() };
}

// ---------------------------------------------------------------- bound text

/** Max text width inside a container, Excalidraw-style padding. */
export function containerTextWidth(c: DrawElement): number {
  const PAD = 5;
  if (isLinear(c)) return Math.max(40, Math.min(400, Math.abs(c.width) || 200));
  const w = Math.abs(c.width);
  if (c.type === "ellipse") return Math.max(10, (w / Math.SQRT2) - PAD * 2);
  if (c.type === "diamond") return Math.max(10, w / 2 - PAD * 2);
  return Math.max(10, w - PAD * 2);
}

function containerTextHeight(c: DrawElement): number {
  const PAD = 5;
  const h = Math.abs(c.height);
  if (c.type === "ellipse") return h / Math.SQRT2 - PAD * 2;
  if (c.type === "diamond") return h / 2 - PAD * 2;
  return h - PAD * 2;
}

/** Midpoint along a linear element (where its label sits). */
export function linearMidpoint(el: LinearElement): [number, number] {
  const pts = el.points;
  if (pts.length < 2) return [el.x, el.y];
  let total = 0;
  const segs: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    segs.push(d);
    total += d;
  }
  let half = total / 2;
  for (let i = 0; i < segs.length; i++) {
    if (half <= segs[i] || i === segs.length - 1) {
      const t = segs[i] ? half / segs[i] : 0;
      return [
        el.x + pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t,
        el.y + pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t,
      ];
    }
    half -= segs[i];
  }
  return [el.x, el.y];
}

/**
 * Re-wrap and re-position a container's label; grows a box container when the
 * text no longer fits (like Excalidraw). Returns the updated pair.
 */
export function layoutBoundText(container: DrawElement, text: TextElement): { container: DrawElement; text: TextElement } {
  const maxW = containerTextWidth(container);
  const wrapped = wrapText(text.originalText, text.fontSize, text.fontFamily, maxW);
  const { width, height } = measureText(wrapped, text.fontSize, text.fontFamily, text.lineHeight);
  let c = container;
  if (!isLinear(c)) {
    const need = height + 10;
    const avail = containerTextHeight(c);
    if (avail < height) {
      const factor = c.type === "ellipse" ? Math.SQRT2 : c.type === "diamond" ? 2 : 1;
      c = mutate(c, { height: need * factor });
    }
  }
  const [cx, cy] = isLinear(c) ? linearMidpoint(c) : elementCenter(c);
  let y = cy - height / 2;
  if (!isLinear(c) && text.verticalAlign === "top") y = c.y + 5;
  else if (!isLinear(c) && text.verticalAlign === "bottom") y = c.y + c.height - 5 - height;
  const tw = isLinear(c) ? width : Math.max(width, Math.min(maxW, width));
  let x = cx - tw / 2;
  if (!isLinear(c) && text.textAlign === "left") x = c.x + (c.width - maxW) / 2;
  else if (!isLinear(c) && text.textAlign === "right") x = c.x + c.width - (c.width - maxW) / 2 - tw;
  const t = mutate(text, { text: wrapped, x, y, width: tw, height, angle: isLinear(c) ? 0 : c.angle });
  return { container: c, text: t };
}

// ---------------------------------------------------------------- restore

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);
const SUPPORTED = new Set(["rectangle", "diamond", "ellipse", "frame", "magicframe", "text", "line", "arrow", "freedraw", "image"]);

/** Fill in defaults so elements from any Excalidraw version are safe to use. */
export function restoreElement(raw: Record<string, unknown>): DrawElement | null {
  if (!raw || typeof raw !== "object") return null;
  const type = String(raw.type);
  // Embeds/iframes have no offline equivalent: keep them visible as a box.
  const asType = SUPPORTED.has(type) ? type : type === "embeddable" || type === "iframe" ? "rectangle" : null;
  if (!asType) return null;
  const b = {
    id: str(raw.id, randomId()),
    x: num(raw.x, 0),
    y: num(raw.y, 0),
    width: num(raw.width, 0),
    height: num(raw.height, 0),
    angle: num(raw.angle, 0),
    strokeColor: str(raw.strokeColor, DEFAULT_STYLE.strokeColor),
    backgroundColor: str(raw.backgroundColor, "transparent"),
    fillStyle: (["hachure", "cross-hatch", "solid", "zigzag"].includes(raw.fillStyle as string) ? raw.fillStyle : "solid") as DrawElement["fillStyle"],
    strokeWidth: num(raw.strokeWidth, 2),
    strokeStyle: (["solid", "dashed", "dotted"].includes(raw.strokeStyle as string) ? raw.strokeStyle : "solid") as DrawElement["strokeStyle"],
    roughness: num(raw.roughness, 1),
    opacity: num(raw.opacity, 100),
    roundness:
      raw.roundness && typeof raw.roundness === "object"
        ? (raw.roundness as DrawElement["roundness"])
        : raw.strokeSharpness === "round"
          ? { type: asType === "rectangle" ? 3 : 2 }
          : null,
    seed: num(raw.seed, randomInteger()),
    version: num(raw.version, 1),
    versionNonce: num(raw.versionNonce, randomInteger()),
    isDeleted: !!raw.isDeleted,
    groupIds: Array.isArray(raw.groupIds) ? (raw.groupIds as string[]) : [],
    frameId: (raw.frameId as string) ?? null,
    boundElements: Array.isArray(raw.boundElements) ? (raw.boundElements as DrawElement["boundElements"]) : null,
    updated: num(raw.updated, Date.now()),
    link: (raw.link as string) ?? null,
    locked: !!raw.locked,
    index: (raw.index as string) ?? null,
    ...(raw.customData ? { customData: raw.customData as Record<string, unknown> } : {}),
  };
  switch (asType) {
    case "text": {
      const text = str(raw.text, "");
      return {
        ...b,
        type: "text",
        text,
        originalText: str(raw.originalText, text),
        fontSize: num(raw.fontSize, 20),
        fontFamily: num(raw.fontFamily, 1),
        textAlign: (raw.textAlign as TextElement["textAlign"]) ?? "left",
        verticalAlign: (raw.verticalAlign as TextElement["verticalAlign"]) ?? "top",
        containerId: (raw.containerId as string) ?? null,
        autoResize: raw.autoResize !== false,
        lineHeight: num(raw.lineHeight, DEFAULT_LINE_HEIGHT),
      };
    }
    case "line":
    case "arrow": {
      const points = Array.isArray(raw.points) && raw.points.length ? (raw.points as [number, number][]) : [[0, 0], [0, 0]];
      return {
        ...b,
        type: asType,
        points: points as [number, number][],
        lastCommittedPoint: null,
        startBinding: (raw.startBinding as LinearElement["startBinding"]) ?? null,
        endBinding: (raw.endBinding as LinearElement["endBinding"]) ?? null,
        startArrowhead: (raw.startArrowhead as LinearElement["startArrowhead"]) ?? null,
        endArrowhead: (raw.endArrowhead as LinearElement["endArrowhead"]) ?? (asType === "arrow" ? "arrow" : null),
        ...(raw.elbowed ? { elbowed: true } : {}),
        ...(raw.polygon ? { polygon: true } : {}),
      };
    }
    case "freedraw":
      return {
        ...b,
        type: "freedraw",
        points: Array.isArray(raw.points) ? (raw.points as [number, number][]) : [[0, 0]],
        pressures: Array.isArray(raw.pressures) ? (raw.pressures as number[]) : [],
        simulatePressure: raw.simulatePressure !== false,
        lastCommittedPoint: null,
      };
    case "image":
      return {
        ...b,
        type: "image",
        fileId: (raw.fileId as string) ?? null,
        status: "saved",
        scale: Array.isArray(raw.scale) ? (raw.scale as [number, number]) : [1, 1],
        ...(raw.crop ? { crop: raw.crop } : {}),
      };
    case "frame":
    case "magicframe":
      return { ...b, type: asType, name: (raw.name as string) ?? null };
    default:
      return { ...b, type: asType as ShapeElement["type"] };
  }
}

export function emptyDoc(): SceneDoc {
  return { type: "excalidraw", version: 2, source: "https://balaudeck.okdii.com", elements: [], appState: { ...DEFAULT_APP_STATE }, files: {} };
}

/** Parse anything claiming to be an Excalidraw document (or clipboard payload). */
export function restoreDoc(input: unknown): SceneDoc {
  const doc = (typeof input === "string" ? JSON.parse(input) : input) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") return emptyDoc();
  const rawEls = Array.isArray(doc.elements) ? doc.elements : [];
  const elements = rawEls
    .map((e) => restoreElement(e as Record<string, unknown>))
    .filter((e): e is DrawElement => !!e && !e.isDeleted)
    .map((e) => (e.type === "line" || e.type === "arrow" || e.type === "freedraw" ? fixPointBox(e) : e));
  const as = (doc.appState ?? {}) as Record<string, unknown>;
  const appState: SceneAppState = {
    ...DEFAULT_APP_STATE,
    viewBackgroundColor: str(as.viewBackgroundColor, DEFAULT_APP_STATE.viewBackgroundColor),
    gridSize: typeof as.gridSize === "number" ? as.gridSize : null,
  };
  for (const k of Object.keys(as)) {
    if (k.startsWith("currentItem") || k === "scrollX" || k === "scrollY" || k === "zoom" || k === "theme" || k === "gridModeEnabled" || k === "gridType") {
      (appState as unknown as Record<string, unknown>)[k] = as[k];
    }
  }
  const files = (doc.files && typeof doc.files === "object" ? doc.files : {}) as BinaryFiles;
  const out: SceneDoc = { type: "excalidraw", version: 2, source: str(doc.source, "https://balaudeck.okdii.com"), elements, appState, files };
  const extra = restoreExtra(doc.balaudeck);
  if (extra) out.balaudeck = extra;
  return out;
}

/** width/height of point-based elements are derived from their points. */
function fixPointBox<T extends LinearElement | FreeDrawElement>(el: T): T {
  const fixed = normalizePoints(el);
  return { ...fixed, version: el.version };
}

/** Group ids shared by the whole set → the outermost group, if every element is in it. */
export function outermostGroup(els: readonly DrawElement[]): string | null {
  if (!els.length) return null;
  const g = els[0].groupIds[els[0].groupIds.length - 1];
  return g && els.every((e) => e.groupIds.includes(g)) ? g : null;
}

/** BalauDeck's own data (story steps, simulation settings), validated loosely. */
export function restoreExtra(raw: unknown): DocExtra | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const out: DocExtra = {};
  if (r.sim && typeof r.sim === "object") out.sim = r.sim;
  if (Array.isArray(r.steps)) {
    out.steps = r.steps
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
      .map((x) => {
        const v = x.view as Record<string, unknown> | undefined;
        const step: StoryStep = {
          id: typeof x.id === "string" ? x.id : randomId(),
          title: typeof x.title === "string" ? x.title : "Step",
          body: typeof x.body === "string" ? x.body : "",
          ids: Array.isArray(x.ids) ? x.ids.filter((i): i is string => typeof i === "string") : [],
        };
        if (v && typeof v.scrollX === "number" && typeof v.scrollY === "number" && typeof v.zoom === "number")
          step.view = { scrollX: v.scrollX, scrollY: v.scrollY, zoom: v.zoom };
        if (x.sim === true) step.sim = true;
        return step;
      });
  }
  return Object.keys(out).length ? out : null;
}
