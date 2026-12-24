// Whiteboard engine: scene state, history, pointer gestures and rendering.
// React (DrawPane) owns the chrome; this class owns the canvas.

import type {
  DocExtra,
  BinaryFiles,
  DrawElement,
  FreeDrawElement,
  ItemStyle,
  LinearElement,
  SceneAppState,
  SceneDoc,
  TextElement,
  Tool,
  Viewport,
} from "./types";
import {
  boundsIntersect,
  commonBounds,
  elementBox,
  elementBounds,
  elementCenter,
  hitElement,
  insideBox,
  isLinear,
  isPointBased,
  normalizePoints,
  pointsBounds,
  type Bounds,
} from "./geometry";
import {
  DEFAULT_APP_STATE,
  layoutBoundText,
  mutate,
  newFrame,
  newFreeDraw,
  newImage,
  newLinear,
  newShape,
  newDatabase,
  isDatabase,
  newText,
  restoreDoc,
} from "./scene";
import { renderStatic } from "./render";
import { themeElements, isDarkColor, mix, type FlowSpeed, type FlowStyle, type Fx, type Pattern, type Theme } from "./themes";
import { isoOf, fitLabel, isoInfo, isoNode, overflowingLabels, recolorIso, type IsoKind } from "./iso";
import { downSets } from "./sim";
import { bindTargetAt, glueArrowsOf, glueLinear, newBinding } from "./binding";
import { edgeSnap, guideLines, guideSnap, guideTargets, movingBox, type Guide } from "./guides";
import { simplify } from "./route";
import { bowPoint } from "./binding";
import { buildTemplate, type Template } from "./templates";
import { appName, k8sCluster, k8sOf, reconcile, runsJobs, type K8sStatus } from "./k8s";
import { measureText } from "./fonts";
import { clamp, randomId, randomInteger, rotatePoint, snapAngle, type Point } from "./util";

const GUIDES_KEY = "balaudeck.draw.guides";

export type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw" | "rotate";

type Gesture =
  | { kind: "pan"; sx: number; sy: number; scrollX: number; scrollY: number }
  | { kind: "move"; start: Point; before: DrawElement[]; originals: Map<string, DrawElement>; moved: boolean; box?: Bounds | null; targets?: Bounds[] }
  | { kind: "marquee"; start: Point; cur: Point; additive: Set<string> }
  | {
      kind: "resize";
      handle: Handle;
      before: DrawElement[];
      originals: Map<string, DrawElement>;
      box: Bounds;
      single: DrawElement | null;
    }
  | { kind: "rotate"; before: DrawElement[]; originals: Map<string, DrawElement>; center: Point; startAngle: number; single: DrawElement | null }
  | { kind: "create"; id: string; start: Point; before: DrawElement[] }
  | { kind: "linear"; id: string; before: DrawElement[]; start: Point; dragged: boolean; startTarget: string | null; at?: Point }
  | { kind: "point"; id: string; index: number; before: DrawElement[]; at?: Point }
  | { kind: "segment"; id: string; index: number; horizontal: boolean; start: Point; base: [number, number][]; before: DrawElement[]; moved: boolean }
  | { kind: "freedraw"; id: string; before: DrawElement[] }
  | { kind: "erase"; last: Point; hit: Set<string> }
  | { kind: "laser" }
  | { kind: "pinch"; dist: number; center: Point; zoom: number; scrollX: number; scrollY: number };

interface HistoryEntry {
  els: DrawElement[];
  sel: string[];
  /** Canvas settings, for steps that changed them (themes). */
  app?: SceneAppState;
}

export interface EngineHooks {
  getTool(): Tool;
  getStyle(): ItemStyle;
  isToolLocked(): boolean;
  /** Creation finished: switch back to selection (unless locked). */
  onToolDone(): void;
  /** Scene/selection changed: refresh chrome; `content` = needs saving. */
  onChange(content: boolean): void;
  onViewChange(): void;
  onEditText(id: string | null): void;
  onCursor(cursor: string): void;
  onRenderError?(msg: string): void;
}

const HANDLE_PX = 9;
const MAX_HISTORY = 150;

export class DrawEngine {
  els: DrawElement[] = [];
  files: BinaryFiles = {};
  app: SceneAppState = { ...DEFAULT_APP_STATE };
  vp: Viewport = { scrollX: 0, scrollY: 0, zoom: 1 };
  selected = new Set<string>();
  editingId: string | null = null;
  viewMode = false;
  /** Multi-point line/arrow being drawn by clicking. */
  private multi: { id: string; before: DrawElement[]; startTarget: string | null; start: Point } | null = null;
  /** Shape an endpoint being dragged would glue to (highlighted). */
  private bindHint: string | null = null;
  /** Lines through what the moved objects line up with. */
  private guides: Guide[] = [];
  guidesOn = localStorage.getItem(GUIDES_KEY) !== "0";
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private gesture: Gesture | null = null;
  private pointers = new Map<number, Point>();
  private width = 0;
  private height = 0;
  private dpr = 1;
  private raf = 0;
  private laser: { x: number; y: number; t: number }[] = [];
  private faded = new Set<string>();
  /** Canvas is displayed through the dark-mode invert filter. */
  private dark = false;
  lastScene: Point = [0, 0];
  spaceDown = false;

  constructor(
    private staticCanvas: HTMLCanvasElement,
    private overlay: HTMLCanvasElement,
    private hooks: EngineHooks,
  ) {}

  // ------------------------------------------------------------ document

  load(doc: SceneDoc) {
    this.extra = doc.balaudeck ?? {};
    this.els = doc.elements;
    this.files = doc.files ?? {};
    this.app = { ...DEFAULT_APP_STATE, ...doc.appState };
    this.selected.clear();
    this.fitLabels(overflowingLabels(this.els));
    this.undoStack = [];
    this.redoStack = [];
    this.invalidate();
  }

  toDoc(style: ItemStyle): SceneDoc {
    const els = this.els.filter((e) => !e.isDeleted);
    const used = new Set(els.flatMap((e) => (e.type === "image" && e.fileId ? [e.fileId] : [])));
    const files: BinaryFiles = {};
    for (const id of used) if (this.files[id]) files[id] = this.files[id];
    return {
      type: "excalidraw",
      version: 2,
      source: "https://balaudeck.okdii.com",
      elements: els,
      appState: {
        viewBackgroundColor: this.app.viewBackgroundColor,
        gridSize: this.app.gridSize,
        ...(this.app.gridModeEnabled ? { gridModeEnabled: true } : {}),
        ...(this.app.gridType ? { gridType: this.app.gridType } : {}),
        currentItemStrokeColor: style.strokeColor,
        currentItemBackgroundColor: style.backgroundColor,
        currentItemFillStyle: style.fillStyle,
        currentItemStrokeWidth: style.strokeWidth,
        currentItemStrokeStyle: style.strokeStyle,
        currentItemRoughness: style.roughness,
        currentItemOpacity: style.opacity,
        currentItemFontFamily: style.fontFamily,
        currentItemFontSize: style.fontSize,
        currentItemTextAlign: style.textAlign,
        currentItemStartArrowhead: style.startArrowhead,
        currentItemEndArrowhead: style.endArrowhead,
        currentItemRoundness: style.roundness,
        currentItemArrowType: style.arrowType,
      },
      files,
      ...(Object.keys(this.extra).length ? { balaudeck: this.extra } : {}),
    };
  }

  // ------------------------------------------------------------ BalauDeck extras (steps, simulation)

  /** Story steps and simulation settings; saved with the drawing. */
  extra: DocExtra = {};

  setExtra(patch: Partial<DocExtra>) {
    this.extra = { ...this.extra, ...patch };
    for (const k of Object.keys(this.extra) as (keyof DocExtra)[]) if (this.extra[k] === undefined) delete this.extra[k];
    this.changed(true);
  }

  /** Elements drawn dimmed (story step focus). */
  private dimmed: Set<string> | null = null;
  /** Extra arrows animated as flowing (story step focus). */
  private stepFlow = new Set<string>();

  setFocus(ids: Set<string> | null, flow: Set<string> = new Set()) {
    this.dimmed = ids ? new Set(this.els.filter((e) => !ids.has(e.id)).map((e) => e.id)) : null;
    this.stepFlow = flow;
    this.invalidate();
  }

  /** What setFocus leaves dimmed. */
  get dimmedIds(): ReadonlySet<string> | null {
    return this.dimmed;
  }

  /** Per-frame painter on the animation layer (simulation playback). Return false to stop. */
  private anim: ((ctx: CanvasRenderingContext2D, now: number) => boolean) | null = null;

  setAnim(fn: ((ctx: CanvasRenderingContext2D, now: number) => boolean) | null) {
    this.anim = fn;
    this.syncFlow();
    if (!fn && this.flowCanvas && !this.flowRaf) this.flowRaf = requestAnimationFrame(this.tickFlow);
  }

  get isDark() {
    return this.dark;
  }

  /** Scene-space path of an arrow/line (curves sampled), or null. */
  linePath(id: string): Point[] | null {
    const el = this.get(id);
    return el && isLinear(el) ? this.flowPath(el) : null;
  }

  /** Set simulation options on elements (e.g. take a server down). */
  setSimCfg(ids: string[], patch: Record<string, unknown>) {
    const set = new Set(ids);
    const before = this.els;
    this.els = this.els.map((e) => {
      if (!set.has(e.id)) return e;
      const cur = (e.customData?.sim as Record<string, unknown> | undefined) ?? {};
      const next: Record<string, unknown> = { ...cur, ...patch };
      for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
      const cd: Record<string, unknown> = { ...(e.customData ?? {}) };
      if (Object.keys(next).length) cd.sim = next;
      else delete cd.sim;
      return mutate(e, { customData: Object.keys(cd).length ? cd : undefined } as Partial<DrawElement>);
    });
    this.pushHistory(before);
    this.changed(true);
  }

  // ------------------------------------------------------------ lookup

  private idx = new Map<string, DrawElement>();
  private idxOf: DrawElement[] | null = null;
  get(id: string): DrawElement | undefined {
    if (this.idxOf !== this.els) {
      this.idx = new Map(this.els.map((e) => [e.id, e]));
      this.idxOf = this.els;
    }
    return this.idx.get(id);
  }

  selectedElements(): DrawElement[] {
    return this.els.filter((e) => this.selected.has(e.id) && !e.isDeleted);
  }

  /** Selected ids plus everything that travels with them (labels, frame children). */
  private withDependents(ids: Iterable<string>): Set<string> {
    const out = new Set(ids);
    for (const e of this.els) {
      if (e.type === "text" && e.containerId && out.has(e.containerId)) out.add(e.id);
    }
    const frames = [...out].filter((id) => {
      const el = this.get(id);
      return el && (el.type === "frame" || el.type === "magicframe");
    });
    if (frames.length) {
      for (const e of this.els) if (e.frameId && frames.includes(e.frameId)) out.add(e.id);
      for (const e of this.els) if (e.type === "text" && e.containerId && out.has(e.containerId)) out.add(e.id);
    }
    return out;
  }

  private replace(updated: Map<string, DrawElement>) {
    if (!updated.size) return;
    this.els = this.els.map((e) => updated.get(e.id) ?? e);
    this.reglue(updated.keys());
  }

  /** A line whose points are edited by hand keeps its bend where it is put. */
  private ownBend(el: DrawElement) {
    if (!el.customData?.bow) return;
    this.els = this.els.map((x) => (x.id === el.id ? mutate(x, { customData: { ...x.customData, bow: undefined } }) : x));
  }

  /** Move glued line/arrow ends after the given shapes changed. */
  private reglue(ids: Iterable<string>) {
    const shapes = new Set<string>();
    for (const id of ids) {
      const el = this.get(id);
      if (el && !isLinear(el) && el.boundElements?.some((b) => b.type === "arrow")) shapes.add(id);
    }
    if (!shapes.size) return;
    const upd = glueArrowsOf(this.els, shapes, (id) => this.get(id));
    if (!upd.size) return;
    this.els = this.els.map((e) => upd.get(e.id) ?? e);
    this.relayoutLabels(new Set(upd.keys()), false);
  }

  /** Glue (or unglue, target null) one end of a linear element. */
  private bindEnd(id: string, end: "start" | "end", targetId: string | null, p: Point) {
    let el = this.get(id) as LinearElement | undefined;
    if (!el || !isLinear(el)) return;
    const key = end === "start" ? "startBinding" : "endBinding";
    const other = end === "start" ? el.endBinding : el.startBinding;
    const prev = el[key];
    const target = targetId ? this.get(targetId) : undefined;
    const upd = new Map<string, DrawElement>();
    if (prev && prev.elementId !== targetId && other?.elementId !== prev.elementId) {
      const old = this.get(prev.elementId);
      if (old?.boundElements) upd.set(old.id, { ...old, boundElements: old.boundElements.filter((b) => b.id !== id) });
    }
    if (target) {
      const t = upd.get(target.id) ?? target;
      if (!t.boundElements?.some((b) => b.id === id)) upd.set(t.id, { ...t, boundElements: [...(t.boundElements ?? []), { id, type: "arrow" }] });
    }
    el = { ...el, [key]: target ? newBinding(target, p, this.vp.zoom) : null } as LinearElement;
    const glued = target ? glueLinear(el, (x) => upd.get(x) ?? this.get(x), this.els) : null;
    upd.set(id, glued ?? mutate(el, {}));
    this.els = this.els.map((e) => upd.get(e.id) ?? e);
    this.relayoutLabels(new Set([id]), false);
  }

  /** The shape a linear endpoint at p would glue to (never the line itself or its label). */
  private bindTarget(lineId: string, p: Point): string | null {
    const skip = new Set([lineId]);
    for (const e of this.els) if (e.type === "text" && e.containerId === lineId) skip.add(e.id);
    return bindTargetAt(this.els, p, this.vp.zoom, skip)?.id ?? null;
  }

  private endPointScene(el: LinearElement, i: number): Point {
    const [px, py] = el.points[i];
    return this.linearPointScene(el, px, py);
  }

  // ------------------------------------------------------------ history

  private snapshot(): HistoryEntry {
    return { els: this.els, sel: [...this.selected], app: this.app };
  }

  /** Record `before` as an undo step (after a change has been applied). */
  pushHistory(before: DrawElement[], app?: SceneAppState) {
    if (before === this.els && !app) return;
    this.undoStack.push({ els: before, sel: [...this.selected], ...(app ? { app } : {}) });
    if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Apply a change as one undo step. */
  commit(next: DrawElement[], select?: Iterable<string>) {
    const before = this.els;
    this.els = next;
    const prev = new Map(before.map((e) => [e.id, e]));
    this.reglue(next.filter((e) => prev.get(e.id) !== e).map((e) => e.id));
    if (select) this.selected = new Set(select);
    this.pushHistory(before);
    this.changed(true);
  }

  undo() {
    const e = this.undoStack.pop();
    if (!e) return;
    this.redoStack.push(this.snapshot());
    this.els = e.els;
    if (e.app) this.app = e.app;
    this.selected = new Set(e.sel.filter((id) => this.get(id)));
    this.changed(true);
  }

  redo() {
    const e = this.redoStack.pop();
    if (!e) return;
    this.undoStack.push(this.snapshot());
    this.els = e.els;
    if (e.app) this.app = e.app;
    this.selected = new Set(e.sel.filter((id) => this.get(id)));
    this.changed(true);
  }

  canUndo = () => this.undoStack.length > 0;
  canRedo = () => this.redoStack.length > 0;

  private changed(content: boolean) {
    this.invalidate();
    this.hooks.onChange(content);
  }

  // ------------------------------------------------------------ view

  setSize(w: number, h: number, dpr: number) {
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    for (const c of [this.staticCanvas, this.overlay, ...(this.flowCanvas ? [this.flowCanvas] : [])]) {
      c.width = Math.max(1, Math.round(w * dpr));
      c.height = Math.max(1, Math.round(h * dpr));
      c.style.width = `${w}px`;
      c.style.height = `${h}px`;
    }
    this.draw();
  }

  toScene(clientX: number, clientY: number): Point {
    const r = this.staticCanvas.getBoundingClientRect();
    return [(clientX - r.left) / this.vp.zoom - this.vp.scrollX, (clientY - r.top) / this.vp.zoom - this.vp.scrollY];
  }

  toScreen(x: number, y: number): Point {
    return [(x + this.vp.scrollX) * this.vp.zoom, (y + this.vp.scrollY) * this.vp.zoom];
  }

  /** Zoom keeping the scene point under screen (sx, sy) fixed. */
  zoomAt(zoom: number, sx = this.width / 2, sy = this.height / 2) {
    const z = clamp(zoom, 0.1, 30);
    const px = sx / this.vp.zoom - this.vp.scrollX;
    const py = sy / this.vp.zoom - this.vp.scrollY;
    this.vp = { zoom: z, scrollX: sx / z - px, scrollY: sy / z - py };
    this.viewChanged();
  }

  zoomToFit(maxZoom = 1, insetRight = 0) {
    const b = commonBounds(this.els.filter((e) => !e.isDeleted));
    if (!b || !this.width) {
      this.vp = { zoom: 1, scrollX: this.width / 2, scrollY: this.height / 2 };
      return this.viewChanged();
    }
    const pad = 60;
    const w = Math.max(200, this.width - insetRight);
    const z = clamp(Math.min((w - pad * 2) / Math.max(1, b[2] - b[0]), (this.height - pad * 2) / Math.max(1, b[3] - b[1])), 0.1, maxZoom);
    this.vp = { zoom: z, scrollX: w / 2 / z - (b[0] + b[2]) / 2, scrollY: this.height / 2 / z - (b[1] + b[3]) / 2 };
    this.viewChanged();
  }

  /** If the drawing runs under a panel on the right, refit it to the space left of it. */
  keepClearOfRight(px: number) {
    const b = commonBounds(this.els.filter((e) => !e.isDeleted));
    if (!b || this.width < px + 300) return;
    const [x1] = this.toScreen(b[2], b[3]);
    if (x1 > this.width - px) this.zoomToFit(this.vp.zoom, px);
  }

  setViewport(vp: Viewport) {
    this.vp = { ...vp, zoom: clamp(vp.zoom, 0.1, 30) };
    this.viewChanged();
  }

  private viewChanged() {
    this.invalidate();
    this.hooks.onViewChange();
  }

  // ------------------------------------------------------------ rendering

  invalidate() {
    if (this.raf) return;
    const run = () => {
      if (!this.raf) return;
      cancelAnimationFrame(this.raf);
      window.clearTimeout(this.rafFallback);
      this.raf = 0;
      this.draw();
    };
    this.raf = requestAnimationFrame(run);
    // WKWebView pauses rAF for windows in the background; still repaint.
    this.rafFallback = window.setTimeout(run, 120);
  }

  private rafFallback = 0;

  // ------------------------------------------------------------ flow animation

  private flowCanvas: HTMLCanvasElement | null = null;
  private flowRaf = 0;
  private flowDrawn = false;

  /** Canvas for animated "flow" dots on lines marked customData.flow. */
  attachFlow(c: HTMLCanvasElement) {
    this.flowCanvas = c;
    c.width = Math.max(1, Math.round(this.width * this.dpr));
    c.height = Math.max(1, Math.round(this.height * this.dpr));
    c.style.width = `${this.width}px`;
    c.style.height = `${this.height}px`;
    this.syncFlow();
  }

  private flowEls(): LinearElement[] {
    const down = downSets(this.els)?.dim;
    return this.els.filter(
      (e): e is LinearElement => isLinear(e) && !e.isDeleted && !down?.has(e.id) && (e.customData?.flow === true || this.stepFlow.has(e.id)),
    );
  }

  /** Start/stop the flow loop to match the scene. */
  private syncFlow() {
    if (!this.flowCanvas) return;
    if (this.flowEls().length || this.anim) {
      if (!this.flowRaf) this.flowRaf = requestAnimationFrame(this.tickFlow);
    } else if (this.flowDrawn) {
      const ctx = this.flowCanvas.getContext("2d")!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.flowCanvas.width, this.flowCanvas.height);
      this.flowDrawn = false;
    }
  }

  private tickFlow = (t: number) => {
    this.flowRaf = 0;
    const c = this.flowCanvas;
    if (!c) return;
    const els = this.flowEls();
    const ctx = c.getContext("2d")!;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    this.flowDrawn = els.length > 0 || !!this.anim;
    if (!els.length && !this.anim) return;
    this.paintFlow(ctx, t);
    if (this.anim) {
      ctx.save();
      const keep = this.anim(ctx, t);
      ctx.restore();
      if (!keep) this.anim = null;
    }
    if (!els.length && !this.anim) return;
    if (!document.hidden) this.flowRaf = requestAnimationFrame(this.tickFlow);
    else document.addEventListener("visibilitychange", () => this.syncFlow(), { once: true });
  };

  /** Seconds after which the flow repeats exactly (looping exports); 0 = free running. */
  private flowLoop = 0;

  /**
   * The same drawing seen through another viewport, for exports: `elements`
   * only, and never touching the screen or this engine's state.
   */
  offscreen(elements: DrawElement[], vp: Viewport, width: number, height: number, flowLoop: number, setAnim: DrawEngine["setAnim"]): DrawEngine {
    const v = Object.create(this) as DrawEngine;
    v.els = elements;
    v.vp = vp;
    v.width = width;
    v.height = height;
    v.editingId = null;
    v.stepFlow = new Set();
    v.flowLoop = flowLoop;
    v.setAnim = setAnim;
    v.dimmed = null;
    v.invalidate = () => {};
    return v;
  }

  /** The moving marks on flowing arrows at time t (ms). */
  paintFlow(ctx: CanvasRenderingContext2D, t: number) {
    const els = this.flowEls();
    const bg = this.app.viewBackgroundColor || "#ffffff";
    for (const el of els) {
      if (this.editingId === el.id) continue;
      const pts = this.flowPath(el).map(([x, y]) => this.toScreen(x, y));
      const xs = pts.map((p) => p[0]),
        ys = pts.map((p) => p[1]);
      if (Math.max(...xs) < -20 || Math.min(...xs) > this.width + 20 || Math.max(...ys) < -20 || Math.min(...ys) > this.height + 20) continue;
      const style = ((el.customData?.flowStyle as FlowStyle | undefined) ?? "dots") as FlowStyle;
      const speed = (el.customData?.flowSpeed as FlowSpeed | undefined) ?? "normal";
      const color = el.strokeColor === "transparent" ? "#1e1e1e" : el.strokeColor;
      ctx.globalAlpha = el.opacity / 100;
      drawFlow(ctx, pts, {
        style,
        speed: loopSpeed(style, speed === "slow" ? 0.5 : speed === "fast" ? 2 : 1, this.flowLoop),
        t,
        color,
        bg,
        width: Math.max(1, el.strokeWidth * this.vp.zoom),
        endGap: el.type === "arrow" && el.endArrowhead ? 10 : 0,
      });
    }
    ctx.globalAlpha = 1;
  }

  /** Scene-space path a flow follows (curved lines sampled as Catmull-Rom). */
  private flowPath(el: LinearElement): Point[] {
    const raw = el.points.map(([px, py]) => this.linearPointScene(el, px, py));
    if (!el.roundness || el.elbowed || raw.length < 3) return raw;
    const out: Point[] = [];
    for (let i = 0; i < raw.length - 1; i++) {
      const p0 = raw[Math.max(0, i - 1)],
        p1 = raw[i],
        p2 = raw[i + 1],
        p3 = raw[Math.min(raw.length - 1, i + 2)];
      for (let s = 0; s < 12; s++) {
        const u = s / 12,
          u2 = u * u,
          u3 = u2 * u;
        const f = (a: number, b: number, c2: number, d2: number) =>
          0.5 * (2 * b + (-a + c2) * u + (2 * a - 5 * b + 4 * c2 - d2) * u2 + (-a + 3 * b - 3 * c2 + d2) * u3);
        out.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
      }
    }
    out.push(raw[raw.length - 1]);
    return out;
  }

  dispose() {
    cancelAnimationFrame(this.flowRaf);
    this.flowRaf = 0;
    cancelAnimationFrame(this.raf);
    window.clearTimeout(this.rafFallback);
    this.raf = 0;
  }

  private draw() {
    if (!this.width) return;
    try {
      this.drawUnsafe();
    } catch (e) {
      this.hooks.onRenderError?.(e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e));
    }
  }

  private drawUnsafe() {
    renderStatic({
      canvas: this.staticCanvas,
      elements: this.els,
      vp: this.vp,
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      background: this.app.viewBackgroundColor || "#ffffff",
      gridSize: this.app.gridSize,
      pattern: this.pattern(),
      onError: (el, e) => this.hooks.onRenderError?.(`${el.type}: ${e instanceof Error ? e.message : String(e)}`),
      opts: {
        files: this.files,
        onImageLoad: () => this.invalidate(),
        faded: this.dimmed ? new Set([...this.faded, ...this.dimmed]) : this.faded,
        reinvert: this.dark,
        hidden: this.editingId ? new Set([this.editingId]) : undefined,
      },
    });
    this.drawOverlay();
    this.syncFlow();
  }

  private drawOverlay() {
    const ctx = this.overlay.getContext("2d")!;
    const { dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    const accent = "#6965db";
    const g = this.gesture;
    if (!this.viewMode) {
      const sel = this.selectedElements();
      // Per-element outlines.
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      for (const el of sel) this.strokeBox(ctx, el, sel.length > 1 ? [3, 3] : []);
      const handles = this.handles();
      if (sel.length > 1) {
        const b = commonBounds(sel)!;
        const [x0, y0] = this.toScreen(b[0], b[1]);
        const [x1, y1] = this.toScreen(b[2], b[3]);
        ctx.setLineDash([]);
        ctx.strokeRect(x0 - 4, y0 - 4, x1 - x0 + 8, y1 - y0 + 8);
      }
      ctx.setLineDash([]);
      for (const [name, [hx, hy]] of handles) {
        const [sx, sy] = this.toScreen(hx, hy);
        ctx.fillStyle = "#fff";
        ctx.strokeStyle = accent;
        ctx.beginPath();
        if (name === "rotate") ctx.arc(sx, sy, 4.5, 0, Math.PI * 2);
        else if (ctx.roundRect) ctx.roundRect(sx - 4.5, sy - 4.5, 9, 9, 2);
        else ctx.rect(sx - 4.5, sy - 4.5, 9, 9);
        ctx.fill();
        ctx.stroke();
      }
      // Linear point handles.
      if (sel.length === 1 && isLinear(sel[0]) && !sel[0].locked) {
        const el = sel[0];
        // Midpoint handles: drag one to bend the line (adds a point).
        if (!el.elbowed || !el.angle) {
          for (const [mx, my] of this.midpoints(el)) {
            if (Number.isNaN(mx)) continue;
            const [sx, sy] = this.toScreen(mx, my);
            ctx.fillStyle = "rgba(105,101,219,0.35)";
            ctx.beginPath();
            ctx.arc(sx, sy, 4, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        for (const [i, [px, py]] of el.points.entries()) {
          if (el.elbowed && i > 0 && i < el.points.length - 1) continue;
          const [wx, wy] = this.linearPointScene(el, px, py);
          const [sx, sy] = this.toScreen(wx, wy);
          ctx.fillStyle = "#fff";
          ctx.strokeStyle = accent;
          ctx.beginPath();
          ctx.arc(sx, sy, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }
    if (this.guides.length) {
      ctx.strokeStyle = "#e64980";
      ctx.lineWidth = 2;
      ctx.setLineDash([]);
      ctx.beginPath();
      for (const l of this.guides) {
        const [x0, y0] = l.axis === "x" ? this.toScreen(l.at, l.from) : this.toScreen(l.from, l.at);
        const [x1, y1] = l.axis === "x" ? this.toScreen(l.at, l.to) : this.toScreen(l.to, l.at);
        const over = 12;
        if (l.gap) {
          // A measure: a line with a small bar at each end.
          const t = 5;
          if (l.axis === "x") {
            const x = Math.round(x0) + 0.5;
            ctx.moveTo(x, y0), ctx.lineTo(x, y1);
            for (const y of [y0 + 1, y1 - 1]) ctx.moveTo(x - t, y), ctx.lineTo(x + t, y);
          } else {
            const y = Math.round(y0) + 0.5;
            ctx.moveTo(x0, y), ctx.lineTo(x1, y);
            for (const x of [x0 + 1, x1 - 1]) ctx.moveTo(x, y - t), ctx.lineTo(x, y + t);
          }
        } else if (l.axis === "x") ctx.moveTo(Math.round(x0) + 0.5, y0 - over), ctx.lineTo(Math.round(x1) + 0.5, y1 + over);
        else ctx.moveTo(x0 - over, Math.round(y0) + 0.5), ctx.lineTo(x1 + over, Math.round(y1) + 0.5);
      }
      ctx.stroke();
    }
    if (this.bindHint) {
      const t = this.get(this.bindHint);
      if (t) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2.5;
        this.strokeBox(ctx, t, []);
        ctx.lineWidth = 1;
      }
    }
    if (g?.kind === "marquee") {
      const [x0, y0] = this.toScreen(g.start[0], g.start[1]);
      const [x1, y1] = this.toScreen(g.cur[0], g.cur[1]);
      ctx.fillStyle = "rgba(105,101,219,0.08)";
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    }
    // Laser trail (fades over ~1s).
    if (this.laser.length) {
      const now = performance.now();
      this.laser = this.laser.filter((p) => now - p.t < 1000);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let i = 1; i < this.laser.length; i++) {
        const a = this.laser[i - 1],
          b = this.laser[i];
        const life = 1 - (now - b.t) / 1000;
        ctx.strokeStyle = `rgba(255,40,40,${life})`;
        ctx.lineWidth = 2 + 4 * life;
        const [ax, ay] = this.toScreen(a.x, a.y);
        const [bx, by] = this.toScreen(b.x, b.y);
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      }
      if (this.laser.length) this.invalidate();
    }
  }

  private strokeBox(ctx: CanvasRenderingContext2D, el: DrawElement, dash: number[]) {
    const [a, b, c, d] = elementBox(el);
    const [cx, cy] = elementCenter(el);
    const pad = 4 / this.vp.zoom;
    const pts: Point[] = [
      [a - pad, b - pad],
      [c + pad, b - pad],
      [c + pad, d + pad],
      [a - pad, d + pad],
    ].map(([x, y]) => this.toScreen(...rotatePoint(x, y, cx, cy, el.angle)));
    ctx.setLineDash(dash);
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.stroke();
  }

  private linearPointScene(el: DrawElement, px: number, py: number): Point {
    const [cx, cy] = elementCenter(el);
    return rotatePoint(el.x + px, el.y + py, cx, cy, el.angle);
  }

  /** Scene midpoints of each segment of a line (skipping very short ones). */
  private midpoints(el: LinearElement): Point[] {
    const out: Point[] = [];
    for (let i = 0; i < el.points.length - 1; i++) {
      const [ax, ay] = el.points[i];
      const [bx, by] = el.points[i + 1];
      if (Math.hypot(bx - ax, by - ay) * this.vp.zoom < 24) out.push([NaN, NaN]);
      else out.push(this.linearPointScene(el, (ax + bx) / 2, (ay + by) / 2));
    }
    return out;
  }

  /** Index of the editable point of a line under p (elbow lines: ends only), or -1. */
  private linearPointAt(el: DrawElement, p: Point): number {
    if (!isLinear(el)) return -1;
    const tol = 8 / this.vp.zoom;
    return el.points.findIndex(([px, py], k) => {
      if (el.elbowed && k > 0 && k < el.points.length - 1) return false;
      const [wx, wy] = this.linearPointScene(el, px, py);
      return Math.hypot(wx - p[0], wy - p[1]) <= tol;
    });
  }

  /** While a line is being drawn: shape it as if its ends were already glued. */
  private previewGlue(id: string, startId: string | null, start: Point, endId: string | null, end: Point) {
    const el = this.get(id) as LinearElement;
    const bind = (t: string | null, p: Point) => (t && this.get(t) ? newBinding(this.get(t)!, p, this.vp.zoom) : null);
    const r = glueLinear({ ...el, startBinding: bind(startId, start), endBinding: bind(endId, end) } as LinearElement, (x) => this.get(x), this.els);
    if (r) this.replace(new Map([[id, { ...r, startBinding: null, endBinding: null }]]));
  }

  /** Re-route an elbow line after its ends changed. */
  private routeElbow(id: string) {
    const el = this.get(id) as LinearElement | undefined;
    if (!el?.elbowed) return;
    const r = glueLinear(el, (x) => this.get(x), this.els);
    if (r) this.els = this.els.map((e) => (e.id === id ? r : e));
  }

  /** Transform handles (scene coordinates) for the current selection. */
  handles(): [Handle, Point][] {
    const sel = this.selectedElements().filter((e) => !(e.type === "text" && e.containerId));
    if (!sel.length || this.viewMode || sel.some((e) => e.locked)) return [];
    const z = this.vp.zoom;
    const pad = 4 / z;
    const out: [Handle, Point][] = [];
    if (sel.length === 1) {
      const el = sel[0];
      if (isLinear(el) && (el.points.length <= 2 || el.elbowed)) return [];
      const [a, b, c, d] = elementBox(el);
      const [cx, cy] = elementCenter(el);
      const w = c - a,
        h = d - b;
      const tiny = w * z < 20 || h * z < 20;
      const pos: [Handle, number, number][] = [
        ["nw", a - pad, b - pad],
        ["ne", c + pad, b - pad],
        ["sw", a - pad, d + pad],
        ["se", c + pad, d + pad],
      ];
      if (!tiny && el.type !== "text") {
        pos.push(["n", (a + c) / 2, b - pad], ["s", (a + c) / 2, d + pad], ["w", a - pad, (b + d) / 2], ["e", c + pad, (b + d) / 2]);
      }
      pos.push(["rotate", (a + c) / 2, b - pad - 22 / z]);
      for (const [n, x, y] of pos) out.push([n, rotatePoint(x, y, cx, cy, el.angle)]);
      return out;
    }
    const [a, b, c, d] = commonBounds(sel)!;
    const p = 8 / z;
    out.push(
      ["nw", [a - p, b - p]],
      ["ne", [c + p, b - p]],
      ["sw", [a - p, d + p]],
      ["se", [c + p, d + p]],
      ["rotate", [(a + c) / 2, b - p - 22 / z]],
    );
    return out;
  }

  private handleAt(x: number, y: number): Handle | null {
    const tol = HANDLE_PX / this.vp.zoom;
    for (const [n, [hx, hy]] of this.handles()) if (Math.abs(x - hx) <= tol && Math.abs(y - hy) <= tol) return n;
    return null;
  }

  /** Topmost element under the point; labels resolve to their container. */
  hitTest(x: number, y: number, includeLocked = false): DrawElement | null {
    const tol = 6 / this.vp.zoom;
    for (let i = this.els.length - 1; i >= 0; i--) {
      const el = this.els[i];
      if (el.isDeleted || (el.locked && !includeLocked)) continue;
      if (hitElement(el, x, y, tol)) {
        if (el.type === "text" && el.containerId) return this.get(el.containerId) ?? el;
        return el;
      }
    }
    return null;
  }

  /** Clicking a grouped element selects its whole outermost group. */
  private expandGroups(ids: Iterable<string>): Set<string> {
    const out = new Set<string>();
    for (const id of ids) {
      const el = this.get(id);
      if (!el) continue;
      const g = el.groupIds[el.groupIds.length - 1];
      if (!g) {
        out.add(id);
        continue;
      }
      for (const e of this.els) if (e.groupIds.includes(g) && !e.isDeleted) out.add(e.id);
    }
    return out;
  }

  // ------------------------------------------------------------ pointer

  pointerDown(e: PointerEvent) {
    // A primary press starts a fresh gesture: anything still tracked is a
    // pointer whose "up" never arrived (WKWebView drops some), and must not
    // turn this press into a two-finger pinch.
    if (e.isPrimary || e.pointerType === "mouse") {
      if (this.gesture && this.gesture.kind !== "pinch") this.endStaleGesture();
      this.pointers.clear();
    }
    this.pointers.set(e.pointerId, [e.clientX, e.clientY]);
    const p = this.toScene(e.clientX, e.clientY);
    this.lastScene = p;
    if (this.pointers.size === 2 && e.pointerType !== "mouse") {
      this.cancelGesture();
      const [a, b] = [...this.pointers.values()];
      const r = this.staticCanvas.getBoundingClientRect();
      this.gesture = {
        kind: "pinch",
        dist: Math.hypot(a[0] - b[0], a[1] - b[1]),
        center: [(a[0] + b[0]) / 2 - r.left, (a[1] + b[1]) / 2 - r.top],
        zoom: this.vp.zoom,
        scrollX: this.vp.scrollX,
        scrollY: this.vp.scrollY,
      };
      return;
    }
    if (this.editingId) return;
    const tool = this.hooks.getTool();
    if (e.button === 1 || this.spaceDown || tool === "hand" || (e.button === 0 && this.viewMode && tool !== "laser")) {
      this.gesture = { kind: "pan", sx: e.clientX, sy: e.clientY, scrollX: this.vp.scrollX, scrollY: this.vp.scrollY };
      this.hooks.onCursor("grabbing");
      return;
    }
    if (e.button !== 0) return;
    const style = this.hooks.getStyle();
    const snap = (pt: Point): Point => this.snap(pt);

    if (this.multi) {
      // Multi-point line: each click commits a point; clicking the last point finishes.
      const el = this.get(this.multi.id) as LinearElement | undefined;
      if (!el) return void (this.multi = null);
      const pts = el.points;
      const prev = pts[pts.length - 2];
      const [px, py] = [el.x + prev[0], el.y + prev[1]];
      if (Math.hypot(p[0] - px, p[1] - py) < 10 / this.vp.zoom) return this.finishMulti();
      const sp = snap(p);
      const next = mutate(el, { points: [...pts.slice(0, -1), [sp[0] - el.x, sp[1] - el.y], [sp[0] - el.x, sp[1] - el.y]] });
      this.replace(new Map([[el.id, next]]));
      return this.changed(false);
    }

    switch (tool) {
      case "selection": {
        const sel = this.selectedElements();
        // A line's own end points win over the box handles sitting on top of them.
        const endIdx = sel.length === 1 && isLinear(sel[0]) && !sel[0].locked ? this.linearPointAt(sel[0], p) : -1;
        const h = sel.length && endIdx < 0 ? this.handleAt(p[0], p[1]) : null;
        if (h) {
          const ids = this.withDependents(this.selected);
          const originals = new Map(this.els.filter((x) => ids.has(x.id)).map((x) => [x.id, x]));
          const main = sel.filter((x) => !(x.type === "text" && x.containerId));
          const single = main.length === 1 ? main[0] : null;
          if (h === "rotate") {
            const center: Point = single ? elementCenter(single) : (() => {
              const b = commonBounds(main)!;
              return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] as Point;
            })();
            this.gesture = { kind: "rotate", before: this.els, originals, center, startAngle: Math.atan2(p[1] - center[1], p[0] - center[0]), single };
          } else {
            this.gesture = { kind: "resize", handle: h, before: this.els, originals, box: single ? elementBox(single) : commonBounds(main)!, single };
          }
          return;
        }
        if (sel.length === 1 && isLinear(sel[0]) && !sel[0].locked) {
          const el = sel[0];
          const tol = 8 / this.vp.zoom;
          const i = endIdx;
          if (i >= 0) {
            this.gesture = { kind: "point", id: el.id, index: i, before: this.els };
            this.ownBend(el);
            return;
          }
          if (!el.elbowed) {
            const m = this.midpoints(el).findIndex(([mx, my]) => Math.hypot(mx - p[0], my - p[1]) <= tol);
            if (m >= 0) {
              const before = this.els;
              const [ax, ay] = el.points[m];
              const [bx, by] = el.points[m + 1];
              const pts = [...el.points.slice(0, m + 1), [(ax + bx) / 2, (ay + by) / 2] as [number, number], ...el.points.slice(m + 1)];
              this.els = this.els.map((x) => (x.id === el.id ? mutate(el, { points: pts }) : x));
              this.gesture = { kind: "point", id: el.id, index: m + 1, before };
              this.ownBend(el);
              return this.changed(false);
            }
          } else if (!el.angle) {
            // Elbow: drag a segment sideways to move that leg of the route.
            const m = this.midpoints(el).findIndex(([mx, my]) => Math.hypot(mx - p[0], my - p[1]) <= tol);
            if (m >= 0) {
              const before = this.els;
              let pts = el.points.map((q) => [q[0], q[1]] as [number, number]);
              let k = m;
              // A leg touching an end gets a short stub there, so the end stays put.
              const stub = (a: [number, number], b: [number, number]): [number, number] => {
                const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
                const d = Math.min(20, len / 3);
                return [a[0] + ((b[0] - a[0]) / len) * d, a[1] + ((b[1] - a[1]) / len) * d];
              };
              if (k === pts.length - 2) {
                const last = pts.length - 1;
                const sE = stub(pts[last], pts[last - 1]);
                pts = [...pts.slice(0, last), sE, [sE[0], sE[1]], pts[last]];
              }
              if (k === 0) {
                const sS = stub(pts[0], pts[1]);
                pts = [pts[0], sS, [sS[0], sS[1]], ...pts.slice(1)];
                k = 2;
              }
              const horizontal = Math.abs(pts[k][1] - pts[k + 1][1]) < 0.5;
              this.gesture = { kind: "segment", id: el.id, index: k, horizontal, start: p, base: pts, before, moved: false };
              return;
            }
          }
        }
        const hit = this.hitTest(p[0], p[1]);
        if (hit) {
          const group = this.expandGroups([hit.id]);
          if (e.shiftKey) {
            const all = [...group].every((id) => this.selected.has(id));
            for (const id of group) all ? this.selected.delete(id) : this.selected.add(id);
            this.changed(false);
            if (all) return;
          } else if (!this.selected.has(hit.id)) {
            this.selected = group;
            this.changed(false);
          }
          const before = this.els;
          if (e.altKey) {
            // Alt-drag: leave the originals, drag copies.
            const { next, ids } = this.duplicateIds(this.selected, 0);
            this.els = next;
            this.selected = ids;
          }
          const ids = this.withDependents(this.selected);
          // Pods travel with the worker node box they run in.
          const pods = new Set(this.els.filter((x) => ids.has(k8sOf(x)?.node ?? "")).flatMap((x) => [x.id, ...x.groupIds]));
          if (pods.size) for (const x of this.els) if (pods.has(x.id) || x.groupIds.some((gid) => pods.has(gid))) ids.add(x.id);
          const originals = new Map(this.els.filter((x) => ids.has(x.id) && !x.locked).map((x) => [x.id, x]));
          this.gesture = { kind: "move", start: p, before, originals, moved: e.altKey };
          return;
        }
        if (!e.shiftKey && this.selected.size) {
          this.selected.clear();
          this.changed(false);
        }
        this.gesture = { kind: "marquee", start: p, cur: p, additive: new Set(e.shiftKey ? this.selected : []) };
        return;
      }
      case "rectangle":
      case "diamond":
      case "ellipse":
      case "database":
      case "frame": {
        const sp = snap(p);
        const el =
          tool === "frame"
            ? newFrame(sp[0], sp[1], `Frame ${this.els.filter((x) => x.type === "frame").length + 1}`)
            : tool === "database"
              ? newDatabase(sp[0], sp[1], style)
              : newShape(tool, sp[0], sp[1], style);
        const before = this.els;
        this.els = [...this.els, el];
        this.selected = new Set();
        this.gesture = { kind: "create", id: el.id, start: sp, before };
        return this.changed(false);
      }
      case "arrow":
      case "line": {
        const sp = snap(p);
        const el = newLinear(tool, sp[0], sp[1], style);
        const startTarget = bindTargetAt(this.els, p, this.vp.zoom, new Set())?.id ?? null;
        const before = this.els;
        this.els = [...this.els, el];
        this.selected = new Set();
        this.gesture = { kind: "linear", id: el.id, before, start: sp, dragged: false, startTarget };
        return this.changed(false);
      }
      case "freedraw": {
        const el = newFreeDraw(p[0], p[1], style, e.pointerType !== "pen");
        const withP = { ...el, pressures: e.pointerType === "pen" ? [e.pressure] : [] };
        const before = this.els;
        this.els = [...this.els, withP];
        this.selected = new Set();
        this.gesture = { kind: "freedraw", id: el.id, before };
        return this.changed(false);
      }
      case "text": {
        const hit = this.hitTest(p[0], p[1]) ?? this.containerAt(p);
        if (hit?.type === "text") return this.startEditing(hit.id);
        if (hit && (hit.type === "rectangle" || hit.type === "diamond" || hit.type === "ellipse" || isLinear(hit))) {
          return this.editContainerText(hit);
        }
        return this.createTextAt(p);
      }
      case "eraser":
        this.gesture = { kind: "erase", last: p, hit: new Set() };
        this.eraseAt(p, p);
        return;
      case "laser":
        this.gesture = { kind: "laser" };
        this.laser.push({ x: p[0], y: p[1], t: performance.now() });
        this.invalidate();
        return;
    }
  }

  pointerMove(e: PointerEvent) {
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, [e.clientX, e.clientY]);
    const p = this.toScene(e.clientX, e.clientY);
    this.lastScene = p;
    const g = this.gesture;
    if (!g) {
      if (this.multi) {
        const el = this.get(this.multi.id) as LinearElement | undefined;
        if (el) {
          let [x, y] = this.snap(p);
          const prev = el.points[el.points.length - 2];
          if (e.shiftKey) [x, y] = this.snapLine([el.x + prev[0], el.y + prev[1]], [x, y]);
          const pts = [...el.points.slice(0, -1), [x - el.x, y - el.y] as [number, number]];
          this.replace(new Map([[el.id, { ...el, points: pts }]]));
          this.invalidate();
        }
        return;
      }
      this.updateHoverCursor(p);
      return;
    }
    switch (g.kind) {
      case "pinch": {
        if (this.pointers.size < 2) return;
        const [a, b] = [...this.pointers.values()];
        const r = this.staticCanvas.getBoundingClientRect();
        const dist = Math.hypot(a[0] - b[0], a[1] - b[1]);
        const center: Point = [(a[0] + b[0]) / 2 - r.left, (a[1] + b[1]) / 2 - r.top];
        const z = clamp(g.zoom * (dist / (g.dist || 1)), 0.1, 30);
        // Keep the scene point under the starting pinch centre under the current one.
        const px = g.center[0] / g.zoom - g.scrollX;
        const py = g.center[1] / g.zoom - g.scrollY;
        this.vp = { zoom: z, scrollX: center[0] / z - px, scrollY: center[1] / z - py };
        return this.viewChanged();
      }
      case "pan": {
        this.vp = { ...this.vp, scrollX: g.scrollX + (e.clientX - g.sx) / this.vp.zoom, scrollY: g.scrollY + (e.clientY - g.sy) / this.vp.zoom };
        return this.viewChanged();
      }
      case "marquee": {
        g.cur = p;
        const box: Bounds = [Math.min(g.start[0], p[0]), Math.min(g.start[1], p[1]), Math.max(g.start[0], p[0]), Math.max(g.start[1], p[1])];
        const hits = this.els.filter((el) => !el.isDeleted && !el.locked && !(el.type === "text" && el.containerId) && insideBox(el, box)).map((el) => el.id);
        this.selected = new Set([...g.additive, ...this.expandGroups(hits)]);
        return this.changed(false);
      }
      case "move": {
        let dx = p[0] - g.start[0];
        let dy = p[1] - g.start[1];
        if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
        const onGrid = this.app.gridModeEnabled && !!this.app.gridSize;
        if (g.box === undefined) g.box = movingBox([...g.originals.values()]);
        // Cmd or Ctrl: move freely.
        const lineUp = this.guidesOn && g.box && !(e.metaKey || e.ctrlKey) && Math.hypot(dx, dy) * this.vp.zoom > 3;
        const at = (): Bounds => [g.box![0] + dx, g.box![1] + dy, g.box![2] + dx, g.box![3] + dy];
        if (lineUp) {
          g.targets = guideTargets(g.before, new Set(g.originals.keys()), this.viewBox());
          if (!onGrid) {
            const tol = 6 / this.vp.zoom;
            const sx = e.shiftKey && !dx ? 0 : guideSnap(at(), g.targets, 0, tol),
              sy = e.shiftKey && !dy ? 0 : guideSnap(at(), g.targets, 1, tol);
            dx += sx;
            dy += sy;
          }
        }
        if (onGrid && this.app.gridSize) {
          const first = [...g.originals.values()][0];
          if (first) {
            const gs = this.app.gridSize;
            dx = Math.round((first.x + dx) / gs) * gs - first.x;
            dy = Math.round((first.y + dy) / gs) * gs - first.y;
          }
        }
        this.guides = lineUp ? guideLines(at(), g.targets!) : [];
        if (Math.abs(dx) + Math.abs(dy) > 0) g.moved = true;
        const upd = new Map<string, DrawElement>();
        for (const [id, o] of g.originals) upd.set(id, { ...o, x: o.x + dx, y: o.y + dy });
        this.replace(upd);
        return this.changed(false);
      }
      case "create": {
        const el = this.get(g.id);
        if (!el) return;
        let [x, y] = this.snap(p);
        let w = x - g.start[0];
        let h = y - g.start[1];
        if (e.shiftKey) {
          const m = Math.max(Math.abs(w), Math.abs(h));
          w = Math.sign(w || 1) * m;
          h = Math.sign(h || 1) * m;
        }
        let x0 = g.start[0],
          y0 = g.start[1];
        if (e.altKey) {
          x0 -= w;
          y0 -= h;
          w *= 2;
          h *= 2;
        }
        const nx = Math.min(x0, x0 + w),
          ny = Math.min(y0, y0 + h);
        this.replace(new Map([[el.id, { ...el, x: nx, y: ny, width: Math.abs(w), height: Math.abs(h) }]]));
        return this.invalidate();
      }
      case "linear": {
        const el = this.get(g.id) as LinearElement | undefined;
        if (!el) return;
        let [x, y] = this.snap(p);
        if (e.shiftKey) [x, y] = this.snapLine(g.start, [x, y]);
        if (Math.hypot(x - g.start[0], y - g.start[1]) > 4 / this.vp.zoom) g.dragged = true;
        this.replace(new Map([[el.id, { ...el, x: g.start[0], y: g.start[1], points: [[0, 0], [x - g.start[0], y - g.start[1]]] }]]));
        this.bindHint = g.dragged ? this.bindTarget(el.id, p) : null;
        g.at = p;
        // Shown as it will be once dropped.
        if (g.dragged) this.previewGlue(el.id, g.startTarget === this.bindHint ? null : g.startTarget, g.start, g.startTarget === this.bindHint ? null : this.bindHint, p);
        else this.routeElbow(el.id);
        return this.invalidate();
      }
      case "segment": {
        const el = this.get(g.id) as LinearElement | undefined;
        if (!el) return;
        const [x, y] = this.snap(p);
        const d = g.horizontal ? y - g.start[1] : x - g.start[0];
        if (Math.abs(d) * this.vp.zoom > 2) g.moved = true;
        if (!g.moved) return;
        const pts = g.base.map((q, i) =>
          i === g.index || i === g.index + 1 ? ((g.horizontal ? [q[0], q[1] + d] : [q[0] + d, q[1]]) as [number, number]) : q,
        );
        this.replace(new Map([[el.id, { ...el, points: pts, customData: { ...(el.customData ?? {}), elbowManual: true } }]]));
        return this.changed(false);
      }
      case "point": {
        const el = this.get(g.id) as LinearElement | undefined;
        if (!el) return;
        const [cx, cy] = elementCenter(el);
        let [x, y] = rotatePoint(...this.snap(p), cx, cy, -el.angle);
        if (e.shiftKey && el.points.length > 1) {
          const nb = el.points[g.index === 0 ? 1 : g.index - 1];
          [x, y] = this.snapLine([el.x + nb[0], el.y + nb[1]], [x, y]);
        }
        let pts = el.points.map((pt, i) => (i === g.index ? ([x - el.x, y - el.y] as [number, number]) : pt));
        const isEnd = g.index === 0 || g.index === el.points.length - 1;
        if (el.elbowed) {
          // Only the ends move; the route in between is recomputed.
          pts = [pts[0], pts[pts.length - 1]];
          g.index = g.index === 0 ? 0 : 1;
        }
        this.replace(new Map([[el.id, { ...el, points: pts }]]));
        if (el.elbowed) {
          // Route with the dragged end loose — its old glue must not pull it back.
          const cur0 = this.get(el.id) as LinearElement;
          const cur = { ...cur0, customData: { ...(cur0.customData ?? {}), elbowManual: undefined } } as LinearElement;
          if (cur0.customData?.elbowManual) this.replace(new Map([[el.id, cur]]));
          const key = g.index === 0 ? "startBinding" : "endBinding";
          const r = glueLinear({ ...cur, [key]: null } as LinearElement, (x) => this.get(x), this.els);
          if (r) this.replace(new Map([[el.id, { ...r, [key]: cur[key] } as LinearElement]]));
          if (g.index) g.index = (this.get(el.id) as LinearElement).points.length - 1;
        }
        this.bindHint = isEnd ? this.bindTarget(el.id, p) : null;
        g.at = p;
        if (this.bindHint) {
          const cur = this.get(el.id) as LinearElement;
          const key = g.index === 0 ? "startBinding" : "endBinding";
          const r = glueLinear({ ...cur, [key]: newBinding(this.get(this.bindHint)!, p, this.vp.zoom) } as LinearElement, (x) => this.get(x), this.els);
          if (r) this.replace(new Map([[el.id, { ...r, [key]: cur[key] } as LinearElement]]));
          if (g.index) g.index = (this.get(el.id) as LinearElement).points.length - 1;
        }
        return this.changed(false);
      }
      case "freedraw": {
        const el = this.get(g.id) as FreeDrawElement | undefined;
        if (!el) return;
        const pt: [number, number] = [p[0] - el.x, p[1] - el.y];
        const last = el.points[el.points.length - 1];
        if (last && Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 0.5 / this.vp.zoom) return;
        const pressures = el.simulatePressure ? el.pressures : [...el.pressures, e.pressure || 0.5];
        this.replace(new Map([[el.id, { ...el, points: [...el.points, pt], pressures }]]));
        return this.invalidate();
      }
      case "resize":
        this.resizeTo(g, p, e.shiftKey, e.altKey, e.metaKey || e.ctrlKey);
        return this.changed(false);
      case "rotate": {
        let a = Math.atan2(p[1] - g.center[1], p[0] - g.center[0]);
        const upd = new Map<string, DrawElement>();
        if (g.single) {
          let angle = a + Math.PI / 2;
          if (e.shiftKey) angle = snapAngle(angle);
          angle = ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
          for (const [id, o] of g.originals) {
            if (id === g.single.id || (o.type === "text" && o.containerId === g.single.id)) upd.set(id, { ...o, angle });
          }
        } else {
          let delta = a - g.startAngle;
          if (e.shiftKey) delta = snapAngle(delta);
          for (const [id, o] of g.originals) {
            const [cx, cy] = elementCenter(o);
            const [nx, ny] = rotatePoint(cx, cy, g.center[0], g.center[1], delta);
            upd.set(id, { ...o, x: o.x + nx - cx, y: o.y + ny - cy, angle: (((o.angle + delta) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) });
          }
        }
        this.replace(upd);
        return this.changed(false);
      }
      case "erase":
        this.eraseAt(g.last, p);
        g.last = p;
        return;
      case "laser":
        this.laser.push({ x: p[0], y: p[1], t: performance.now() });
        return this.invalidate();
    }
  }

  pointerUp(e: PointerEvent) {
    this.pointers.delete(e.pointerId);
    const g = this.gesture;
    if (!g) return;
    if (g.kind === "pinch") {
      if (this.pointers.size < 2) this.gesture = null;
      return;
    }
    this.gesture = null;
    this.bindHint = null;
    this.guides = [];
    switch (g.kind) {
      case "pan":
        this.hooks.onCursor(this.hooks.getTool() === "hand" ? "grab" : "");
        return;
      case "marquee":
        return this.changed(false);
      case "move": {
        if (!g.moved) return this.changed(false);
        for (const id of g.originals.keys()) {
          const el = this.get(id);
          if (!el || !isLinear(el)) continue;
          const sMoved = !!el.startBinding && g.originals.has(el.startBinding.elementId);
          const eMoved = !!el.endBinding && g.originals.has(el.endBinding.elementId);
          if (sMoved || eMoved) {
            // Moved with one of its shapes: the other end stays glued and stretches.
            const r = glueLinear(el, (x) => this.get(x), this.els);
            if (r) this.els = this.els.map((x) => (x.id === id ? r : x));
            continue;
          }
          // Moved on its own: each end glues to whatever it was dropped on (or nothing).
          let first: string | null = null;
          for (const end of ["start", "end"] as const) {
            const cur = this.get(id) as LinearElement;
            const pt = this.endPointScene(cur, end === "start" ? 0 : cur.points.length - 1);
            let t = this.bindTarget(id, pt);
            if (t && (g.originals.has(t) || t === first)) t = null;
            if (end === "start") first = t;
            const was = (end === "start" ? cur.startBinding : cur.endBinding)?.elementId ?? null;
            if (t || was) this.bindEnd(id, end, t, pt);
          }
        }
        this.finalizeIds(new Set(g.originals.keys()));
        this.pushHistory(g.before);
        return this.changed(true);
      }
      case "create": {
        const el = this.get(g.id);
        if (!el) return;
        if (el.width < 2 && el.height < 2) {
          // A click without a drag: drop in a default-size shape (frames need a drag).
          if (el.type === "frame") {
            this.els = g.before;
            return this.changed(false);
          }
          const s = 100;
          this.replace(new Map([[el.id, mutate(el, { x: el.x - s / 2, y: el.y - s / 2, width: s, height: s * (isDatabase(el) ? 1.2 : el.type === "rectangle" ? 0.6 : 1) })]]));
        }
        const created = this.get(g.id)!;
        if (created.type === "frame") this.adoptIntoFrame(created);
        this.finalizeIds(new Set([g.id]));
        this.selected = new Set([g.id]);
        this.pushHistory(g.before);
        this.hooks.onToolDone();
        return this.changed(true);
      }
      case "linear": {
        const el = this.get(g.id) as LinearElement | undefined;
        if (!el) return;
        if (!g.dragged) {
          // Click (no drag): continue as a multi-point line.
          this.multi = { id: el.id, before: g.before, startTarget: g.startTarget, start: g.start };
          return this.invalidate();
        }
        this.replace(new Map([[el.id, normalizePoints(mutate(el, {}))]]));
        this.glueNew(el.id, g.startTarget, g.start, g.at);
        this.selected = new Set([el.id]);
        this.pushHistory(g.before);
        this.hooks.onToolDone();
        return this.changed(true);
      }
      case "segment": {
        if (!g.moved) return this.changed(false);
        const el = this.get(g.id) as LinearElement | undefined;
        if (el) {
          const pts = simplify(el.points.map((q) => [q[0], q[1]] as Point)) as [number, number][];
          this.replace(new Map([[el.id, normalizePoints(mutate(el, { points: pts }))]]));
        }
        this.relayoutLabels(new Set([g.id]));
        this.pushHistory(g.before);
        return this.changed(true);
      }
      case "point": {
        const el = this.get(g.id) as LinearElement | undefined;
        if (el) {
          this.replace(new Map([[el.id, normalizePoints(mutate(el, {}))]]));
          const last = el.points.length - 1;
          if (g.index === 0 || g.index === last) {
            const n = this.get(g.id) as LinearElement;
            // Over a shape the end already sits where it glues: go by the pointer.
            const over = g.at && this.bindTarget(g.id, g.at);
            const p = over ? g.at! : this.endPointScene(n, g.index === 0 ? 0 : n.points.length - 1);
            this.bindEnd(g.id, g.index === 0 ? "start" : "end", this.bindTarget(g.id, p), p);
          }
        }
        this.relayoutLabels(new Set([g.id]));
        this.pushHistory(g.before);
        return this.changed(true);
      }
      case "freedraw": {
        const el = this.get(g.id) as FreeDrawElement | undefined;
        if (!el) return;
        let fixed = el;
        if (el.points.length === 1) fixed = { ...el, points: [[0, 0], [0.01, 0.01]], pressures: el.pressures.length ? [...el.pressures, el.pressures[0]] : [] };
        this.replace(new Map([[el.id, normalizePoints(mutate(fixed, {}))]]));
        this.pushHistory(g.before);
        // Pen stays selected-off so you can keep drawing.
        return this.changed(true);
      }
      case "resize":
      case "rotate": {
        this.finalizeIds(new Set(g.originals.keys()));
        this.relayoutLabels(new Set(g.originals.keys()));
        this.pushHistory(g.before);
        return this.changed(true);
      }
      case "erase": {
        this.faded.clear();
        if (!g.hit.size) return this.invalidate();
        const ids = this.withDependents(g.hit);
        this.deleteIds(ids);
        return;
      }
      case "laser":
        return;
    }
  }

  /** A gesture whose pointer-up was lost: finish it as if released. */
  private endStaleGesture() {
    const id = [...this.pointers.keys()][0] ?? 1;
    this.pointerUp({ pointerId: id } as PointerEvent);
  }

  /** Forget every tracked pointer (window blur, lost capture). */
  resetPointers() {
    if (this.gesture?.kind === "pinch") this.gesture = null;
    else if (this.gesture) this.endStaleGesture();
    this.pointers.clear();
  }

  private cancelGesture() {
    const g = this.gesture;
    this.gesture = null;
    this.bindHint = null;
    this.guides = [];
    if (!g) return;
    if (g.kind === "create" || g.kind === "linear" || g.kind === "freedraw" || g.kind === "move" || g.kind === "resize" || g.kind === "rotate" || g.kind === "point" || g.kind === "segment") {
      this.els = g.before;
    }
    this.faded.clear();
    this.changed(false);
  }

  /** Glue both ends of a just-drawn line/arrow to the shapes they were drawn on. */
  private glueNew(id: string, startTarget: string | null, start: Point, at?: Point) {
    const el = this.get(id) as LinearElement | undefined;
    if (!el) return;
    const endP = at && this.bindTarget(id, at) ? at : this.endPointScene(el, el.points.length - 1);
    const endTarget = this.bindTarget(id, endP);
    // Start and end on the same shape (a line drawn inside it): leave it free.
    if (startTarget && startTarget === endTarget) return;
    if (startTarget && this.get(startTarget)) this.bindEnd(id, "start", startTarget, start);
    if (endTarget) this.bindEnd(id, "end", endTarget, endP);
  }

  /** Finish a click-by-click line (Enter/Escape/double-click/click on last point). */
  finishMulti() {
    const m = this.multi;
    if (!m) return;
    this.multi = null;
    const el = this.get(m.id) as LinearElement | undefined;
    if (!el) return;
    let pts = el.points.slice(0, -1);
    if (pts.length < 2) {
      this.els = m.before;
      return this.changed(false);
    }
    // Drop zero-length tail segments.
    pts = pts.filter((p, i) => i === 0 || Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) > 0.5);
    if (pts.length < 2) {
      this.els = m.before;
      return this.changed(false);
    }
    this.replace(new Map([[el.id, normalizePoints(mutate(el, { points: pts }))]]));
    if (el.elbowed) {
      // Click-by-click elbow: keep only the ends and route between them.
      const n = this.get(el.id) as LinearElement;
      this.els = this.els.map((x) => (x.id === n.id ? { ...n, points: [n.points[0], n.points[n.points.length - 1]] } : x));
      this.routeElbow(el.id);
    }
    this.glueNew(el.id, m.startTarget, m.start);
    this.selected = new Set([el.id]);
    this.pushHistory(m.before);
    this.hooks.onToolDone();
    this.changed(true);
  }

  isDrawingMulti = () => !!this.multi;

  doubleClick(e: MouseEvent) {
    if (this.viewMode) return;
    if (this.multi) return this.finishMulti();
    const p = this.toScene(e.clientX, e.clientY);
    const tool = this.hooks.getTool();
    if (tool !== "selection" && tool !== "text") return;
    const hit = this.hitTest(p[0], p[1]) ?? this.containerAt(p);
    if (hit?.type === "text") return this.startEditing(hit.id);
    if (hit && (hit.type === "rectangle" || hit.type === "diamond" || hit.type === "ellipse" || isLinear(hit))) return this.editContainerText(hit);
    if (!hit) this.createTextAt(p);
  }

  /**
   * A right click: selects what is under the pointer (locked things too, so they
   * can be unlocked) unless it already is, or nothing on empty canvas.
   */
  pickAt(clientX: number, clientY: number): Point {
    this.resetPointers();
    const p = this.toScene(clientX, clientY);
    this.lastScene = p;
    const hit = this.hitTest(p[0], p[1]) ?? this.hitTest(p[0], p[1], true);
    if (!hit) this.clearSelection();
    else if (!this.selected.has(hit.id)) {
      this.selected = this.expandGroups([hit.id]);
      this.changed(false);
    }
    return p;
  }

  /** The selection as things that move as one: groups (an icon with its label), or single objects. */
  units(): DrawElement[][] {
    const units = new Map<string, DrawElement[]>();
    for (const e of this.selectedElements()) {
      if (e.type === "text" && e.containerId) continue;
      const k = e.groupIds[e.groupIds.length - 1] ?? e.id;
      units.set(k, [...(units.get(k) ?? []), e]);
    }
    return [...units.values()];
  }

  /** What "Edit text" works on: one text, shape, line or icon label; null when there is not just one. */
  private textTarget(): DrawElement | null {
    const units = this.units();
    if (units.length !== 1 || units[0].some((e) => e.locked)) return null;
    const texts = units[0].filter((e) => e.type === "text");
    if (texts.length === 1) return texts[0];
    const can = units[0].filter((e) => e.type === "text" || e.type === "rectangle" || e.type === "diamond" || e.type === "ellipse" || isLinear(e));
    return can.length === 1 ? can[0] : null;
  }

  canEditText = () => !!this.textTarget();

  editText() {
    const t = this.textTarget();
    if (t) t.type === "text" ? this.startEditing(t.id) : this.editContainerText(t);
  }

  /** Topmost shape whose interior contains the point (even when unfilled). */
  private containerAt(p: Point): DrawElement | null {
    for (let i = this.els.length - 1; i >= 0; i--) {
      const el = this.els[i];
      if (el.isDeleted || el.locked || (el.type !== "rectangle" && el.type !== "diamond" && el.type !== "ellipse")) continue;
      const [cx, cy] = elementCenter(el);
      const [lx, ly] = rotatePoint(p[0], p[1], cx, cy, -el.angle);
      if (lx >= el.x && lx <= el.x + el.width && ly >= el.y && ly <= el.y + el.height) return el;
    }
    return null;
  }

  wheel(e: WheelEvent) {
    e.preventDefault();
    const r = this.staticCanvas.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) {
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.01));
      return this.zoomAt(this.vp.zoom * factor, e.clientX - r.left, e.clientY - r.top);
    }
    const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
    const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
    this.vp = { ...this.vp, scrollX: this.vp.scrollX - dx / this.vp.zoom, scrollY: this.vp.scrollY - dy / this.vp.zoom };
    this.viewChanged();
  }

  private updateHoverCursor(p: Point) {
    const tool = this.hooks.getTool();
    if (tool === "hand" || this.spaceDown) return this.hooks.onCursor("grab");
    if (tool !== "selection") return this.hooks.onCursor(tool === "eraser" ? "cell" : tool === "text" ? "text" : "crosshair");
    const h = this.selected.size ? this.handleAt(p[0], p[1]) : null;
    if (h) {
      const map: Record<Handle, string> = { n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize", ne: "nesw-resize", sw: "nesw-resize", nw: "nwse-resize", se: "nwse-resize", rotate: "grab" };
      return this.hooks.onCursor(map[h]);
    }
    this.hooks.onCursor(this.hitTest(p[0], p[1]) ? "move" : "");
  }

  // ------------------------------------------------------------ geometry helpers

  private snap(p: Point): Point {
    const gs = this.app.gridModeEnabled ? this.app.gridSize : null;
    if (!gs) return p;
    return [Math.round(p[0] / gs) * gs, Math.round(p[1] / gs) * gs];
  }

  private snapLine(from: Point, to: Point): Point {
    const a = snapAngle(Math.atan2(to[1] - from[1], to[0] - from[0]));
    const d = Math.hypot(to[0] - from[0], to[1] - from[1]);
    return [from[0] + Math.cos(a) * d, from[1] + Math.sin(a) * d];
  }

  /** The part of the scene on screen. */
  private viewBox(): Bounds {
    const { scrollX, scrollY, zoom } = this.vp;
    return [-scrollX, -scrollY, this.width / zoom - scrollX, this.height / zoom - scrollY];
  }

  /** `free`: do not line up with other objects. */
  private resizeTo(g: Extract<Gesture, { kind: "resize" }>, p: Point, shift: boolean, alt: boolean, free: boolean) {
    const upd = new Map<string, DrawElement>();
    const h = g.handle;
    // What lines up: the object itself, or in a group everything but labels and arrows. Not when it is turned.
    const main = g.single ? movingBox([g.single]) && (g.single.angle ? null : g.box) : movingBox([...g.originals.values()]);
    const targets = this.guidesOn && main && !free ? guideTargets(g.before, new Set(g.originals.keys()), this.viewBox()) : null;
    const tol = 6 / this.vp.zoom;
    /** Where the dragged edge on an axis goes to line up; null = nothing near. */
    const pull = (x0: number, y0: number, x1: number, y1: number, i: 0 | 1): number | null => {
      const start = h.includes(i ? "n" : "w");
      if (!targets || (!start && !h.includes(i ? "s" : "e"))) return null;
      const lo = i ? y0 : x0,
        hi = i ? y1 : x1;
      return edgeSnap([Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)], targets, i, start ? lo > hi : hi > lo, tol);
    };
    const [a, b, c, d] = g.box;
    if (g.single) {
      const o = g.originals.get(g.single.id)!;
      const [cx, cy] = elementCenter(o);
      const [lx, ly] = rotatePoint(p[0], p[1], cx, cy, -o.angle);
      let x0 = a,
        y0 = b,
        x1 = c,
        y1 = d;
      if (h.includes("w")) x0 = lx;
      if (h.includes("e")) x1 = lx;
      if (h.includes("n")) y0 = ly;
      if (h.includes("s")) y1 = ly;
      const keepAspect = shift || o.type === "text" || o.type === "image";
      const push = (dx: number, dy: number) => {
        h.includes("w") ? (x0 += dx) : (x1 += dx);
        h.includes("n") ? (y0 += dy) : (y1 += dy);
      };
      if (!keepAspect || h.length === 1) {
        const dx = pull(x0, y0, x1, y1, 0),
          dy = pull(x0, y0, x1, y1, 1);
        push(dx ?? 0, dy ?? 0);
      }
      if (keepAspect && h.length === 2) {
        const ratio = (c - a) / Math.max(1e-6, d - b);
        const w = x1 - x0,
          hh = y1 - y0;
        if (Math.abs(w) / ratio > Math.abs(hh)) {
          const nh = (Math.abs(w) / ratio) * Math.sign(hh || 1);
          h.includes("n") ? (y0 = y1 - nh) : (y1 = y0 + nh);
        } else {
          const nw = Math.abs(hh) * ratio * Math.sign(w || 1);
          h.includes("w") ? (x0 = x1 - nw) : (x1 = x0 + nw);
        }
        // Only one side can line up; the other follows to keep the shape.
        const dx = pull(x0, y0, x1, y1, 0),
          dy = pull(x0, y0, x1, y1, 1);
        const slope = ((y1 - y0) / (x1 - x0 || 1)) * (h.includes("w") === h.includes("n") ? 1 : -1);
        if (dx !== null && (dy === null || Math.abs(dx) <= Math.abs(dy))) push(dx, dx * slope);
        else if (dy !== null && slope) push(dy / slope, dy);
      }
      if (alt) {
        const mx = (a + c) / 2,
          my = (b + d) / 2;
        if (h.includes("w")) x1 = 2 * mx - x0;
        if (h.includes("e")) x0 = 2 * mx - x1;
        if (h.includes("n")) y1 = 2 * my - y0;
        if (h.includes("s")) y0 = 2 * my - y1;
      }
      const nb: Bounds = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
      const sx = (x1 - x0) / Math.max(1e-6, c - a);
      const sy = (y1 - y0) / Math.max(1e-6, d - b);
      let next = this.scaleInto(o, g.box, nb, sx < 0, sy < 0);
      // Keep the anchor fixed under rotation: move by the rotated centre shift.
      if (o.angle) {
        const ncx = (nb[0] + nb[2]) / 2,
          ncy = (nb[1] + nb[3]) / 2;
        const [rx, ry] = rotatePoint(ncx, ncy, cx, cy, o.angle);
        next = { ...next, x: next.x + rx - ncx, y: next.y + ry - ncy };
      }
      upd.set(o.id, next);
    } else {
      // Multi-selection: uniform scale from the opposite corner.
      const ax = h.includes("w") ? c : a;
      const ay = h.includes("n") ? d : b;
      let s = Math.max(0.02, Math.max(Math.abs(p[0] - ax) / Math.max(1, c - a), Math.abs(p[1] - ay) / Math.max(1, d - b)));
      if (targets && main) {
        const at = (v: number, i: 0 | 1) => (i ? ay + (v - ay) * s : ax + (v - ax) * s);
        const now: [number, number, number, number] = [at(main[0], 0), at(main[1], 1), at(main[2], 0), at(main[3], 1)];
        let best = Infinity,
          to = s;
        for (const i of [0, 1] as const) {
          const d = pull(...now, i);
          const from = i ? ay : ax,
            edge = main[h.includes(i ? "n" : "w") ? i : i + 2];
          if (d === null || Math.abs(d) >= best || Math.abs(edge - from) < 1) continue;
          best = Math.abs(d);
          to = (at(edge, i) + d - from) / (edge - from);
        }
        s = Math.max(0.02, to);
      }
      for (const [id, o] of g.originals) {
        const [ox0, oy0, ox1, oy1] = elementBox(o);
        const nb: Bounds = [ax + (ox0 - ax) * s, ay + (oy0 - ay) * s, ax + (ox1 - ax) * s, ay + (oy1 - ay) * s];
        const fixed: Bounds = [Math.min(nb[0], nb[2]), Math.min(nb[1], nb[3]), Math.max(nb[0], nb[2]), Math.max(nb[1], nb[3])];
        upd.set(id, this.scaleInto(o, [ox0, oy0, ox1, oy1], fixed, false, false, s));
      }
    }
    this.replace(upd);
    // Labels follow their resized containers live.
    this.relayoutLabels(new Set(upd.keys()), false);
    const done = targets && movingBox(g.single ? [this.get(g.single.id)!] : [...upd.keys()].map((id) => this.get(id)!));
    if (!done) this.guides = [];
    else {
      // Which edges moved (past the other side they trade places; with Alt both move).
      const side = (i: 0 | 1, start: string, end: string) => {
        if (!h.includes(start) && !h.includes(end)) return null;
        if (alt && g.single) return undefined;
        const past = g.single && (h.includes(start) ? p[i] > g.box[i + 2] : p[i] < g.box[i]);
        return h.includes(start) !== !!past ? "lo" : "hi";
      };
      this.guides = guideLines(done, targets!, { x: side(0, "w", "e"), y: side(1, "n", "s") });
    }
  }

  /** Map an element from box `from` onto box `to` (unrotated frame). */
  private scaleInto(o: DrawElement, from: Bounds, to: Bounds, flipX: boolean, flipY: boolean, uniform?: number): DrawElement {
    const fw = Math.max(1e-6, from[2] - from[0]),
      fh = Math.max(1e-6, from[3] - from[1]);
    const sx = (to[2] - to[0]) / fw,
      sy = (to[3] - to[1]) / fh;
    if (isPointBased(o)) {
      const pts = o.points.map(([px, py]) => {
        let wx = o.x + px,
          wy = o.y + py;
        let rx = (wx - from[0]) / fw,
          ry = (wy - from[1]) / fh;
        if (flipX) rx = 1 - rx;
        if (flipY) ry = 1 - ry;
        wx = to[0] + rx * (to[2] - to[0]);
        wy = to[1] + ry * (to[3] - to[1]);
        return [wx, wy] as [number, number];
      });
      const [x0, y0] = pts[0];
      const rel = pts.map(([x, y]) => [x - x0, y - y0] as [number, number]);
      const [a, b, c, d] = pointsBounds(rel);
      return { ...o, x: x0, y: y0, points: rel, width: c - a, height: d - b };
    }
    const base = { ...o, x: to[0], y: to[1], width: to[2] - to[0], height: to[3] - to[1] };
    if (o.type === "text") {
      const f = uniform ?? Math.min(sx, sy);
      const fontSize = Math.max(4, o.fontSize * f);
      const m = measureText(o.text, fontSize, o.fontFamily, o.lineHeight);
      return { ...(base as TextElement), fontSize, width: m.width, height: m.height };
    }
    if (o.type === "image" && (flipX || flipY)) {
      return { ...base, scale: [o.scale[0] * (flipX ? -1 : 1), o.scale[1] * (flipY ? -1 : 1)] } as DrawElement;
    }
    return base as DrawElement;
  }

  /** Bump versions of live-edited elements so caches/exports see final state. */
  private finalizeIds(ids: Set<string>) {
    const upd = new Map<string, DrawElement>();
    for (const id of ids) {
      const el = this.get(id);
      if (el) upd.set(id, mutate(el, {}));
    }
    this.replace(upd);
    this.reassignFrames(ids);
  }

  /** Labels under icons follow their text (ids of the texts that changed). */
  private fitLabels(ids: Iterable<string>) {
    for (const id of ids) this.replace(new Map(fitLabel(this.els, id).map((e) => [e.id, e])));
  }

  /** Re-wrap/re-centre labels of the given containers. */
  private relayoutLabels(ids: Set<string>, bump = true) {
    const upd = new Map<string, DrawElement>();
    for (const t of this.els) {
      if (t.type !== "text" || !t.containerId || !ids.has(t.containerId) || t.isDeleted) continue;
      const c = upd.get(t.containerId) ?? this.get(t.containerId);
      if (!c) continue;
      const r = layoutBoundText(c, t);
      upd.set(c.id, bump ? r.container : { ...r.container, version: c.version });
      upd.set(t.id, r.text);
    }
    this.replace(upd);
  }

  private adoptIntoFrame(frame: DrawElement) {
    const box = elementBounds(frame);
    const upd = new Map<string, DrawElement>();
    for (const e of this.els) {
      if (e.id === frame.id || e.type === "frame" || e.isDeleted) continue;
      if (insideBox(e, box)) upd.set(e.id, { ...e, frameId: frame.id });
    }
    this.replace(upd);
    // Frames render beneath their content.
    this.els = [frame, ...this.els.filter((e) => e.id !== frame.id)];
  }

  /** After a move: elements dropped into a frame join it; dragged out, they leave. */
  private reassignFrames(ids: Set<string>) {
    const frames = this.els.filter((e) => (e.type === "frame" || e.type === "magicframe") && !e.isDeleted);
    if (!frames.length) return;
    const upd = new Map<string, DrawElement>();
    for (const id of ids) {
      const e = this.get(id);
      if (!e || e.type === "frame" || e.type === "magicframe" || ids.has(e.frameId ?? "")) continue;
      const host = frames.find((f) => insideBox(e, elementBounds(f)));
      const fid = host?.id ?? null;
      if (fid !== e.frameId) upd.set(id, { ...e, frameId: fid });
    }
    this.replace(upd);
  }

  // ------------------------------------------------------------ erase

  private eraseAt(from: Point, to: Point) {
    const steps = Math.max(1, Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1]) / (4 / this.vp.zoom)));
    const g = this.gesture as Extract<Gesture, { kind: "erase" }> | null;
    for (let i = 0; i <= steps; i++) {
      const x = from[0] + ((to[0] - from[0]) * i) / steps;
      const y = from[1] + ((to[1] - from[1]) * i) / steps;
      const hit = this.hitTest(x, y);
      if (hit && g) {
        for (const id of this.expandGroups([hit.id])) {
          g.hit.add(id);
          this.faded.add(id);
        }
      }
    }
    this.invalidate();
  }

  // ------------------------------------------------------------ text

  createTextAt(p: Point) {
    const style = this.hooks.getStyle();
    const lh = style.fontSize * 1.25;
    const el = newText(p[0], p[1] - lh / 2, "", style);
    const before = this.els;
    this.els = [...this.els, el];
    this.textBefore = before;
    this.selected = new Set([el.id]);
    this.startEditing(el.id, true);
  }

  private editContainerText(c: DrawElement) {
    const existing = this.els.find((e) => e.type === "text" && e.containerId === c.id && !e.isDeleted);
    if (existing) return this.startEditing(existing.id);
    const style = this.hooks.getStyle();
    const before = this.els;
    const t = newText(0, 0, "", { ...style, textAlign: "center", strokeColor: c.strokeColor === "transparent" ? style.strokeColor : c.strokeColor }, c.id);
    const cont = mutate(c, { boundElements: [...(c.boundElements ?? []), { id: t.id, type: "text" as const }] });
    const laid = layoutBoundText(cont, t);
    this.els = [...this.els.map((e) => (e.id === c.id ? laid.container : e)), laid.text];
    this.textBefore = before;
    this.selected = new Set([c.id]);
    this.startEditing(laid.text.id, true);
  }

  private textBefore: DrawElement[] | null = null;

  startEditing(id: string, isNew = false) {
    if (!isNew) this.textBefore = this.els;
    this.editingId = id;
    this.hooks.onEditText(id);
    this.invalidate();
  }

  /** Live text update from the editor overlay. */
  updateText(id: string, value: string) {
    const t = this.get(id) as TextElement | undefined;
    if (!t) return;
    const upd = new Map<string, DrawElement>();
    if (t.containerId) {
      const c = this.get(t.containerId);
      if (c) {
        const r = layoutBoundText(c, { ...t, originalText: value, text: value });
        upd.set(c.id, r.container);
        upd.set(t.id, r.text);
      }
    } else {
      const m = measureText(value, t.fontSize, t.fontFamily, t.lineHeight);
      upd.set(id, mutate(t, { text: value, originalText: value, width: m.width, height: m.height }));
    }
    this.replace(upd);
    this.fitLabels([id]);
    this.invalidate();
  }

  finishEditing() {
    const id = this.editingId;
    if (!id) return;
    this.editingId = null;
    this.hooks.onEditText(null);
    const t = this.get(id) as TextElement | undefined;
    const before = this.textBefore ?? this.els;
    this.textBefore = null;
    if (t && !t.originalText.trim()) {
      // Empty text is removed (and unlinked from its container).
      this.els = this.els
        .filter((e) => e.id !== id)
        .map((e) => (t.containerId && e.id === t.containerId ? { ...e, boundElements: (e.boundElements ?? []).filter((b) => b.id !== id) } : e));
      this.selected.delete(id);
    }
    if (this.els !== before) this.pushHistory(before);
    this.hooks.onToolDone();
    this.changed(this.els !== before);
  }

  // ------------------------------------------------------------ actions

  deleteIds(ids: Set<string>) {
    const all = this.withDependents(ids);
    const next = this.els
      .filter((e) => !all.has(e.id))
      .map((e) => {
        let el = e;
        if (e.boundElements?.some((b) => all.has(b.id))) el = { ...el, boundElements: e.boundElements.filter((b) => !all.has(b.id)) };
        if (e.frameId && all.has(e.frameId)) el = { ...el, frameId: null };
        if (isLinear(el) && ((el.startBinding && all.has(el.startBinding.elementId)) || (el.endBinding && all.has(el.endBinding.elementId)))) {
          el = { ...el, startBinding: el.startBinding && all.has(el.startBinding.elementId) ? null : el.startBinding, endBinding: el.endBinding && all.has(el.endBinding.elementId) ? null : el.endBinding } as LinearElement;
        }
        return el;
      });
    this.selected.clear();
    this.commit(next);
  }

  deleteSelected() {
    if (this.selected.size) this.deleteIds(new Set(this.selected));
  }

  /** Copies of `ids` (with labels/frame children), offset by `offset`. */
  private duplicateIds(ids: Iterable<string>, offset: number): { next: DrawElement[]; ids: Set<string> } {
    const all = this.withDependents(ids);
    const { copies, idMap } = cloneElements(this.els.filter((e) => all.has(e.id)), offset, offset);
    const top = new Set([...ids].map((id) => idMap.get(id)!).filter(Boolean));
    return { next: [...this.els, ...copies], ids: top };
  }

  duplicateSelected() {
    if (!this.selected.size) return;
    const { next, ids } = this.duplicateIds(this.selected, 10);
    this.commit(next, ids);
  }

  selectAll() {
    this.selected = new Set(this.els.filter((e) => !e.isDeleted && !e.locked && !(e.type === "text" && e.containerId)).map((e) => e.id));
    this.changed(false);
  }

  clearSelection() {
    if (!this.selected.size) return;
    this.selected.clear();
    this.changed(false);
  }

  nudge(dx: number, dy: number) {
    const ids = this.withDependents(this.selected);
    if (!ids.size) return;
    this.commit(this.els.map((e) => (ids.has(e.id) && !e.locked ? mutate(e, { x: e.x + dx, y: e.y + dy }) : e)));
  }

  /** Apply style props to the selection (and its labels where relevant). */
  applyStyle(patch: Partial<Record<string, unknown>>) {
    const sel = this.withDependents(this.selected);
    if (!sel.size) return;
    const next = this.els.map((e) => {
      if (!sel.has(e.id)) return e;
      const p: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) {
        if (k === "roundness") {
          if (e.type === "rectangle" || e.type === "diamond" || e.type === "ellipse")
            p.roundness = v === "round" ? { type: e.type === "rectangle" ? 3 : 2 } : null;
        } else if (k === "flow") {
          if (isLinear(e)) p.customData = { ...(e.customData ?? {}), ...((p.customData as object) ?? {}), flow: v ? true : undefined };
        } else if (k === "flowStyle" || k === "flowSpeed") {
          if (isLinear(e)) p.customData = { ...(e.customData ?? {}), ...((p.customData as object) ?? {}), flow: true, [k]: v };
        } else if (k === "fx") {
          // Merge effect switches; text only glows, linear elements have no gradient.
          const cur = (e.customData?.fx as Fx | undefined) ?? {};
          const want = { ...cur, ...(v as Fx) };
          if (e.type === "text") (want.shadow = undefined), (want.card = undefined), (want.gradient = undefined);
          if (isLinear(e) || e.type === "image") want.gradient = undefined;
          for (const key of Object.keys(want) as (keyof Fx)[]) if (!want[key]) delete want[key];
          const cd = { ...(e.customData ?? {}), ...((p.customData as object) ?? {}), fx: Object.keys(want).length ? want : undefined };
          p.customData = cd;
        } else if (k === "jumps") {
          if (isLinear(e)) p.customData = { ...(e.customData ?? {}), ...((p.customData as object) ?? {}), jumps: v ? undefined : false };
        } else if (k === "arrowType") {
          if (isLinear(e)) {
            p.roundness = v === "round" ? { type: 2 } : null;
            p.elbowed = v === "elbow";
            if (e.customData?.elbowManual) p.customData = { ...e.customData, elbowManual: undefined };
            // Leaving elbow: keep just the ends (the right-angle route is meaningless now).
            let pts: [number, number][] = e.elbowed && v !== "elbow" ? [e.points[0], e.points[e.points.length - 1]] : e.points;
            // A straight line made curved gets a gentle bend so the change shows;
            // made straight again, that bend (if nobody moved it) goes away.
            const bowed = !!e.customData?.bow && pts.length === 3;
            if (v === "round" && pts.length === 2) pts = [pts[0], bowPoint(pts[0], pts[1]), pts[1]];
            else if (v !== "round" && bowed) pts = [pts[0], pts[2]];
            if (pts.length === 3 && pts !== e.points) p.customData = { ...(e.customData ?? {}), ...((p.customData as object) ?? {}), elbowManual: undefined, bow: true };
            else if (bowed) p.customData = { ...(e.customData ?? {}), ...((p.customData as object) ?? {}), bow: undefined };
            if (pts !== e.points) {
              const xs = pts.map((q) => q[0]),
                ys = pts.map((q) => q[1]);
              p.points = pts;
              p.width = Math.max(...xs) - Math.min(...xs);
              p.height = Math.max(...ys) - Math.min(...ys);
            }
          }
        } else if (k === "fontSize" || k === "fontFamily" || k === "textAlign") {
          if (e.type === "text") p[k] = v;
        } else if (k === "startArrowhead" || k === "endArrowhead") {
          if (e.type === "arrow") p[k] = v;
        } else if (k === "backgroundColor" || k === "fillStyle") {
          if (e.type !== "text" && e.type !== "freedraw" && e.type !== "image") p[k] = v;
        } else if (k === "strokeColor") {
          if (e.type !== "image") p[k] = v;
        } else p[k] = v;
      }
      if (!Object.keys(p).length) return e;
      let u = mutate(e, p as Partial<DrawElement>);
      if (u.type === "text" && !u.containerId && ("fontSize" in p || "fontFamily" in p)) {
        const m = measureText(u.text, u.fontSize, u.fontFamily, u.lineHeight);
        u = { ...u, width: m.width, height: m.height };
      }
      return u;
    });
    const before = this.els;
    this.els = next;
    for (const id of sel) this.routeElbow(id);
    this.relayoutLabels(sel);
    if ("fontSize" in patch || "fontFamily" in patch) this.fitLabels(sel);
    this.pushHistory(before);
    this.changed(true);
  }

  group() {
    const sel = this.selectedElements();
    if (sel.length < 2) return;
    const gid = randomId();
    const ids = this.withDependents(this.selected);
    this.commit(this.els.map((e) => (ids.has(e.id) ? mutate(e, { groupIds: [...e.groupIds, gid] }) : e)));
  }

  ungroup() {
    const ids = this.withDependents(this.selected);
    let changed = false;
    const next = this.els.map((e) => {
      if (!ids.has(e.id) || !e.groupIds.length) return e;
      changed = true;
      return mutate(e, { groupIds: e.groupIds.slice(0, -1) });
    });
    if (changed) this.commit(next);
  }

  /** z-order: "front" | "back" | "forward" | "backward". */
  layer(dir: "front" | "back" | "forward" | "backward") {
    const ids = this.withDependents(this.selected);
    if (!ids.size) return;
    let arr = [...this.els];
    if (dir === "front") arr = [...arr.filter((e) => !ids.has(e.id)), ...arr.filter((e) => ids.has(e.id))];
    else if (dir === "back") arr = [...arr.filter((e) => ids.has(e.id)), ...arr.filter((e) => !ids.has(e.id))];
    else if (dir === "forward") {
      for (let i = arr.length - 2; i >= 0; i--) {
        if (ids.has(arr[i].id) && !ids.has(arr[i + 1].id)) [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]];
      }
    } else {
      for (let i = 1; i < arr.length; i++) {
        if (ids.has(arr[i].id) && !ids.has(arr[i - 1].id)) [arr[i], arr[i - 1]] = [arr[i - 1], arr[i]];
      }
    }
    // Labels always sit right above their container.
    const labels = new Map<string, DrawElement[]>();
    for (const e of arr) if (e.type === "text" && e.containerId) labels.set(e.containerId, [...(labels.get(e.containerId) ?? []), e]);
    const out: DrawElement[] = [];
    for (const e of arr) {
      if (e.type === "text" && e.containerId && arr.some((c) => c.id === e.containerId)) continue;
      out.push(e, ...(labels.get(e.id) ?? []));
    }
    this.commit(out);
  }

  align(how: "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom") {
    const sel = this.selectedElements().filter((e) => !(e.type === "text" && e.containerId));
    if (sel.length < 2) return;
    const units = this.units();
    const all = commonBounds(sel)!;
    const upd = new Map<string, DrawElement>();
    for (const members of units) {
      const b = commonBounds(members)!;
      let dx = 0,
        dy = 0;
      if (how === "left") dx = all[0] - b[0];
      if (how === "right") dx = all[2] - b[2];
      if (how === "hcenter") dx = (all[0] + all[2]) / 2 - (b[0] + b[2]) / 2;
      if (how === "top") dy = all[1] - b[1];
      if (how === "bottom") dy = all[3] - b[3];
      if (how === "vcenter") dy = (all[1] + all[3]) / 2 - (b[1] + b[3]) / 2;
      for (const id of this.withDependents(members.map((m) => m.id))) {
        const e = this.get(id)!;
        upd.set(id, mutate(e, { x: e.x + dx, y: e.y + dy }));
      }
    }
    const before = this.els;
    this.replace(upd);
    this.pushHistory(before);
    this.changed(true);
  }

  distribute(axis: "x" | "y") {
    // Groups as units; an icon is measured without its label, like the guides do.
    const items = this.units().map((u) => ({ ids: u.map((e) => e.id), b: movingBox(u) ?? commonBounds(u)! }));
    if (items.length < 3) return;
    const i0 = axis === "x" ? 0 : 1,
      i1 = axis === "x" ? 2 : 3;
    items.sort((a, b) => a.b[i0] - b.b[i0]);
    const span = items[items.length - 1].b[i1] - items[0].b[i0];
    const total = items.reduce((s, it) => s + (it.b[i1] - it.b[i0]), 0);
    const gap = (span - total) / (items.length - 1);
    let pos = items[0].b[i0];
    const upd = new Map<string, DrawElement>();
    for (const it of items) {
      const d = pos - it.b[i0];
      for (const id of this.withDependents(it.ids)) {
        const e = this.get(id)!;
        upd.set(id, mutate(e, axis === "x" ? { x: e.x + d } : { y: e.y + d }));
      }
      pos += it.b[i1] - it.b[i0] + gap;
    }
    const before = this.els;
    this.replace(upd);
    this.pushHistory(before);
    this.changed(true);
  }

  toggleLock() {
    const ids = this.withDependents(this.selected);
    if (!ids.size) return;
    const lock = !this.selectedElements().every((e) => e.locked);
    this.commit(this.els.map((e) => (ids.has(e.id) ? mutate(e, { locked: lock }) : e)));
    if (lock) this.clearSelection();
  }

  flip(axis: "h" | "v") {
    const sel = this.selectedElements().filter((e) => !(e.type === "text" && e.containerId));
    if (!sel.length) return;
    const b = commonBounds(sel)!;
    const upd = new Map<string, DrawElement>();
    for (const e of sel) {
      const box = elementBox(e);
      const nb: Bounds =
        axis === "h"
          ? [b[0] + b[2] - box[2], box[1], b[0] + b[2] - box[0], box[3]]
          : [box[0], b[1] + b[3] - box[3], box[2], b[1] + b[3] - box[1]];
      let n = this.scaleInto(e, box, nb, axis === "h", axis === "v");
      if (e.type === "text") n = { ...n, fontSize: e.fontSize, width: e.width, height: e.height } as DrawElement;
      upd.set(e.id, mutate(n, { angle: e.angle ? Math.PI * 2 - e.angle : 0 }));
    }
    const before = this.els;
    this.replace(upd);
    this.relayoutLabels(new Set(upd.keys()));
    this.pushHistory(before);
    this.changed(true);
  }

  // ------------------------------------------------------------ clipboard / insert

  /** Selection as an Excalidraw clipboard payload. */
  copyPayload(): string | null {
    const ids = this.withDependents(this.selected);
    if (!ids.size) return null;
    const els = this.els.filter((e) => ids.has(e.id));
    const files: BinaryFiles = {};
    for (const e of els) if (e.type === "image" && e.fileId && this.files[e.fileId]) files[e.fileId] = this.files[e.fileId];
    return JSON.stringify({ type: "excalidraw/clipboard", elements: els, files });
  }

  /** Paste elements from an Excalidraw clipboard/file payload, centred on the cursor. */
  pasteElements(raw: unknown): boolean {
    const obj = raw as { type?: string; elements?: unknown[]; files?: BinaryFiles };
    if (!obj || !Array.isArray(obj.elements) || (obj.type !== "excalidraw/clipboard" && obj.type !== "excalidraw")) return false;
    const restored = restoreDoc({ elements: obj.elements }).elements;
    if (!restored.length) return true;
    Object.assign(this.files, obj.files ?? {});
    const b = commonBounds(restored)!;
    const [cx, cy] = this.lastScene;
    const { copies } = cloneElements(restored, cx - (b[0] + b[2]) / 2, cy - (b[1] + b[3]) / 2);
    const sel = copies.filter((e) => !(e.type === "text" && e.containerId)).map((e) => e.id);
    this.commit([...this.els, ...copies], sel);
    return true;
  }

  /**
   * Add freshly built elements (e.g. an AI diagram laid out around 0,0),
   * placed to the right of `beside` or centred in the view, then fit them in view.
   */
  insertElements(els: DrawElement[], beside?: DrawElement[], files?: BinaryFiles) {
    if (!els.length) return;
    if (files) this.files = { ...this.files, ...files };
    const b = commonBounds(els)!;
    let dx: number, dy: number;
    const near = beside?.length ? commonBounds(beside) : null;
    if (near) {
      dx = near[2] + 120 - b[0];
      dy = (near[1] + near[3]) / 2 - (b[1] + b[3]) / 2;
    } else {
      const cx = this.width / 2 / this.vp.zoom - this.vp.scrollX;
      const cy = this.height / 2 / this.vp.zoom - this.vp.scrollY;
      dx = cx - (b[0] + b[2]) / 2;
      dy = cy - (b[1] + b[3]) / 2;
      // Don't land on top of existing drawings: go to the right of them instead.
      const live = this.els.filter((e) => !e.isDeleted);
      const all = live.length ? commonBounds(live) : null;
      if (all && b[0] + dx < all[2] && b[2] + dx > all[0] && b[1] + dy < all[3] && b[3] + dy > all[1]) {
        dx = all[2] + 120 - b[0];
        dy = all[1] - b[1];
      }
    }
    const moved = els.map((e) => ({ ...e, x: e.x + dx, y: e.y + dy }));
    const sel = moved.filter((e) => !(e.type === "text" && e.containerId)).map((e) => e.id);
    this.commit([...this.els, ...moved], sel);
    // Make sure the result is visible without zooming in past 100%.
    const nb = commonBounds(moved)!;
    const [x0, y0] = this.toScreen(nb[0], nb[1]);
    const [x1, y1] = this.toScreen(nb[2], nb[3]);
    if (x0 < 0 || y0 < 0 || x1 > this.width || y1 > this.height) this.zoomToFit(1);
  }

  insertText(text: string) {
    const style = this.hooks.getStyle();
    const [x, y] = this.lastScene;
    const el = newText(x, y, text, style);
    this.commit([...this.els, el], [el.id]);
  }

  insertImage(fileId: string, dataURL: string, mimeType: string, w: number, h: number, at?: Point) {
    this.files[fileId] = { id: fileId, dataURL, mimeType, created: Date.now() };
    const max = 600 / this.vp.zoom;
    const s = Math.min(1, max / Math.max(w, h));
    const [cx, cy] = at ?? [this.width / 2 / this.vp.zoom - this.vp.scrollX, this.height / 2 / this.vp.zoom - this.vp.scrollY];
    const el = newImage(cx - (w * s) / 2, cy - (h * s) / 2, w * s, h * s, fileId, this.hooks.getStyle());
    this.commit([...this.els, el], [el.id]);
  }

  /** Replace the whole scene (open .excalidraw) as one undoable step. */
  replaceScene(doc: SceneDoc) {
    const before = this.els;
    this.els = doc.elements;
    this.files = { ...this.files, ...doc.files };
    this.app = { ...this.app, viewBackgroundColor: doc.appState.viewBackgroundColor, gridSize: doc.appState.gridSize, gridType: doc.appState.gridType };
    this.selected.clear();
    this.pushHistory(before);
    this.changed(true);
    this.zoomToFit();
  }

  setBackground(color: string) {
    this.app = { ...this.app, viewBackgroundColor: color };
    this.changed(true);
  }

  /** Snap to grid (the grid lines show while snapping if there is no other pattern). */
  setGrid(on: boolean) {
    if (on) this.app = { ...this.app, gridSize: this.app.gridSize ?? 20, gridModeEnabled: true };
    else this.app = { ...this.app, gridModeEnabled: false, ...(this.app.gridType ? {} : { gridSize: null }) };
    this.changed(true);
  }

  setGuides(on: boolean) {
    this.guidesOn = on;
    localStorage.setItem(GUIDES_KEY, on ? "1" : "0");
    this.changed(false);
  }

  /** Canvas pattern shown behind the drawing. */
  pattern(): Pattern {
    return this.app.gridSize ? (this.app.gridType ?? "lines") : "none";
  }

  setPattern(p: Pattern) {
    if (p === "none") this.app = { ...this.app, gridSize: null, gridModeEnabled: false, gridType: undefined };
    else this.app = { ...this.app, gridSize: this.app.gridSize ?? 20, gridType: p === "lines" ? undefined : p };
    this.changed(true);
  }

  /** Recolour the whole drawing (and canvas) for a theme, as one undo step. */
  applyTheme(t: Theme) {
    const before = this.els;
    const appBefore = this.app;
    const themed = themeElements(this.els, t, (e, color) => {
      if (e.type !== "image") return null;
      const r = recolorIso(e, color);
      if (!r) return null;
      this.files[r.file.id] = r.file;
      return r.el;
    });
    const fontChanged = new Set<string>();
    this.els = this.els.map((e, i) => {
      const n = themed[i];
      if (n === e) return e;
      let u = mutate(e, n);
      if (u.type === "text" && e.type === "text" && u.fontFamily !== e.fontFamily) {
        if (u.containerId) fontChanged.add(u.containerId);
        else {
          const m = measureText(u.text, u.fontSize, u.fontFamily, u.lineHeight);
          u = { ...u, width: m.width, height: m.height };
        }
      }
      return u;
    });
    if (fontChanged.size) this.relayoutLabels(fontChanged);
    this.fitLabels(this.els.filter((e, i) => e !== before[i] && e.type === "text").map((e) => e.id));
    this.app = { ...this.app, viewBackgroundColor: t.bg };
    const keepSnap = this.app.gridModeEnabled;
    if (t.pattern === "none") this.app = { ...this.app, gridType: undefined, gridSize: keepSnap ? this.app.gridSize : null };
    else this.app = { ...this.app, gridSize: this.app.gridSize ?? 20, gridType: t.pattern === "lines" ? undefined : t.pattern };
    this.pushHistory(before, appBefore);
    this.changed(true);
  }

  /** Square grid ↔ isometric guide lines (30°), drawn when the grid is on. */
  setIsoGrid(on: boolean) {
    this.setPattern(on ? "iso" : "lines");
  }

  setDark(on: boolean) {
    if (this.dark === on) return;
    this.dark = on;
    this.invalidate();
  }

  /** Drop an isometric icon (with its label pill) at the middle of the view, or with the icon centred on `at`. */
  insertIso(kind: IsoKind, label?: string, at?: Point): string {
    const cx = at ? at[0] : this.width / 2 / this.vp.zoom - this.vp.scrollX;
    const cy = at ? at[1] + 60 : this.height / 2 / this.vp.zoom - this.vp.scrollY;
    const { elements, files } = isoNode(kind, label ?? isoInfo(kind).label, cx, cy - 60, this.hooks.getStyle());
    this.files = { ...this.files, ...files };
    // Step aside from anything already sitting there.
    let dx = 0;
    const icon = at && elements.find(isoOf);
    const dy = icon ? at[1] - icon.y - icon.height / 2 : 0;
    const live = this.els.filter((e) => !e.isDeleted);
    const box = () => commonBounds(elements.map((e) => ({ ...e, x: e.x + dx })))!;
    for (let i = 0; i < (at ? 0 : 500); i++) {
      const b = box();
      const hit = live.filter((e) => boundsIntersect(elementBounds(e), b));
      if (!hit.length) break;
      dx += Math.max(...hit.map((e) => elementBounds(e)[2])) + 40 - b[0];
    }
    const moved = elements.map((e) => ({ ...e, x: e.x + dx, y: e.y + dy }));
    this.commit([...this.els, ...moved], moved.map((e) => e.id));
    return moved[0].id;
  }

  /** Drop a Kubernetes cluster template (control plane, nodes, pods, Service) into empty space. */
  insertK8sCluster() {
    this.insertBelow((x, y) => k8sCluster(x, y, this.hooks.getStyle(), new Set(this.els.flatMap((e) => (!e.isDeleted && k8sOf(e)?.app) || []))));
  }

  /** Drop a ready-made diagram into empty space. */
  insertTemplate(t: Template) {
    this.insertBelow((x, y) => buildTemplate(t, x, y, this.hooks.getStyle()));
  }

  private insertBelow(build: (x: number, y: number) => { elements: DrawElement[]; files: BinaryFiles }) {
    const live = this.els.filter((e) => !e.isDeleted);
    const all = commonBounds(live);
    const x = all ? all[0] : this.width / 2 / this.vp.zoom - this.vp.scrollX - 700;
    const y = all ? all[3] + 120 : this.height / 2 / this.vp.zoom - this.vp.scrollY - 300;
    const { elements, files } = build(x, y);
    this.files = { ...this.files, ...files };
    this.commit([...this.els, ...elements], []);
    this.reglue(elements.map((e) => e.id));
    this.zoomToFit(1);
    this.changed(true);
  }

  /** Change an element's Kubernetes settings (e.g. a Service's replicas). */
  setK8s(id: string, patch: Record<string, unknown>) {
    const before = this.els;
    // Services for the same app share its pods, so they agree on the settings too.
    const el = this.get(id);
    const own = el && k8sOf(el);
    const same = (e: DrawElement) => e.id === id || (own?.role === "svc" && k8sOf(e)?.role === "svc" && k8sOf(e)!.app === own.app);
    this.els = this.els.map((e) => (same(e) && e.customData?.k8s ? mutate(e, { customData: { ...e.customData, k8s: { ...(e.customData.k8s as object), ...patch } } }) : e));
    this.pushHistory(before);
    this.changed(true);
    this.applyK8s();
  }

  /** Let a K8s Service icon run pods of `app` (null: stop, and take its pods away). */
  managePods(id: string, app: string | null) {
    const el = this.get(id);
    if (!el) return;
    const was = k8sOf(el);
    let name = app === null ? undefined : appName(app);
    // Requests and background jobs never share pods: a worker gets a name of its own.
    const jobs = runsJobs(el);
    if (name && this.els.some((e) => !e.isDeleted && e.id !== id && k8sOf(e)?.role === "svc" && k8sOf(e)!.app === name && runsJobs(e) !== jobs)) name = appName(`${name.slice(0, 17)}-${jobs ? "worker" : "web"}`);
    if (was?.app === name) return;
    const before = this.els;
    const peer = this.els.find((e) => !e.isDeleted && e.id !== id && k8sOf(e)?.role === "svc" && k8sOf(e)!.app === name);
    const { k8s: _old, ...rest } = el.customData ?? {};
    const k8s = name && { role: "svc", app: name, replicas: (peer && k8sOf(peer)!.replicas) ?? was?.replicas ?? 2 };
    const others = this.els.some((e) => !e.isDeleted && e.id !== id && k8sOf(e)?.role === "svc" && k8sOf(e)!.app === was?.app);
    const orphan = (e: DrawElement) => !!was?.app && !others && k8sOf(e)?.role === "pod" && k8sOf(e)!.app === was.app;
    const groups = new Set(this.els.filter(orphan).flatMap((e) => e.groupIds.slice(-1)));
    this.els = this.els
      .filter((e) => !orphan(e) && !e.groupIds.some((g) => groups.has(g)))
      .map((e) => (e.id === id ? mutate(e, { customData: k8s ? { ...rest, k8s } : rest }) : e));
    this.pushHistory(before);
    this.changed(true);
    this.applyK8s();
  }

  /** Last Kubernetes controller verdict (null: no cluster in the drawing). */
  k8s: K8sStatus | null = null;

  /**
   * Run the Kubernetes controller once (pods follow nodes, Services keep
   * their replicas, the VIP follows the control plane). Its changes are part
   * of the drawing but not undo steps.
   */
  applyK8s(now = Date.now()): boolean {
    const r = reconcile(this.els, now, this.hooks.getStyle());
    this.k8s = r?.status ?? null;
    if (!r || (!r.put.length && !r.remove.size && !r.vips.length)) return false;
    if (Object.keys(r.files).length) this.files = { ...this.files, ...r.files };
    if (r.put.length || r.remove.size) {
      const put = new Map(r.put.map((e) => [e.id, e]));
      const kept = this.els.filter((e) => !r.remove.has(e.id)).map((e) => put.get(e.id) ?? e);
      const known = new Set(this.els.map((e) => e.id));
      this.els = [...kept, ...r.put.filter((e) => !known.has(e.id))];
      for (const id of r.remove) this.selected.delete(id);
    }
    for (const v of r.vips) {
      const t = this.get(v.target);
      if (t) this.bindEnd(v.arrow, "end", t.id, elementCenter(t));
    }
    this.changed(true);
    return true;
  }

  /** Recolour the selected isometric icons. */
  setIsoColor(color: string) {
    const sel = this.withDependents(this.selected);
    let touched = false;
    const next = this.els.map((e) => {
      if (!sel.has(e.id) || e.type !== "image") return e;
      const r = recolorIso(e, color);
      if (!r) return e;
      this.files[r.file.id] = r.file;
      touched = true;
      return mutate(e, { fileId: r.el.fileId, customData: r.el.customData });
    });
    if (!touched) return;
    const before = this.els;
    this.els = next;
    this.pushHistory(before);
    this.changed(true);
    // Pods take over the new colour of their Service.
    if (this.els.some((e) => sel.has(e.id) && k8sOf(e)?.role === "svc")) this.applyK8s();
  }

  clearCanvas() {
    if (!this.els.length) return;
    this.selected.clear();
    this.commit([]);
  }

  /** Escape: finish/cancel the current interaction, then deselect. */
  escape() {
    if (this.multi) return this.finishMulti();
    if (this.gesture) return this.cancelGesture();
    this.clearSelection();
  }
}

/** Fresh copies (new ids, seeds, group ids) with internal references remapped. */
export function cloneElements(src: readonly DrawElement[], dx: number, dy: number): { copies: DrawElement[]; idMap: Map<string, string> } {
  const idMap = new Map<string, string>();
  const groupMap = new Map<string, string>();
  for (const e of src) idMap.set(e.id, randomId());
  const gid = (g: string) => {
    if (!groupMap.has(g)) groupMap.set(g, randomId());
    return groupMap.get(g)!;
  };
  const copies = src.map((e) => {
    const c = {
      ...e,
      id: idMap.get(e.id)!,
      x: e.x + dx,
      y: e.y + dy,
      seed: randomInteger(),
      version: 1,
      versionNonce: randomInteger(),
      updated: Date.now(),
      groupIds: e.groupIds.map(gid),
      frameId: e.frameId && idMap.has(e.frameId) ? idMap.get(e.frameId)! : e.frameId,
      boundElements: e.boundElements?.filter((b) => idMap.has(b.id)).map((b) => ({ ...b, id: idMap.get(b.id)! })) ?? null,
    } as DrawElement;
    if (c.type === "text" && c.containerId) c.containerId = idMap.get(c.containerId) ?? null;
    if (isLinear(c)) {
      c.startBinding = c.startBinding && idMap.has(c.startBinding.elementId) ? { ...c.startBinding, elementId: idMap.get(c.startBinding.elementId)! } : null;
      c.endBinding = c.endBinding && idMap.has(c.endBinding.elementId) ? { ...c.endBinding, elementId: idMap.get(c.endBinding.elementId)! } : null;
    }
    return c;
  });
  return { copies, idMap };
}

// ---------------------------------------------------------------- flow styles

interface FlowDraw {
  style: FlowStyle;
  speed: number;
  t: number;
  color: string;
  bg: string;
  width: number;
  endGap: number;
}

/** Seconds between two marks of each style passing a point, at normal speed (see drawFlow). */
const FLOW_PERIOD: Record<FlowStyle, number> = { dots: 34 / 60, dash: 18 / 40, pulse: 170 / 110, comet: 150 / 90, chevron: 26 / 45 };
/** Speed nudged so a whole number of marks passes in `loop` seconds. */
function loopSpeed(style: FlowStyle, speed: number, loop: number) {
  if (!loop) return speed;
  const p = FLOW_PERIOD[style] ?? FLOW_PERIOD.dots;
  return (Math.max(1, Math.round((loop * speed) / p)) * p) / loop;
}

/** Animated marks along a screen-space polyline. */
function drawFlow(ctx: CanvasRenderingContext2D, pts: Point[], o: FlowDraw) {
  const seg: number[] = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    seg.push(d);
    total += d;
  }
  if (total < 12) return;
  const end = total - o.endGap;
  const sec = o.t / 1000;
  /** Point and direction at distance d. */
  const at = (d: number): [number, number, number] => {
    d = Math.max(0, Math.min(total, d));
    let i = 0,
      acc = 0;
    while (i < seg.length - 1 && acc + seg[i] < d) acc += seg[i++];
    const k = seg[i] ? (d - acc) / seg[i] : 0;
    const [ax, ay] = pts[i],
      [bx, by] = pts[i + 1];
    return [ax + (bx - ax) * k, ay + (by - ay) * k, Math.atan2(by - ay, bx - ax)];
  };
  const r = Math.max(3, Math.min(7, o.width * 1.6));
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  switch (o.style) {
    case "dash": {
      // Marching dashes: gaps in the canvas colour run along the line.
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = o.bg;
      ctx.lineWidth = o.width + 1.5;
      ctx.lineCap = "butt";
      ctx.setLineDash([7, 11]);
      ctx.lineDashOffset = -sec * 40 * o.speed;
      ctx.stroke();
      break;
    }
    case "pulse": {
      // Bright glowing segments.
      const SP = 170,
        LEN = 46;
      ctx.shadowColor = o.color;
      ctx.shadowBlur = 12;
      ctx.lineWidth = o.width + 2.5;
      for (let d = ((sec * 110 * o.speed) % SP) - LEN; d < end; d += SP) {
        const a = Math.max(0, d),
          b = Math.min(end, d + LEN);
        if (b <= a) continue;
        const g = ctx.createLinearGradient(...at(a).slice(0, 2) as [number, number], ...at(b).slice(0, 2) as [number, number]);
        const head = isDarkColor(o.bg) ? "#ffffff" : o.color;
        g.addColorStop(0, /^#[0-9a-f]{6}$/i.test(o.bg) ? o.bg + "00" : "rgba(0,0,0,0)");
        g.addColorStop(0.6, isDarkColor(o.bg) ? mix(o.color, "#ffffff", 0.4) : o.color);
        g.addColorStop(1, head);
        ctx.strokeStyle = g;
        ctx.beginPath();
        for (let s2 = a; s2 <= b; s2 += 4) {
          const [x, y] = at(s2);
          if (s2 === a) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        const [ex, ey] = at(b);
        ctx.lineTo(ex, ey);
        ctx.stroke();
      }
      break;
    }
    case "comet": {
      const SP = 150,
        TAIL = 12;
      ctx.fillStyle = o.color;
      for (let d = (sec * 90 * o.speed) % SP; d < end; d += SP) {
        for (let j = TAIL; j >= 0; j--) {
          const dd = d - j * 5;
          if (dd < 0) continue;
          const [x, y] = at(dd);
          const f = 1 - j / (TAIL + 1);
          ctx.save();
          ctx.globalAlpha = ctx.globalAlpha * f * f;
          if (j === 0) {
            ctx.shadowColor = o.color;
            ctx.shadowBlur = 10;
          }
          ctx.beginPath();
          ctx.arc(x, y, r * (0.35 + 0.65 * f) * 1.1, 0, Math.PI * 2);
          ctx.fill();
          if (j === 0) {
            // Bright core so the head reads on a line of the same colour.
            ctx.fillStyle = mix(o.color, "#ffffff", 0.6);
            ctx.beginPath();
            ctx.arc(x, y, r * 0.5, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }
      }
      break;
    }
    case "chevron": {
      const SP = 26,
        s = Math.max(4, Math.min(8, o.width * 2.4));
      ctx.strokeStyle = o.color;
      ctx.lineWidth = Math.max(1.5, o.width * 0.9);
      for (let d = (sec * 45 * o.speed) % SP + s; d < end; d += SP) {
        const [x, y, a] = at(d);
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(a);
        ctx.fillStyle = o.bg;
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.95, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(-s * 0.45, -s * 0.6);
        ctx.lineTo(s * 0.35, 0);
        ctx.lineTo(-s * 0.45, s * 0.6);
        ctx.stroke();
        ctx.restore();
      }
      break;
    }
    default: {
      ctx.fillStyle = o.color;
      for (let d = (sec * 60 * o.speed) % 34; d < end; d += 34) {
        const [x, y] = at(d);
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.restore();
}

