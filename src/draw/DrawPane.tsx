import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import "./draw.css";
import type { DrawingRec } from "../types";
import type { Arrowhead, ArrowType, DrawElement, FillStyle, ItemStyle, SceneDoc, StrokeStyle, TextElement, Tool } from "./types";
import { DrawEngine } from "./engine";
import { DEFAULT_STYLE, containerTextWidth, restoreDoc } from "./scene";
import { fontCss, loadFonts, PICKER_FONTS } from "./fonts";
import { isLinear } from "./geometry";
import { DIcon } from "./icons";
import { exportPng, exportSvgFile, isSceneFile, pickFile, prepareImage, readSceneFile, saveSceneFile, SCENE_ACCEPT, sceneSize } from "./io";
import { readFileAsText } from "./util";
import { DRAW_NOTICES, MIT_TEXT } from "./notices";
import { copyToClipboard, readClipboard, readClipboardImage } from "../clipboard";
import { getSettings, subscribeSettings } from "../settings";
import { complete } from "../ai/termAi";
import { ATTACH_ACCEPT, attachmentPayload, MAX_ATTACHMENTS, toAttachment, type AiAttachment } from "./aiAttach";
import { AI_SYSTEM, describeSelection, graphToElements, parseGraph , AI_LAYOUTS, layoutDirective, type AiLayoutChoice } from "./ai";
import { ISO_GROUPS, ISO_KINDS, isoFile, isoMatches, isoOf, type IsoKind } from "./iso";
import { TEMPLATES, templateMatches, templateThumb } from "./templates";
import { appName, isVip, isWorker, k8sOf, rolloutLeft, runsJobs } from "./k8s";
import { ContextMenu, type CtxItem } from "./ContextMenu";
import { FilmPanel } from "./FilmPanel";
import { SimDock } from "./WalkPanel";
import { StepsBar, focusSets } from "./StepsPanel";
import { FLOW_STYLES, fxOf, isDarkColor, THEMES, type FlowSpeed, type FlowStyle, type Fx, type Pattern, type Theme } from "./themes";
import { backends, CAN_STANDBY, CAPACITY, calledByOthers, defaultCap, restoreSim, SIZES, FLAKY, HAS_LINE, HAS_MEMORY, MEM_EACH, roleOf, SHARE, simCfgOf, SIM_ROLES, TIMED, type DbRole, type SimNodeCfg, type SimRole } from "./sim";

interface Props {
  drawing: DrawingRec;
  /** Persist the scene; resolves to the stored `updated_at`. */
  onSave: (scene: SceneDoc) => Promise<number | undefined>;
}

const elsNowK8s = (els: readonly DrawElement[] | undefined) => els?.some((e) => !e.isDeleted && (k8sOf(e) || isVip(e)));
/** Does the drawing have anything of Kubernetes in it? */
const k8sDrawn = (els: readonly DrawElement[] | undefined) =>
  els?.some((e) => !e.isDeleted && (k8sOf(e) || isWorker(e) || ["svc", "ingress", "pod", "k8s", "k8snode"].includes(isoOf(e)?.kind ?? "")));

const TOOLS: { tool: Tool; icon: string; label: string; key: string; num?: string }[] = [
  { tool: "hand", icon: "hand", label: "Hand (pan)", key: "h" },
  { tool: "selection", icon: "selection", label: "Selection", key: "v", num: "1" },
  { tool: "rectangle", icon: "rectangle", label: "Rectangle", key: "r", num: "2" },
  { tool: "diamond", icon: "diamond", label: "Diamond", key: "d", num: "3" },
  { tool: "ellipse", icon: "ellipse", label: "Ellipse", key: "o", num: "4" },
  { tool: "database", icon: "database", label: "Database", key: "b" },
  { tool: "arrow", icon: "arrow", label: "Arrow", key: "a", num: "5" },
  { tool: "line", icon: "line", label: "Line", key: "l", num: "6" },
  { tool: "freedraw", icon: "freedraw", label: "Draw", key: "p", num: "7" },
  { tool: "text", icon: "text", label: "Text", key: "t", num: "8" },
  { tool: "image", icon: "image", label: "Insert image", key: "", num: "9" },
  { tool: "eraser", icon: "eraser", label: "Eraser", key: "e", num: "0" },
  { tool: "frame", icon: "frame", label: "Frame", key: "f" },
  { tool: "laser", icon: "laser", label: "Laser pointer", key: "k" },
];

const MAC = /Mac/.test(navigator.platform);

const ISO_COLORS = ["#3ec7a9", "#4c6ef5", "#6c8cff", "#f6c343", "#f0604d", "#f783ac", "#9775fa", "#ff922b", "#adb5bd"];

const STROKES = ["#1e1e1e", "#e03131", "#2f9e44", "#1971c2", "#f08c00"];
const FILLS = ["transparent", "#ffc9c9", "#b2f2bb", "#a5d8ff", "#ffec99"];
const BACKGROUNDS = ["#ffffff", "#f8f9fa", "#f5faff", "#fffce8", "#fdf8f6", "#1e1e2e", "#0f0d1f", "#0b3a6e"];
const PATTERNS: [Pattern, string][] = [
  ["none", "None"],
  ["dots", "Dots"],
  ["lines", "Grid"],
  ["iso", "Iso"],
];
const FONT_SIZES = [
  { v: 16, l: "S" },
  { v: 20, l: "M" },
  { v: 28, l: "L" },
  { v: 36, l: "XL" },
];
const HEADS: { v: Arrowhead | null; l: string }[] = [
  { v: null, l: "None" },
  { v: "arrow", l: "Arrow" },
  { v: "triangle", l: "Triangle" },
  { v: "triangle_outline", l: "Triangle ○" },
  { v: "bar", l: "Bar" },
  { v: "dot", l: "Dot" },
  { v: "circle_outline", l: "Circle ○" },
  { v: "diamond", l: "Diamond" },
];

const viewKey = (id: string) => `balaudeck.draw.view.${id}`;
const DARK_KEY = "balaudeck.draw.dark";
const PANEL_KEY = "balaudeck.draw.panel";
const BIG_SCENE = 5 * 1024 * 1024;

function styleFromDoc(doc: SceneDoc): ItemStyle {
  const a = doc.appState;
  return {
    strokeColor: a.currentItemStrokeColor ?? DEFAULT_STYLE.strokeColor,
    backgroundColor: a.currentItemBackgroundColor ?? DEFAULT_STYLE.backgroundColor,
    fillStyle: a.currentItemFillStyle ?? DEFAULT_STYLE.fillStyle,
    strokeWidth: a.currentItemStrokeWidth ?? DEFAULT_STYLE.strokeWidth,
    strokeStyle: a.currentItemStrokeStyle ?? DEFAULT_STYLE.strokeStyle,
    roughness: a.currentItemRoughness ?? DEFAULT_STYLE.roughness,
    opacity: a.currentItemOpacity ?? DEFAULT_STYLE.opacity,
    fontFamily: a.currentItemFontFamily ?? DEFAULT_STYLE.fontFamily,
    fontSize: a.currentItemFontSize ?? DEFAULT_STYLE.fontSize,
    textAlign: a.currentItemTextAlign ?? DEFAULT_STYLE.textAlign,
    startArrowhead: a.currentItemStartArrowhead !== undefined ? a.currentItemStartArrowhead : DEFAULT_STYLE.startArrowhead,
    endArrowhead: a.currentItemEndArrowhead !== undefined ? a.currentItemEndArrowhead : DEFAULT_STYLE.endArrowhead,
    roundness: a.currentItemRoundness ?? DEFAULT_STYLE.roundness,
    arrowType: a.currentItemArrowType ?? DEFAULT_STYLE.arrowType,
  };
}

export default function DrawPane({ drawing, onSave }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const staticRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const flowRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<DrawEngine | null>(null);
  const initialDoc = useMemo(() => restoreDoc(drawing.scene ?? {}), []); // eslint-disable-line react-hooks/exhaustive-deps

  const [tool, setToolState] = useState<Tool>("selection");
  const toolRef = useRef<Tool>("selection");
  const [locked, setLocked] = useState(false);
  const lockedRef = useRef(false);
  const [style, setStyleState] = useState<ItemStyle>(() => styleFromDoc(initialDoc));
  const styleRef = useRef(style);
  const [, setTick] = useState(0);
  const rerender = useCallback(() => setTick((t) => t + 1), []);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [cursor, setCursor] = useState("");
  const [menu, setMenu] = useState(false);
  /** Right-click menu: where it opens in the pane, and the point of the drawing under it. */
  const [ctx, setCtx] = useState<{ x: number; y: number; at: [number, number] } | null>(null);
  /** Where a paste or an icon chosen from that menu goes. */
  const dropAt = useRef<[number, number] | null>(null);
  const [zen, setZen] = useState(false);
  const [viewMode, setViewMode] = useState(false);
  const [dark, setDark] = useState<boolean>(() => {
    const v = localStorage.getItem(DARK_KEY);
    return v ? v === "1" : document.documentElement.dataset.theme === "dark";
  });
  const toggleDark = useCallback(() => {
    setDark((d) => {
      localStorage.setItem(DARK_KEY, d ? "0" : "1");
      return !d;
    });
  }, []);
  const [isoOpen, setIsoOpen] = useState(false);
  const [isoQuery, setIsoQuery] = useState("");
  const [isoTab, setIsoTab] = useState<"icons" | "templates">("icons");
  useEffect(() => {
    if (!isoOpen) setIsoQuery("");
  }, [isoOpen]);
  const [themeOpen, setThemeOpen] = useState(false);
  const [filmOpen, setFilmOpen] = useState(false);
  const [simMode, setSimMode] = useState<"requests" | "steps">("requests");
  const [simOpen, setSimOpen] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(() => !!initialDoc.balaudeck?.steps?.length);
  const [stepIdx, setStepIdx] = useState<number | null>(null);
  const activateStep = useCallback((i: number | null) => {
    const eng = engineRef.current;
    if (!eng) return;
    setStepIdx(i);
    const st = i === null ? null : eng.extra.steps?.[i];
    if (!st) {
      eng.setFocus(null);
      return;
    }
    if (st.view) eng.setViewport(st.view);
    setSimOpen(!!st.sim);
  }, []);
  const isoThumbs = useMemo(() => (isoOpen ? ISO_KINDS.map((k) => ({ ...k, src: isoFile(k.kind, k.color).dataURL })) : []), [isoOpen]);
  const isoFound = ISO_GROUPS.map((g) => ({
    label: g.label,
    items: g.kinds.flatMap((k) => isoThumbs.filter((t) => t.kind === k && isoMatches(k, isoQuery.trim()))),
  })).filter((g) => g.items.length);
  const tplFound = isoOpen ? TEMPLATES.filter((t) => templateMatches(t, isoQuery)) : [];
  const k8sFound = "kubernetes cluster k8s template pods nodes control plane".includes(isoQuery.trim().toLowerCase());
  const insertIso = useCallback((kind: IsoKind) => {
    engineRef.current?.insertIso(kind, undefined, dropAt.current ?? undefined);
    setIsoOpen(false);
    setTool("selection");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!isoOpen) dropAt.current = null;
  }, [isoOpen]);
  // A dark canvas colour is shown as is: the dark-mode invert would make it light.
  const bgDark = isDarkColor(engineRef.current?.app.viewBackgroundColor);
  const darkFx = dark && !bgDark;
  useEffect(() => {
    engineRef.current?.setDark(darkFx);
  }, [darkFx]);
  const [notice, setNotice] = useState<string | null>(null);
  const [licenses, setLicenses] = useState(false);
  // Style panel size (user-resizable, remembered across drawings).
  const [panelSize, setPanelSize] = useState<{ w?: number; h?: number }>(() => {
    try {
      return JSON.parse(localStorage.getItem(PANEL_KEY) || "{}");
    } catch {
      return {};
    }
  });
  const panelRef = useRef<HTMLDivElement>(null);
  const startPanelResize = (e: React.PointerEvent, dir: "x" | "y" | "xy") => {
    const el = panelRef.current;
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    const grip = e.currentTarget as HTMLElement;
    grip.setPointerCapture(e.pointerId);
    const r = el.getBoundingClientRect();
    const host = el.parentElement!.getBoundingClientRect();
    const x0 = e.clientX,
      y0 = e.clientY;
    let next = { ...panelSize };
    const move = (ev: PointerEvent) => {
      next = { ...next };
      if (dir !== "y") next.w = Math.round(Math.min(Math.max(170, r.width + ev.clientX - x0), Math.min(460, host.width - 40)));
      if (dir !== "x") next.h = Math.round(Math.min(Math.max(120, r.height + ev.clientY - y0), host.height - 124));
      setPanelSize(next);
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      localStorage.setItem(PANEL_KEY, JSON.stringify(next));
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  };
  const resetPanelSize = () => {
    setPanelSize({});
    localStorage.removeItem(PANEL_KEY);
  };
  // AI: text → diagram.
  const [aiOn, setAiOn] = useState(() => getSettings().ai.enabled);
  useEffect(() => subscribeSettings(() => setAiOn(getSettings().ai.enabled)), []);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiErr, setAiErr] = useState<string | null>(null);
  const [aiAtts, setAiAtts] = useState<AiAttachment[]>([]);
  const [aiLayout, setAiLayout] = useState<AiLayoutChoice>("auto");
  /** Theme for AI diagrams: "auto" = only if the request asks for one. */
  const [aiTheme, setAiTheme] = useState<string>("auto");
  const [aiDrag, setAiDrag] = useState(false);
  const aiRun = useRef(0);
  const [saveState, setSaveState] = useState<"saved" | "dirty" | "saving" | "error">("saved");

  const dirtyRef = useRef(false);
  const saveTimer = useRef<number | undefined>(undefined);
  const lastSavedAt = useRef<number | undefined>(drawing.updated_at);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  const setTool = useCallback((t: Tool) => {
    toolRef.current = t;
    setToolState(t);
    const eng = engineRef.current;
    if (eng && t !== "selection") eng.clearSelection();
    setCursor(t === "hand" ? "grab" : t === "selection" ? "" : t === "text" ? "text" : "crosshair");
  }, []);

  const flush = useCallback(async () => {
    window.clearTimeout(saveTimer.current);
    const eng = engineRef.current;
    if (!eng || !dirtyRef.current) return;
    dirtyRef.current = false;
    setSaveState("saving");
    const doc = eng.toDoc(styleRef.current);
    try {
      const at = await onSaveRef.current(doc);
      if (at) lastSavedAt.current = at;
      setSaveState(dirtyRef.current ? "dirty" : "saved");
      if (sceneSize(doc) > BIG_SCENE) setNotice("This drawing is over 5 MB (mostly images). Large drawings slow down sync.");
    } catch (e) {
      dirtyRef.current = true;
      setSaveState("error");
      setNotice(`Couldn't save: ${e}`);
    }
  }, []);

  const scheduleSave = useCallback(() => {
    dirtyRef.current = true;
    setSaveState("dirty");
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void flush(), 1500);
  }, [flush]);

  // ---------------------------------------------------------------- engine

  useLayoutEffect(() => {
    const eng = new DrawEngine(staticRef.current!, overlayRef.current!, {
      getTool: () => toolRef.current,
      getStyle: () => styleRef.current,
      isToolLocked: () => lockedRef.current,
      onToolDone: () => {
        if (!lockedRef.current && toolRef.current !== "freedraw" && toolRef.current !== "eraser" && toolRef.current !== "laser") setTool("selection");
      },
      onChange: (content) => {
        if (content) scheduleSave();
        rerender();
      },
      onViewChange: () => {
        rerender();
        window.clearTimeout(viewTimer.current);
        viewTimer.current = window.setTimeout(() => {
          try {
            localStorage.setItem(viewKey(drawing.id), JSON.stringify(eng.vp));
          } catch {
            /* ignore */
          }
        }, 400);
      },
      onEditText: (id) => setEditingId(id),
      onCursor: (c) => setCursor(c),
      onRenderError: (msg) => {
        console.error("draw render:", msg);
        if (!renderErrShown.current) {
          renderErrShown.current = true;
          setNotice(`Drawing render error: ${msg.slice(0, 300)}`);
        }
      },
    });
    engineRef.current = eng;
    eng.setDark(dark && !isDarkColor(initialDoc.appState.viewBackgroundColor));
    eng.attachFlow(flowRef.current!);
    if (import.meta.env.DEV) (window as unknown as { __drawEngine?: DrawEngine }).__drawEngine = eng;
    eng.load(initialDoc);
    const wrap = wrapRef.current!;
    const ro = new ResizeObserver(() => {
      const r = wrap.getBoundingClientRect();
      eng.setSize(r.width, r.height, window.devicePixelRatio || 1);
    });
    ro.observe(wrap);
    const r = wrap.getBoundingClientRect();
    eng.setSize(r.width, r.height, window.devicePixelRatio || 1);
    let saved: unknown = null;
    try {
      saved = JSON.parse(localStorage.getItem(viewKey(drawing.id)) ?? "null");
    } catch {
      /* ignore */
    }
    if (saved && typeof saved === "object" && "zoom" in (saved as object)) eng.setViewport(saved as DrawEngine["vp"]);
    else eng.zoomToFit();
    void loadFonts().then(() => eng.invalidate());
    // Shortcuts work straight away in a freshly opened drawing. The pane mounts
    // inside a detached portal node first, so focus once it's in the document.
    const focusTimer = window.setTimeout(() => {
      if (wrap.isConnected && !document.activeElement?.closest("input, textarea, select, [contenteditable]"))
        wrap.focus({ preventScroll: true });
    }, 120);
    // Wheel must be non-passive to stop the page from scrolling/zooming.
    const onWheel = (e: WheelEvent) => {
      // Let the style panel, menu and dialogs scroll natively.
      if ((e.target as HTMLElement).closest(".draw-ui, .draw-dialog")) return;
      eng.wheel(e);
    };
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.clearTimeout(focusTimer);
      ro.disconnect();
      wrap.removeEventListener("wheel", onWheel);
      eng.dispose();
      void flush();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const viewTimer = useRef<number | undefined>(undefined);
  const renderErrShown = useRef(false);

  // Save before the app is backgrounded / the window loses focus.
  useEffect(() => {
    const now = () => {
      engineRef.current?.resetPointers();
      void flush();
    };
    const vis = () => document.visibilityState === "hidden" && now();
    window.addEventListener("blur", now);
    window.addEventListener("pagehide", now);
    document.addEventListener("visibilitychange", vis);
    return () => {
      window.removeEventListener("blur", now);
      window.removeEventListener("pagehide", now);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [flush]);

  // A newer copy arrived (sync pull, another pane): take it unless we have unsaved edits.
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng || drawing.updated_at === undefined || drawing.updated_at === lastSavedAt.current) return;
    if (dirtyRef.current || eng.editingId) return;
    if ((lastSavedAt.current ?? 0) > drawing.updated_at) return;
    lastSavedAt.current = drawing.updated_at;
    const doc = restoreDoc(drawing.scene ?? {});
    const vp = eng.vp;
    eng.load(doc);
    eng.setViewport(vp);
    rerender();
  }, [drawing.updated_at, drawing.scene, rerender]);

  useEffect(() => {
    if (engineRef.current) {
      engineRef.current.viewMode = viewMode;
      engineRef.current.invalidate();
    }
  }, [viewMode]);

  // ---------------------------------------------------------------- style

  const eng = engineRef.current;
  const selected = eng?.selectedElements() ?? [];
  const selMain = selected.filter((e) => !(e.type === "text" && e.containerId));
  /** Style shown in the panel: the selection's (first element) or the current item style. */
  const shown = useMemo(() => {
    if (!selMain.length) return style;
    const e = selMain[0];
    const label = eng?.els.find((t) => t.type === "text" && t.containerId === e.id) as TextElement | undefined;
    const t = (e.type === "text" ? e : label) as TextElement | undefined;
    return {
      ...style,
      strokeColor: e.strokeColor,
      backgroundColor: e.backgroundColor,
      fillStyle: e.fillStyle,
      strokeWidth: e.strokeWidth,
      strokeStyle: e.strokeStyle,
      roughness: e.roughness,
      opacity: e.opacity,
      roundness: e.roundness ? "round" : "sharp",
      arrowType: isLinear(e) ? (e.elbowed ? "elbow" : e.roundness ? "round" : "sharp") : style.arrowType,
      fontFamily: t?.fontFamily ?? style.fontFamily,
      fontSize: t?.fontSize ?? style.fontSize,
      textAlign: t?.textAlign ?? style.textAlign,
      startArrowhead: e.type === "arrow" ? e.startArrowhead : style.startArrowhead,
      endArrowhead: e.type === "arrow" ? e.endArrowhead : style.endArrowhead,
    } as ItemStyle;
  }, [selMain, style, eng]); // eslint-disable-line react-hooks/exhaustive-deps

  const setStyle = (patch: Partial<ItemStyle>) => {
    const next = { ...styleRef.current, ...patch };
    styleRef.current = next;
    setStyleState(next);
    if (engineRef.current?.selected.size) engineRef.current.applyStyle(patch);
    else scheduleSave();
  };

  // ---------------------------------------------------------------- input

  const focus = () => wrapRef.current?.focus({ preventScroll: true });

  const textRef = useRef<HTMLTextAreaElement>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  /** The last press came from a mouse (a long press on a touch screen also sends a contextmenu event). */
  const mouseDown = useRef(false);
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const eng = engineRef.current;
    if (!eng || !mouseDown.current) return;
    if (eng.isDrawingMulti()) return eng.finishMulti();
    if (editingId) eng.finishEditing();
    const at = eng.pickAt(e.clientX, e.clientY);
    const r = wrapRef.current!.getBoundingClientRect();
    setCtx({ x: e.clientX - r.left, y: e.clientY - r.top, at });
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.target !== overlayRef.current) return;
    setMenu(false);
    focus();
    mouseDown.current = e.pointerType === "mouse";
    // Right click, and Ctrl+click on a Mac, open the menu (onContextMenu).
    if (mouseDown.current && (e.button === 2 || (e.button === 0 && e.ctrlKey && MAC))) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    if (editingId) {
      engineRef.current?.finishEditing();
      return;
    }
    if (toolRef.current === "image") {
      void insertImageFromPicker();
      return;
    }
    // Touch / Pencil: the canvas is touch-action:none, so the browser never
    // synthesizes dblclick. Detect a double tap here instead (edit a label,
    // add text on empty canvas, finish a polyline).
    if (e.pointerType !== "mouse" && e.isPrimary) {
      const prev = lastTap.current;
      if (prev && e.timeStamp - prev.t < 400 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 24) {
        lastTap.current = null;
        engineRef.current?.doubleClick(new MouseEvent("dblclick", { clientX: e.clientX, clientY: e.clientY }));
        return;
      }
      lastTap.current = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    }
    engineRef.current?.pointerDown(e.nativeEvent);
  };

  /** Focus the text editor inside the tap itself: iOS only raises the keyboard
   *  for a focus() that happens during a user gesture, not in an effect. */
  const focusEditorNow = () => {
    const ta = textRef.current;
    if (!ta || document.activeElement === ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  };

  const insertImageFromPicker = async () => {
    const f = await pickFile("image/*");
    setTool("selection");
    if (!f) return;
    await insertImageFile(f);
  };

  const insertImageFile = async (f: Blob, at?: [number, number]) => {
    try {
      const img = await prepareImage(f);
      engineRef.current?.insertImage(img.id, img.dataURL, img.mimeType, img.width, img.height, at);
    } catch (e) {
      setNotice(`Couldn't insert image: ${e}`);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const eng = engineRef.current;
    if (!eng || editingId) return;
    if ((e.target as HTMLElement).closest("input, textarea, select")) return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (ctx) {
      setCtx(null);
      if (k === "escape") return stop();
    }
    if (k === " ") {
      eng.spaceDown = true;
      setCursor("grab");
      return stop();
    }
    if (mod && k === "z") return stop(), e.shiftKey ? eng.redo() : eng.undo();
    if (mod && k === "y") return stop(), eng.redo();
    if (mod && k === "a") return stop(), eng.selectAll();
    if (mod && k === "d") return stop(), eng.duplicateSelected();
    if (mod && k === "g") return stop(), e.shiftKey ? eng.ungroup() : eng.group();
    if (mod && k === "s") return stop(), void flush();
    if (mod && (k === "=" || k === "+")) return stop(), eng.zoomAt(eng.vp.zoom * 1.2);
    if (mod && k === "-") return stop(), eng.zoomAt(eng.vp.zoom / 1.2);
    if (mod && k === "0") return stop(), eng.zoomAt(1);
    if (mod && k === "'") return stop(), eng.setGrid(!eng.app.gridModeEnabled);
    if (mod && e.shiftKey && k === "l") return stop(), eng.toggleLock();
    if (mod && e.key === "]") return stop(), eng.layer(e.altKey ? "front" : "forward");
    if (mod && e.key === "[") return stop(), eng.layer(e.altKey ? "back" : "backward");
    if (e.shiftKey && e.key === "!") return stop(), eng.zoomToFit(4);
    if (e.altKey && k === "z") return stop(), setZen((z) => !z);
    if (e.altKey && e.shiftKey && e.code === "KeyD") return stop(), toggleDark();
    if (e.altKey && k === "r") return stop(), setViewMode((v) => !v);
    if (e.shiftKey && k === "h" && !mod) return stop(), eng.flip("h");
    if (e.shiftKey && k === "v" && !mod) return stop(), eng.flip("v");
    if (mod && (k === "c" || k === "x" || k === "v")) {
      // Let the browser's clipboard event run; if the webview doesn't send one
      // (WKWebView: nothing editable has focus), use the system clipboard.
      const kind = k === "v" ? "paste" : k === "x" ? "cut" : "copy";
      clipEvent.current = null;
      window.setTimeout(() => {
        if (clipEvent.current === kind) return;
        if (kind === "paste") void pasteFromSystem();
        else void copyToSystem(kind === "cut");
      }, 60);
      return;
    }
    if (mod) return;
    if (k === "escape") {
      stop();
      if (eng.isDrawingMulti()) return eng.finishMulti();
      eng.escape();
      if (toolRef.current !== "selection" && !lockedRef.current) setTool("selection");
      return;
    }
    if (k === "enter") {
      if (eng.isDrawingMulti()) return stop(), eng.finishMulti();
      const one = eng.selectedElements().filter((x) => !(x.type === "text" && x.containerId));
      if (one.length === 1 && (one[0].type === "text" || one[0].type === "rectangle" || one[0].type === "diamond" || one[0].type === "ellipse" || isLinear(one[0]))) {
        stop();
        const r = staticRef.current!.getBoundingClientRect();
        const [sx, sy] = eng.toScreen(one[0].x + one[0].width / 2, one[0].y + one[0].height / 2);
        eng.doubleClick(new MouseEvent("dblclick", { clientX: r.left + sx, clientY: r.top + sy }));
      }
      return;
    }
    if (k === "delete" || k === "backspace") return stop(), eng.deleteSelected();
    if (k.startsWith("arrow")) {
      const d = e.shiftKey ? 5 : 1;
      stop();
      return eng.nudge(k === "arrowleft" ? -d : k === "arrowright" ? d : 0, k === "arrowup" ? -d : k === "arrowdown" ? d : 0);
    }
    if (k === "q") return stop(), toggleLock();
    if (viewMode) return;
    if (k === "i" && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey) return stop(), setIsoOpen((o) => !o);
    const t = TOOLS.find((x) => (x.key && x.key === k) || (x.num && x.num === e.key));
    if (t && !e.altKey && !e.shiftKey) {
      stop();
      if (t.tool === "image") return void insertImageFromPicker();
      setTool(t.tool);
    }
  };

  const onKeyUp = (e: React.KeyboardEvent) => {
    if (e.key === " " && engineRef.current) {
      engineRef.current.spaceDown = false;
      setCursor(toolRef.current === "hand" ? "grab" : "");
    }
  };

  const toggleLock = () => {
    lockedRef.current = !lockedRef.current;
    setLocked(lockedRef.current);
  };

  /** Which clipboard event the webview actually delivered for the last shortcut. */
  const clipEvent = useRef<"copy" | "cut" | "paste" | null>(null);

  const copyToSystem = async (cut: boolean) => {
    const eng = engineRef.current;
    if (!eng || editingId) return;
    const payload = eng.copyPayload();
    if (!payload) return;
    try {
      await copyToClipboard(payload);
      if (cut) eng.deleteSelected();
    } catch (e) {
      setNotice(`Couldn't copy: ${e}`);
    }
  };

  /** Paste from the system clipboard: an image first, else text / Excalidraw JSON. */
  const pasteFromSystem = async () => {
    const eng = engineRef.current;
    if (!eng || editingId || viewMode) return;
    const img = await readClipboardImage();
    if (img) return void insertImageFile(img, pastePoint());
    let text = "";
    try {
      text = await readClipboard();
    } catch (e) {
      return setNotice(`Couldn't read the clipboard: ${e}`);
    }
    if (!text.trim()) return setNotice("The clipboard is empty (or holds something that can't be pasted here).");
    pasteText(text);
  };

  const pasteText = (text: string) => {
    const eng = engineRef.current!;
    eng.lastScene = pastePoint();
    try {
      if (eng.pasteElements(JSON.parse(text))) return;
    } catch {
      /* not JSON: paste as text */
    }
    eng.insertText(text);
  };

  /** Where pasted content lands: the pointer if it's over the canvas, else the view centre. */
  const pointerInside = useRef(false);
  const pastePoint = (): [number, number] => {
    const eng = engineRef.current!;
    if (dropAt.current) return dropAt.current;
    if (pointerInside.current) return eng.lastScene;
    const r = staticRef.current!.getBoundingClientRect();
    return eng.toScene(r.left + r.width / 2, r.top + r.height / 2);
  };

  const onCopy = (e: React.ClipboardEvent, cut = false) => {
    clipEvent.current = cut ? "cut" : "copy";
    const eng = engineRef.current;
    if (!eng || editingId || (e.target as HTMLElement).closest("input, textarea")) return;
    const payload = eng.copyPayload();
    if (!payload) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", payload);
    if (cut) eng.deleteSelected();
  };

  const onPaste = async (e: React.ClipboardEvent) => {
    clipEvent.current = "paste";
    const eng = engineRef.current;
    if (!eng || editingId || viewMode || (e.target as HTMLElement).closest("input, textarea")) return;
    e.preventDefault();
    const file =
      [...e.clipboardData.files].find((f) => f.type.startsWith("image/")) ??
      [...e.clipboardData.items].find((it) => it.kind === "file" && it.type.startsWith("image/"))?.getAsFile();
    if (file) return void insertImageFile(file, pastePoint());
    const text = e.clipboardData.getData("text/plain");
    // Nothing usable in the event (e.g. an image the webview didn't expose): ask the system.
    if (!text) return void pasteFromSystem();
    pasteText(text);
  };

  const onDrop = async (e: React.DragEvent) => {
    const eng = engineRef.current;
    if (!eng || viewMode) return;
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    const at = eng.toScene(e.clientX, e.clientY);
    eng.lastScene = at;
    for (const f of files) {
      if (f.type.startsWith("image/")) await insertImageFile(f, at);
      else if (isSceneFile(f) || f.name.endsWith(".excalidrawlib")) {
        try {
          const raw = JSON.parse(await readFileAsText(f));
          if (raw?.type === "excalidrawlib") {
            const items = (raw.libraryItems ?? raw.library ?? []) as unknown[];
            const elements = items.flatMap((it) => (Array.isArray(it) ? it : ((it as { elements?: unknown[] }).elements ?? [])));
            eng.pasteElements({ type: "excalidraw/clipboard", elements });
          } else eng.pasteElements(raw);
        } catch (err) {
          setNotice(`Couldn't read ${f.name}: ${err}`);
        }
      }
    }
  };

  // ---------------------------------------------------------------- menu actions

  const docNow = () => engineRef.current!.toDoc(styleRef.current);
  const exportTarget = () => {
    const eng = engineRef.current!;
    const sel = eng.selectedElements();
    if (!sel.length) return eng.els;
    const ids = new Set(sel.map((s) => s.id));
    return eng.els.filter((e) => ids.has(e.id) || (e.type === "text" && e.containerId && ids.has(e.containerId)));
  };

  const generateAi = async () => {
    const eng = engineRef.current;
    const prompt = aiPrompt.trim();
    if (!eng || (!prompt && !aiAtts.length) || aiBusy) return;
    const sel = eng.selectedElements();
    const context = describeSelection(sel);
    const { blocks, text: ask } = attachmentPayload(prompt, aiAtts);
    const user = (context ? `Existing diagram (selected on the whiteboard):\n${context}\n\nRequest: ${ask}` : ask) + layoutDirective(aiLayout);
    const id = ++aiRun.current;
    setAiBusy(true);
    setAiErr(null);
    try {
      const reply = await complete(AI_SYSTEM, user, 8000, blocks);
      if (id !== aiRun.current) return; // cancelled
      const graph = parseGraph(reply);
      const { elements, files, steps: newSteps } = graphToElements(graph, styleRef.current);
      eng.insertElements(elements, sel.length ? sel : undefined, files);
      const theme = THEMES.find((t) => t.id === (aiTheme === "auto" ? graph.theme : aiTheme));
      if (theme) eng.applyTheme(theme);
      if (newSteps?.length) {
        eng.setExtra({ steps: [...(eng.extra.steps ?? []), ...newSteps] });
        setStepsOpen(true);
      }
      setAiOpen(false);
      setAiPrompt("");
      setAiAtts([]);
      focus();
    } catch (e) {
      if (id === aiRun.current) setAiErr(String(e instanceof Error ? e.message : e));
    } finally {
      if (id === aiRun.current) setAiBusy(false);
    }
  };
  const addAiFiles = async (files: Iterable<File>) => {
    for (const f of files) {
      try {
        const a = await toAttachment(f);
        let full = false;
        setAiAtts((cur) => {
          if (cur.length >= MAX_ATTACHMENTS) {
            full = true;
            return cur;
          }
          return [...cur, a];
        });
        if (full) {
          setAiErr(`Up to ${MAX_ATTACHMENTS} attachments`);
          break;
        }
        setAiErr(null);
      } catch (e) {
        setAiErr(String(e instanceof Error ? e.message : e));
      }
    }
  };
  const pickAiFiles = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ATTACH_ACCEPT;
    input.style.display = "none";
    input.onchange = () => {
      void addAiFiles(Array.from(input.files ?? []));
      input.remove();
    };
    document.body.appendChild(input);
    input.click();
  };
  const closeAi = () => {
    aiRun.current++;
    setAiBusy(false);
    setAiOpen(false);
    setAiErr(null);
    focus();
  };

  const run = (fn: () => Promise<unknown> | void) => {
    setMenu(false);
    Promise.resolve(fn()).catch((e) => setNotice(String(e)));
  };

  const savePng = () => exportPng(docNow(), drawing.name, { background: true, dark: darkFx, scale: 2, elements: exportTarget() });
  const saveSvg = () => exportSvgFile(docNow(), drawing.name, { background: true, dark: darkFx, scale: 1, elements: exportTarget() });

  const ctxItems = (at: [number, number]): CtxItem[] => {
    const eng = engineRef.current!;
    const units = eng.units();
    const paste: CtxItem = {
      label: "Paste",
      kbd: "⌘V",
      run: () => {
        dropAt.current = at;
        run(() => pasteFromSystem().finally(() => (dropAt.current = null)));
      },
    };
    const exports: CtxItem[] = [
      { label: `Export PNG${units.length ? " (selection)" : ""}…`, run: () => run(savePng) },
      { label: `Export SVG${units.length ? " (selection)" : ""}…`, run: () => run(saveSvg) },
    ];
    const copy: CtxItem = { label: "Copy", kbd: "⌘C", run: () => void copyToSystem(false) };
    if (units.length) {
      if (viewMode) return [copy, "sep", ...exports];
      const els = units.flat();
      if (els.every((e) => e.locked)) return [copy, "sep", { label: "Unlock", kbd: "⇧⌘L", run: () => eng.toggleLock() }];
      const icon = els.some((e) => isoOf(e));
      return [
        ...(eng.canEditText() ? [{ label: icon ? "Edit label" : "Edit text", kbd: icon ? undefined : "↵", run: () => eng.editText() }, "sep" as const] : []),
        { label: "Cut", kbd: "⌘X", run: () => void copyToSystem(true) },
        copy,
        paste,
        { label: "Duplicate", kbd: "⌘D", run: () => eng.duplicateSelected() },
        "sep",
        { label: "Bring to front", kbd: "⌥⌘]", run: () => eng.layer("front") },
        { label: "Bring forward", kbd: "⌘]", run: () => eng.layer("forward") },
        { label: "Send backward", kbd: "⌘[", run: () => eng.layer("backward") },
        { label: "Send to back", kbd: "⌥⌘[", run: () => eng.layer("back") },
        "sep",
        ...(units.length > 1
          ? [
              {
                row: "Align",
                chips: [
                  { label: "⇤", title: "Align left", run: () => eng.align("left") },
                  { label: "↔", title: "Centre horizontally", run: () => eng.align("hcenter") },
                  { label: "⇥", title: "Align right", run: () => eng.align("right") },
                ],
              },
              {
                row: "",
                chips: [
                  { label: "⤒", title: "Align top", run: () => eng.align("top") },
                  { label: "↕", title: "Centre vertically", run: () => eng.align("vcenter") },
                  { label: "⤓", title: "Align bottom", run: () => eng.align("bottom") },
                ],
              },
            ]
          : []),
        ...(units.length > 2
          ? [
              { label: "Space evenly across", run: () => eng.distribute("x") },
              { label: "Space evenly down", run: () => eng.distribute("y") },
            ]
          : []),
        ...(units.length > 1 ? [{ label: "Group", kbd: "⌘G", run: () => eng.group() }] : []),
        // An icon and its label are one group already: only offer to take apart what was grouped by hand.
        ...(els.some((e) => e.groupIds.length > (icon ? 1 : 0)) ? [{ label: "Ungroup", kbd: "⇧⌘G", run: () => eng.ungroup() }] : []),
        ...(icon
          ? []
          : [
              { label: "Flip horizontal", kbd: "⇧H", run: () => eng.flip("h") },
              { label: "Flip vertical", kbd: "⇧V", run: () => eng.flip("v") },
            ]),
        { label: "Lock", kbd: "⇧⌘L", run: () => eng.toggleLock() },
        "sep",
        ...exports,
        "sep",
        { label: "Delete", kbd: "⌫", danger: true, run: () => eng.deleteSelected() },
      ];
    }
    const empty = !eng.els.some((e) => !e.isDeleted);
    const picker = (tab: "icons" | "templates") => () => {
      setIsoTab(tab);
      setIsoOpen(true);
      dropAt.current = at;
    };
    return [
      ...(viewMode
        ? []
        : ([
            paste,
            { label: "Select all", kbd: "⌘A", disabled: empty, run: () => eng.selectAll() },
            "sep",
            { label: "Add icon here…", run: picker("icons") },
            { label: "Add text here", run: () => eng.createTextAt(at) },
            { label: "Templates…", run: picker("templates") },
            "sep",
            { label: "Undo", kbd: "⌘Z", disabled: !eng.canUndo(), run: () => eng.undo() },
            { label: "Redo", kbd: "⇧⌘Z", disabled: !eng.canRedo(), run: () => eng.redo() },
            "sep",
            { label: "Snap to grid", kbd: "⌘'", on: !!eng.app.gridModeEnabled, run: () => eng.setGrid(!eng.app.gridModeEnabled) },
            { label: "Alignment guides", on: eng.guidesOn, run: () => eng.setGuides(!eng.guidesOn) },
            "sep",
          ] as CtxItem[])),
      { label: "Zoom to fit", kbd: "⇧1", disabled: empty, run: () => eng.zoomToFit(4) },
      { label: "Zoom to 100%", kbd: "⌘0", run: () => eng.zoomAt(1) },
      { label: "View mode", kbd: "⌥R", on: viewMode, run: () => setViewMode((v) => !v) },
      "sep",
      ...exports,
    ];
  };

  const openFile = () =>
    run(async () => {
      const f = await pickFile(SCENE_ACCEPT);
      if (!f) return;
      const doc = await readSceneFile(f);
      engineRef.current!.replaceScene(doc);
    });

  // ---------------------------------------------------------------- text editor

  const editor = (() => {
    if (!editingId || !eng) return null;
    const t = eng.get(editingId) as TextElement | undefined;
    if (!t) return null;
    const z = eng.vp.zoom;
    const container = t.containerId ? eng.get(t.containerId) : null;
    const [sx, sy] = eng.toScreen(t.x, t.y);
    const width = container ? containerTextWidth(container) * z : Math.max(t.width * z, 4) + t.fontSize * z;
    const left = container ? eng.toScreen(t.x + t.width / 2, 0)[0] - width / 2 : sx;
    return { t, left, top: sy, width, height: Math.max(t.height, t.fontSize * t.lineHeight) * z, z, container };
  })();

  useEffect(() => {
    if (!editingId) return;
    const ta = textRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, [editingId]);

  const showPanel =
    !zen &&
    !viewMode &&
    (selMain.length > 0 || ["rectangle", "database", "diamond", "ellipse", "arrow", "line", "freedraw", "text"].includes(tool));
  const types = new Set((selMain.length ? selMain : [{ type: tool } as unknown as DrawElement]).map((e) => e.type as string));
  const hasLabel = selMain.some((e) => eng?.els.some((t) => t.type === "text" && t.containerId === e.id));
  const showFill = [...types].some((t) => ["rectangle", "diamond", "ellipse", "line"].includes(t));
  const showText = types.has("text") || hasLabel;
  const showArrow = types.has("arrow");
  const showEdges = [...types].some((t) => ["rectangle", "diamond", "ellipse"].includes(t));
  const showLineType = types.has("line") || types.has("arrow");
  const selLinear = selMain.filter((e) => isLinear(e));
  const flowOn = selLinear.length > 0 && selLinear.every((e) => e.customData?.flow === true);
  const flowStyle: FlowStyle | "off" = flowOn ? ((selLinear[0].customData?.flowStyle as FlowStyle | undefined) ?? "dots") : "off";
  const flowSpeed = (selLinear[0]?.customData?.flowSpeed as FlowSpeed | undefined) ?? "normal";
  const fxSel = selMain.filter((e) => e.type !== "freedraw");
  const fxOn = (k: keyof Fx) => fxSel.length > 0 && fxSel.every((e) => fxOf(e)[k]);
  const fxShapes = fxSel.some((e) => ["rectangle", "diamond", "ellipse"].includes(e.type));
  const jumpsOn = selLinear.length > 0 && selLinear.every((e) => e.customData?.jumps !== false);
  const showStroke = [...types].some((t) => t !== "text" && t !== "image");
  // The one node (icon or shape) the selection is about, for simulation settings.
  const simNode = (() => {
    const cand = selMain.filter((e) => e.type !== "text" && !isLinear(e) && (e.type !== "image" || isoOf(e) || roleOf(e)));
    const iso = cand.filter((e) => isoOf(e));
    if (iso.length === 1) return iso[0];
    return cand.length === 1 && e2Shape(cand[0]) ? cand[0] : null;
  })();
  const selIso = selMain.flatMap((e) => {
    const d = isoOf(e);
    return d ? [d] : [];
  });

  const steps = eng?.extra.steps ?? [];
  // Kubernetes controller: reschedules pods, keeps replicas, moves the VIP.
  const hasK8s = !!elsNowK8s(eng?.els);
  useEffect(() => {
    if (!hasK8s) return;
    const tick = () => engineRef.current?.applyK8s();
    tick();
    const t = window.setInterval(tick, 400);
    return () => window.clearInterval(t);
  }, [hasK8s]);
  const elsNow = eng?.els;
  useEffect(() => {
    const e = engineRef.current;
    if (!e) return;
    const st = stepIdx !== null ? e.extra.steps?.[stepIdx] : null;
    if (!st) return e.setFocus(null);
    const f = focusSets(e.els, st.ids);
    // The simulation step has its own moving envelopes: no flow dots there.
    e.setFocus(f.show, st.sim ? new Set() : f.flow);
  }, [stepIdx, steps, elsNow]);
  const zoomPct = Math.round((eng?.vp.zoom ?? 1) * 100);

  return (
    <div
      ref={wrapRef}
      className={`draw-pane${darkFx ? " dark" : ""}${zen ? " zen" : ""}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onMouseDownCapture={(e) => {
        // Buttons in the chrome must not take focus: when the panel closes the
        // focus would fall to <body> and the shortcuts would stop working.
        const t = e.target as HTMLElement;
        if (t.closest("button") && !t.closest("input, select, textarea, label")) {
          e.preventDefault();
          if (!editingId) focus();
        }
      }}
      onCopy={(e) => onCopy(e)}
      onCut={(e) => onCopy(e, true)}
      onPaste={(e) => void onPaste(e)}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => void onDrop(e)}
    >
      <canvas ref={staticRef} className="draw-canvas draw-static" />
      <canvas ref={flowRef} className="draw-canvas draw-flow" />
      <canvas
        ref={overlayRef}
        className="draw-canvas draw-overlay"
        style={{ cursor: cursor || undefined }}
        onPointerDown={onPointerDown}
        onPointerMove={(e) => engineRef.current?.pointerMove(e.nativeEvent)}
        onPointerEnter={() => (pointerInside.current = true)}
        onPointerLeave={() => (pointerInside.current = false)}
        onPointerUp={(e) => {
          engineRef.current?.pointerUp(e.nativeEvent);
          if (e.pointerType !== "mouse") focusEditorNow();
        }}
        onPointerCancel={(e) => engineRef.current?.pointerUp(e.nativeEvent)}
        onLostPointerCapture={(e) => engineRef.current?.pointerUp(e.nativeEvent)}
        onDoubleClick={(e) => engineRef.current?.doubleClick(e.nativeEvent)}
        // Keep focus where we put it (the pane, or the text editor just opened).
        onMouseDown={(e) => e.preventDefault()}
        onContextMenu={onContextMenu}
      />
      {ctx && <ContextMenu x={ctx.x} y={ctx.y} items={ctxItems(ctx.at)} onClose={() => setCtx(null)} />}

      {editor && (
        <textarea
          ref={textRef}
          className="draw-text-editor"
          value={editor.t.originalText}
          spellCheck={false}
          wrap={editor.container ? "soft" : "off"}
          style={{
            left: editor.left,
            top: editor.top,
            width: editor.width,
            height: editor.height + editor.t.fontSize * editor.z * 0.4,
            font: `${editor.t.fontSize * editor.z}px ${fontCss(editor.t.fontFamily)}`,
            lineHeight: editor.t.lineHeight,
            color: editor.t.strokeColor,
            textAlign: editor.t.textAlign,
            transform: editor.t.angle ? `rotate(${editor.t.angle}rad)` : undefined,
            whiteSpace: editor.container ? "pre-wrap" : "pre",
          }}
          onChange={(e) => {
            engineRef.current?.updateText(editor.t.id, e.target.value);
            rerender();
          }}
          onBlur={() => engineRef.current?.finishEditing()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
              e.preventDefault();
              engineRef.current?.finishEditing();
              focus();
            }
          }}
        />
      )}

      {/* Top-left: main menu */}
      <div className="draw-ui draw-topleft">
        <button className={`draw-btn${menu ? " on" : ""}`} title="Menu" onClick={() => setMenu((m) => !m)}>
          <DIcon name="menu" />
        </button>
        {menu && (
          <div className="draw-menu" onPointerDown={(e) => e.stopPropagation()}>
            {!viewMode && (
              <button onClick={() => run(pasteFromSystem)}>
                Paste <kbd>⌘V</kbd>
              </button>
            )}
            <button onClick={openFile}>Open…</button>
            <button onClick={() => run(() => saveSceneFile(docNow(), drawing.name, "balaudeck"))}>Save as .balaudeck…</button>
            <button onClick={() => run(() => saveSceneFile(docNow(), drawing.name, "excalidraw"))}>Save as .excalidraw…</button>
            <button onClick={() => run(savePng)}>
              Export PNG{selected.length ? " (selection)" : ""}…
            </button>
            <button onClick={() => run(saveSvg)}>
              Export SVG{selected.length ? " (selection)" : ""}…
            </button>
            <button onClick={() => (setMenu(false), setFilmOpen(true))}>Export video or GIF{selected.length ? " (selection)" : ""}…</button>
            <div className="draw-menu-sep" />
            <div className="draw-menu-row">
              <span>Canvas</span>
              {BACKGROUNDS.map((c) => (
                <button
                  key={c}
                  className={`draw-swatch${eng?.app.viewBackgroundColor === c ? " on" : ""}`}
                  style={{ background: c }}
                  title={c}
                  onClick={() => engineRef.current?.setBackground(c)}
                />
              ))}
            </div>
            <div className="draw-menu-row">
              <span>Pattern</span>
              {PATTERNS.map(([p, l]) => (
                <button key={p} className={`draw-chip${eng?.pattern() === p ? " on" : ""}`} onClick={() => engineRef.current?.setPattern(p)}>
                  {l}
                </button>
              ))}
            </div>
            <button onClick={() => run(() => engineRef.current?.setGrid(!engineRef.current.app.gridModeEnabled))}>
              {eng?.app.gridModeEnabled ? "✓ " : ""}Snap to grid <kbd>⌘'</kbd>
            </button>
            <button title="Show lines and snap when objects line up or are evenly spaced, while you move or resize them. Hold ⌘ or Ctrl to go freely." onClick={() => run(() => engineRef.current?.setGuides(!engineRef.current.guidesOn))}>
              {eng?.guidesOn !== false ? "✓ " : ""}Alignment guides
            </button>
            <button onClick={() => (setMenu(false), setThemeOpen(true))}>Theme…</button>
            {!viewMode && <button onClick={() => (setMenu(false), setIsoTab("templates"), setIsoOpen(true))}>Templates…</button>}
            <button
              onClick={() => run(toggleDark)}
            >
              {dark ? "✓ " : ""}Dark canvas <kbd>⌥⇧D</kbd>
            </button>
            <button onClick={() => run(() => setZen((z) => !z))}>
              {zen ? "✓ " : ""}Zen mode <kbd>⌥Z</kbd>
            </button>
            <button onClick={() => run(() => setViewMode((v) => !v))}>
              {viewMode ? "✓ " : ""}View mode <kbd>⌥R</kbd>
            </button>
            <div className="draw-menu-sep" />
            <button
              className="danger"
              onClick={() =>
                run(() => {
                  if (window.confirm("Clear the whole canvas? You can undo this.")) engineRef.current?.clearCanvas();
                })
              }
            >
              Clear canvas
            </button>
            <div className="draw-menu-sep" />
            <button onClick={() => run(() => setLicenses(true))}>Open-source licenses</button>
          </div>
        )}
      </div>

      {/* Top centre: tools */}
      {!zen && !viewMode && (
        <div className="draw-ui draw-toolbar">
          <button className={`draw-btn${locked ? " on" : ""}`} title="Keep selected tool active after drawing (Q)" onClick={toggleLock}>
            <DIcon name={locked ? "lock" : "unlock"} />
          </button>
          <span className="draw-sep" />
          {TOOLS.map((t) => (
            <button
              key={t.tool}
              className={`draw-btn${tool === t.tool ? " on" : ""}`}
              title={`${t.label}${t.key ? ` — ${t.key.toUpperCase()}` : ""}${t.num ? ` or ${t.num}` : ""}`}
              onClick={() => (t.tool === "image" ? void insertImageFromPicker() : setTool(t.tool))}
            >
              <DIcon name={t.icon} />
              {(t.num || t.key) && <span className="draw-key">{t.num || t.key.toUpperCase()}</span>}
            </button>
          ))}
          <button
            className={`draw-btn${isoOpen ? " on" : ""}`}
            title="Isometric icons — I"
            onClick={() => setIsoOpen((o) => !o)}
          >
            <DIcon name="cube" />
            <span className="draw-key">I</span>
          </button>
          <button className={`draw-btn${simOpen ? " on" : ""}`} title="Simulate requests, or play the drawing step by step" onClick={() => setSimOpen((o) => !o)}>
            <DIcon name="play" />
          </button>
          <button
            className={`draw-btn${stepsOpen ? " on" : ""}`}
            title="Story steps — highlight parts of the drawing one by one"
            onClick={() => {
              if (stepsOpen) activateStep(null);
              setStepsOpen(!stepsOpen);
            }}
          >
            <DIcon name="steps" />
          </button>
          {aiOn && (
            <>
              <span className="draw-sep" />
              <button
                className={`draw-btn${aiOpen ? " on" : ""}`}
                title="AI diagram — describe it, the AI draws it"
                onClick={() => (aiOpen ? closeAi() : (setAiErr(null), setAiOpen(true)))}
              >
                <DIcon name="ai" />
              </button>
            </>
          )}
        </div>
      )}

      {isoOpen && !zen && !viewMode && (
        <div className="draw-ui draw-iso-picker" onPointerDown={(e) => e.stopPropagation()}>
          <input
            className="draw-iso-search"
            autoFocus={window.matchMedia("(hover: hover)").matches}
            value={isoQuery}
            placeholder={isoTab === "icons" ? "Search icons (redis, s3, kafka…)" : "Search templates (ha, ci/cd, backup…)"}
            onChange={(e) => setIsoQuery(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") setIsoOpen(false);
              const first = isoTab === "icons" && e.key === "Enter" && isoQuery.trim() ? isoFound[0]?.items[0] : undefined;
              if (first) insertIso(first.kind);
            }}
          />
          <div className="draw-seg draw-iso-tabs">
            {(["icons", "templates"] as const).map((t) => (
              <button key={t} className={isoTab === t ? "on" : ""} onClick={() => setIsoTab(t)}>
                {t === "icons" ? "Icons" : "Templates"}
                {isoQuery.trim() ? ` (${t === "icons" ? isoFound.reduce((n, g) => n + g.items.length, 0) : tplFound.length + (k8sFound ? 1 : 0)})` : ""}
              </button>
            ))}
          </div>
          {isoTab === "icons" && isoFound.map((g) => (
            <Fragment key={g.label}>
              <div className="draw-iso-group">{g.label}</div>
              {g.items.map((k) => (
                <button key={k.kind} className="draw-iso-item" title={k.label} onClick={() => insertIso(k.kind)}>
                  <img src={k.src} alt="" draggable={false} />
                  <span>{k.label}</span>
                </button>
              ))}
            </Fragment>
          ))}
          {isoTab === "icons" && !isoFound.length && <div className="draw-iso-group">No icon matches “{isoQuery.trim()}”.</div>}
          {isoTab === "templates" && (
            <div className="draw-tpls">
              {tplFound.map((t) => (
                <button
                  key={t.id}
                  className="draw-tpl"
                  onClick={() => {
                    engineRef.current?.insertTemplate(t);
                    setIsoOpen(false);
                    setTool("selection");
                  }}
                >
                  <img src={templateThumb(t)} alt="" draggable={false} />
                  <b>{t.name}</b>
                  <span>{t.hint}</span>
                </button>
              ))}
              {k8sFound && (
                <button
                  className="draw-tpl"
                  onClick={() => {
                    engineRef.current?.insertK8sCluster();
                    setIsoOpen(false);
                    setTool("selection");
                  }}
                >
                  <img src={isoThumbs.find((k) => k.kind === "k8snode")?.src} alt="" draggable={false} />
                  <b>Kubernetes cluster</b>
                  <span>3 control planes behind a VIP, 3 worker nodes; pods fail over between nodes</span>
                </button>
              )}
              {!tplFound.length && !k8sFound && <div className="draw-iso-group">No template matches “{isoQuery.trim()}”.</div>}
            </div>
          )}
        </div>
      )}

      {eng && (stepsOpen || (viewMode && steps.length > 0)) && !zen && (
        <StepsBar
          eng={eng}
          steps={steps}
          active={stepIdx !== null && stepIdx < steps.length ? stepIdx : null}
          readOnly={viewMode}
          selectedIds={selected.map((e) => e.id)}
          onActivate={activateStep}
          onClose={() => {
            activateStep(null);
            setStepsOpen(false);
          }}
          hideText={simOpen}
        />
      )}

      {simOpen && eng && !zen && <SimDock eng={eng} version={eng.els} onMode={setSimMode} onClose={() => setSimOpen(false)} />}

      {aiOpen && (
        <div
          className={`draw-ui draw-ai${aiDrag ? " drag" : ""}`}
          onPointerDown={(e) => e.stopPropagation()}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            e.stopPropagation();
            setAiDrag(true);
          }}
          onDragLeave={() => setAiDrag(false)}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            e.stopPropagation();
            setAiDrag(false);
            if (!aiBusy) void addAiFiles(Array.from(e.dataTransfer.files));
          }}
        >
          <textarea
            spellCheck
            autoFocus
            rows={3}
            value={aiPrompt}
            disabled={aiBusy}
            placeholder={
              selected.length
                ? "Change or extend the selected diagram… e.g. add a cache between API and DB"
                : "Describe a diagram… e.g. login flow with OTP, or paste Mermaid"
            }
            onChange={(e) => setAiPrompt(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (!files.length) return;
              e.preventDefault();
              e.stopPropagation();
              void addAiFiles(files);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") closeAi();
              else if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void generateAi();
              }
            }}
          />
          {aiAtts.length > 0 && (
            <div className="draw-ai-atts">
              {aiAtts.map((a) => (
                <span key={a.id} className="draw-ai-att" title={a.name}>
                  {a.preview ? <img src={a.preview} alt="" /> : <span className="draw-ai-att-kind">{a.kind === "pdf" ? "PDF" : "TXT"}</span>}
                  <span className="draw-ai-att-name">{a.name}</span>
                  {!aiBusy && (
                    <button title="Remove" onClick={() => setAiAtts((cur) => cur.filter((x) => x.id !== a.id))}>
                      <DIcon name="close" size={12} />
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
          <div className="draw-ai-row">
            <button
              className="draw-chip"
              title="Attach an image, PDF or text file (or paste / drop one here)"
              disabled={aiBusy || aiAtts.length >= MAX_ATTACHMENTS}
              onClick={pickAiFiles}
            >
              <DIcon name="paperclip" size={15} />
            </button>
            <select
              className="draw-ai-layout"
              title="Layout: let the AI choose, or pick one"
              value={aiLayout}
              disabled={aiBusy}
              onChange={(e) => setAiLayout(e.target.value as AiLayoutChoice)}
              onKeyDown={(e) => e.stopPropagation()}
            >
              {AI_LAYOUTS.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </select>
            <select
              className="draw-ai-layout"
              title="Theme for the new diagram (recolours the whole drawing)"
              value={aiTheme}
              disabled={aiBusy}
              onChange={(e) => setAiTheme(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <option value="auto">Theme: auto</option>
              {THEMES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <span className="draw-ai-hint">
              {aiBusy
                ? "Drawing…"
                : aiErr
                  ? aiErr
                  : selected.length
                    ? `Uses the ${selected.length} selected element${selected.length === 1 ? "" : "s"} as context`
                    : aiAtts.length
                      ? `${aiAtts.length} attached · Enter to generate`
                      : "Attach, paste or drop a sketch, screenshot or file · Enter to generate"}
            </span>
            <button className="draw-chip" onClick={closeAi}>
              {aiBusy ? "Stop" : "Cancel"}
            </button>
            <button className="draw-chip on" disabled={aiBusy || (!aiPrompt.trim() && !aiAtts.length)} onClick={() => void generateAi()}>
              Generate
            </button>
          </div>
        </div>
      )}

      {/* Left: style panel */}
      {showPanel && (
        <div
          ref={panelRef}
          className="draw-ui draw-panel"
          style={{ width: panelSize.w, height: panelSize.h }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="draw-panel-grip x" onPointerDown={(e) => startPanelResize(e, "x")} onDoubleClick={resetPanelSize} />
          <div className="draw-panel-grip y" onPointerDown={(e) => startPanelResize(e, "y")} onDoubleClick={resetPanelSize} />
          <div
            className="draw-panel-grip xy"
            title="Drag to resize · double-click to reset"
            onPointerDown={(e) => startPanelResize(e, "xy")}
            onDoubleClick={resetPanelSize}
          />
          <div className="draw-panel-body">
          {selIso.length > 0 && !selMain.every((e) => k8sOf(e)?.role === "pod" || !isoOf(e)) && (
            <Section label="Icon colour">
              <Colors colors={ISO_COLORS} value={selIso[0].color} onPick={(c) => engineRef.current?.setIsoColor(c)} />
            </Section>
          )}
          {simNode && (
            <Section label="Simulation role">
              <div className="draw-row">
                <select
                  className="draw-select"
                  value={simCfgOf(simNode).role === "none" ? "none" : (roleOf(simNode) ?? "none")}
                  onChange={(e) => engineRef.current?.setSimCfg([simNode.id], { role: e.target.value === "auto" ? undefined : (e.target.value as SimRole | "none") })}
                >
                  <option value="none">Not simulated</option>
                  {SIM_ROLES.map((r) => (
                    <option key={r.role} value={r.role}>
                      {r.label}
                    </option>
                  ))}
                </select>
                {roleOf(simNode) && roleOf(simNode) !== "client" && (
                  <label className="draw-inline" title="Time spent at this node per visit">
                    <input
                      type="number"
                      min={0}
                      max={5000}
                      value={simCfgOf(simNode).ms ?? ""}
                      placeholder="auto"
                      onKeyDown={(e) => e.stopPropagation()}
                      onChange={(e) => engineRef.current?.setSimCfg([simNode.id], { ms: e.target.value === "" ? undefined : Math.max(0, Number(e.target.value)) })}
                    />
                    ms
                  </label>
                )}
              </div>
            </Section>
          )}
          {simNode && k8sOf(simNode)?.role !== "pod" && (CAPACITY[roleOf(simNode) ?? "client"] || k8sOf(simNode)?.role === "svc") && (
            <Capacity el={simNode} eng={engineRef.current!} />
          )}
          {simNode && roleOf(simNode) === "lb" && !k8sOf(simNode) && <Balancer el={simNode} eng={engineRef.current!} />}
          {simNode && roleOf(simNode) === "proxy" && (
            <Section label="Reads sent to replicas">
              <Choice<number>
                value={simCfgOf(simNode).reads ?? 100}
                options={[
                  [100, "100%"],
                  [80, "80%"],
                  [50, "50%"],
                  [0, "No split"],
                ]}
                onPick={(v) => engineRef.current?.setSimCfg([simNode.id], { reads: v === 100 ? undefined : v })}
              />
            </Section>
          )}
          {simNode && (SHARE[roleOf(simNode) ?? "client"] !== undefined || (eng && calledByOthers(eng.els, simNode))) && (
            <Section label="Requests that use it">
              <Choice<number>
                value={simCfgOf(simNode).share ?? SHARE[roleOf(simNode)!] ?? 100}
                options={[10, 30, 50, 100].map((v) => [v, `${v}%`])}
                onPick={(v) => engineRef.current?.setSimCfg([simNode.id], { share: v })}
              />
            </Section>
          )}
          {simNode && FLAKY[roleOf(simNode) ?? "client"] !== undefined && (
            <Section label="Calls that time out">
              <Choice<number>
                value={simCfgOf(simNode).fail ?? FLAKY[roleOf(simNode)!]!}
                options={[0, 10, 30, 60].map((v) => [v, `${v}%`])}
                onPick={(v) => engineRef.current?.setSimCfg([simNode.id], { fail: v })}
              />
            </Section>
          )}
          {simNode && TIMED[roleOf(simNode) ?? "client"] !== undefined && (
            <Section label="Runs every">
              <Choice<number>
                value={simCfgOf(simNode).every ?? TIMED[roleOf(simNode)!]!}
                options={[100, 200, 500, 1000].map((v) => [v, v < 1000 ? `${v} ms` : "1 s"])}
                onPick={(v) => engineRef.current?.setSimCfg([simNode.id], { every: v })}
              />
            </Section>
          )}
          {simNode && roleOf(simNode) === "db" && (
            <Section label="Database role">
              <Choice<DbRole | "auto">
                value={simCfgOf(simNode).db ?? "auto"}
                options={[
                  ["auto", "Auto"],
                  ["primary", "Primary (main)"],
                  ["replica", "Replica (secondary)"],
                ]}
                onPick={(v) => engineRef.current?.setSimCfg([simNode.id], { db: v === "auto" ? undefined : v })}
              />
            </Section>
          )}
          {simNode && roleOf(simNode) && roleOf(simNode) !== "client" && k8sOf(simNode)?.role !== "pod" && (
            <Section label="Status">
              <Choice<"up" | "standby" | "down">
                value={simCfgOf(simNode).up === false ? "down" : simCfgOf(simNode).standby ? "standby" : "up"}
                options={[
                  ["up", "Up"],
                  ...(CAN_STANDBY.includes(roleOf(simNode)!) && !k8sOf(simNode) ? ([["standby", "Standby"]] as ["standby", string][]) : []),
                  ["down", "Down"],
                ]}
                onPick={(v) => engineRef.current?.setSimCfg([simNode.id], v === "down" ? { up: false } : { up: undefined, standby: v === "standby" || undefined })}
              />
              {simCfgOf(simNode).standby && <small className="draw-hint">Takes traffic only when the others beside it are down.</small>}
            </Section>
          )}
          {simNode && (k8sOf(simNode) ? k8sOf(simNode)!.role === "svc" : isoOf(simNode)?.kind === "svc" || (runsJobs(simNode) && k8sDrawn(eng?.els))) && (
            <Section label="Pods">
              <PodApp
                key={`${simNode.id}:${k8sOf(simNode)?.app ?? ""}`}
                app={k8sOf(simNode)?.app}
                jobs={runsJobs(simNode)}
                onSet={(app) => engineRef.current?.managePods(simNode.id, app)}
              />
              {k8sOf(simNode) && !eng?.els.some((e) => !e.isDeleted && isWorker(e)) && (
                <p className="draw-hint">No worker node to run them on. Draw a rectangle and set its Simulation role to "K8s worker node".</p>
              )}
            </Section>
          )}
          {simNode && k8sOf(simNode)?.role === "svc" && (
            <Section label={`Replicas (${k8sOf(simNode)?.app ?? "app"})`}>
              <div className="draw-row">
                {(() => {
                  const d = k8sOf(simNode)!;
                  const n = d.replicas ?? 0;
                  const set = (v: number) => engineRef.current?.setK8s(simNode.id, { replicas: Math.max(0, Math.min(40, v)) });
                  return (
                    <>
                      <button className="draw-chip" onClick={() => set(n - 1)}>−</button>
                      <span className="draw-count">{n}</span>
                      <button className="draw-chip" onClick={() => set(n + 1)}>+</button>
                      {(() => {
                        const left = eng ? rolloutLeft(eng.els, simNode) : 0;
                        return (
                          <button
                            className="draw-chip"
                            disabled={left > 0 || n === 0}
                            title="kubectl rollout restart: replace the pods one by one; new pods go to the emptiest live nodes"
                            onClick={() => engineRef.current?.setK8s(simNode.id, { restartAt: Date.now() })}
                          >
                            {left > 0 ? `Restarting… ${left} left` : "Rollout restart"}
                          </button>
                        );
                      })()}
                    </>
                  );
                })()}
              </div>
            </Section>
          )}
          {showStroke || showText ? (
            <Section label="Stroke">
              <Colors colors={STROKES} value={shown.strokeColor} onPick={(c) => setStyle({ strokeColor: c })} />
            </Section>
          ) : null}
          {showFill && (
            <Section label="Background">
              <Colors colors={FILLS} value={shown.backgroundColor} onPick={(c) => setStyle({ backgroundColor: c })} />
            </Section>
          )}
          {showFill && shown.backgroundColor !== "transparent" && (
            <Section label="Fill">
              <Choice<FillStyle>
                value={shown.fillStyle}
                options={[
                  ["hachure", "Hachure"],
                  ["cross-hatch", "Cross-hatch"],
                  ["solid", "Solid"],
                  ["zigzag", "Zigzag"],
                ]}
                onPick={(v) => setStyle({ fillStyle: v })}
              />
            </Section>
          )}
          {showStroke && (
            <>
              <Section label="Stroke width">
                <Choice<number>
                  value={shown.strokeWidth}
                  options={[
                    [1, "Thin"],
                    [2, "Bold"],
                    [4, "Extra"],
                  ]}
                  onPick={(v) => setStyle({ strokeWidth: v })}
                />
              </Section>
              {!types.has("freedraw") || types.size > 1 ? (
                <>
                  <Section label="Stroke style">
                    <Choice<StrokeStyle>
                      value={shown.strokeStyle}
                      options={[
                        ["solid", "Solid"],
                        ["dashed", "Dashed"],
                        ["dotted", "Dotted"],
                      ]}
                      onPick={(v) => setStyle({ strokeStyle: v })}
                    />
                  </Section>
                  <Section label="Sloppiness">
                    <Choice<number>
                      value={shown.roughness}
                      options={[
                        [0, "Architect"],
                        [1, "Artist"],
                        [2, "Cartoonist"],
                      ]}
                      onPick={(v) => setStyle({ roughness: v })}
                    />
                  </Section>
                </>
              ) : null}
            </>
          )}
          {showEdges && (
            <Section label="Edges">
              <Choice<"sharp" | "round">
                value={shown.roundness}
                options={[
                  ["sharp", "Sharp"],
                  ["round", "Round"],
                ]}
                onPick={(v) => setStyle({ roundness: v })}
              />
            </Section>
          )}
          {showLineType && (
            <Section label={showArrow ? "Arrow type" : "Line type"}>
              <Choice<ArrowType>
                value={shown.arrowType}
                options={[
                  ["sharp", "Straight"],
                  ["round", "Curved"],
                  ["elbow", "Elbow"],
                ]}
                onPick={(v) => setStyle({ arrowType: v })}
              />
            </Section>
          )}
          {selLinear.length > 0 && (
            <Section label="Flow">
              <Choice<FlowStyle | "off">
                value={flowStyle}
                options={[["off", "Off"], ...FLOW_STYLES]}
                onPick={(v) => engineRef.current?.applyStyle(v === "off" ? { flow: false } : { flowStyle: v })}
              />
              {flowOn && (
                <Choice<FlowSpeed>
                  value={flowSpeed}
                  options={[
                    ["slow", "Slow"],
                    ["normal", "Normal"],
                    ["fast", "Fast"],
                  ]}
                  onPick={(v) => engineRef.current?.applyStyle({ flowSpeed: v })}
                />
              )}
            </Section>
          )}
          {fxSel.length > 0 && (
            <Section label="Effects">
              <div className="draw-row">
                {(
                  [
                    ["shadow", "Shadow"],
                    ["card", "Card"],
                    ["glow", "Glow"],
                    ...(fxShapes ? [["gradient", "Gradient"]] : []),
                  ] as [keyof Fx, string][]
                ).map(([k, l]) => (
                  <button key={k} className={`draw-chip${fxOn(k) ? " on" : ""}`} onClick={() => engineRef.current?.applyStyle({ fx: { [k]: !fxOn(k) } })}>
                    {l}
                  </button>
                ))}
              </div>
            </Section>
          )}
          {selLinear.length > 0 && (
            <Section label="Line jumps">
              <Choice<"off" | "on">
                value={jumpsOn ? "on" : "off"}
                options={[
                  ["off", "Off"],
                  ["on", "Hop"],
                ]}
                onPick={(v) => engineRef.current?.applyStyle({ jumps: v === "on" })}
              />
            </Section>
          )}
          {showArrow && (
            <Section label="Arrowheads">
              <div className="draw-row">
                <select value={shown.startArrowhead ?? ""} onChange={(e) => setStyle({ startArrowhead: (e.target.value || null) as Arrowhead | null })}>
                  {HEADS.map((h) => (
                    <option key={h.l} value={h.v ?? ""}>
                      Start: {h.l}
                    </option>
                  ))}
                </select>
                <select value={shown.endArrowhead ?? ""} onChange={(e) => setStyle({ endArrowhead: (e.target.value || null) as Arrowhead | null })}>
                  {HEADS.map((h) => (
                    <option key={h.l} value={h.v ?? ""}>
                      End: {h.l}
                    </option>
                  ))}
                </select>
              </div>
            </Section>
          )}
          {showText && (
            <>
              <Section label="Font">
                <Choice<number> value={shown.fontFamily} options={PICKER_FONTS.map((f) => [f.id, f.label] as [number, string])} onPick={(v) => setStyle({ fontFamily: v })} />
              </Section>
              <Section label="Font size">
                <Choice<number> value={shown.fontSize} options={FONT_SIZES.map((f) => [f.v, f.l] as [number, string])} onPick={(v) => setStyle({ fontSize: v })} />
              </Section>
              <Section label="Text align">
                <Choice<"left" | "center" | "right">
                  value={shown.textAlign}
                  options={[
                    ["left", "Left"],
                    ["center", "Center"],
                    ["right", "Right"],
                  ]}
                  onPick={(v) => setStyle({ textAlign: v })}
                />
              </Section>
            </>
          )}
          <Section label={`Opacity ${shown.opacity}`}>
            <input type="range" min={0} max={100} step={10} value={shown.opacity} onChange={(e) => setStyle({ opacity: Number(e.target.value) })} />
          </Section>
          {selMain.length > 0 && eng && (
            <>
              <Section label="Layers">
                <div className="draw-row">
                  <button className="draw-chip" title="Send to back (⌘⌥[)" onClick={() => eng.layer("back")}>Back</button>
                  <button className="draw-chip" title="Send backward (⌘[)" onClick={() => eng.layer("backward")}>−1</button>
                  <button className="draw-chip" title="Bring forward (⌘])" onClick={() => eng.layer("forward")}>+1</button>
                  <button className="draw-chip" title="Bring to front (⌘⌥])" onClick={() => eng.layer("front")}>Front</button>
                </div>
              </Section>
              {selMain.length > 1 && (
                <Section label="Align">
                  <div className="draw-row">
                    <button className="draw-chip" title="Align left" onClick={() => eng.align("left")}>⇤</button>
                    <button className="draw-chip" title="Centre horizontally" onClick={() => eng.align("hcenter")}>↔</button>
                    <button className="draw-chip" title="Align right" onClick={() => eng.align("right")}>⇥</button>
                    <button className="draw-chip" title="Align top" onClick={() => eng.align("top")}>⤒</button>
                    <button className="draw-chip" title="Centre vertically" onClick={() => eng.align("vcenter")}>↕</button>
                    <button className="draw-chip" title="Align bottom" onClick={() => eng.align("bottom")}>⤓</button>
                  </div>
                  {selMain.length > 2 && (
                    <div className="draw-row">
                      <button className="draw-chip" onClick={() => eng.distribute("x")}>Distribute ↔</button>
                      <button className="draw-chip" onClick={() => eng.distribute("y")}>Distribute ↕</button>
                    </div>
                  )}
                </Section>
              )}
              <Section label="Actions">
                <div className="draw-row">
                  <button className="draw-chip" title="Duplicate (⌘D)" onClick={() => eng.duplicateSelected()}>
                    <DIcon name="copy" size={15} />
                  </button>
                  <button className="draw-chip" title="Delete (Del)" onClick={() => eng.deleteSelected()}>
                    <DIcon name="trash" size={15} />
                  </button>
                  {selMain.length > 1 && (
                    <button className="draw-chip" title="Group (⌘G)" onClick={() => eng.group()}>
                      Group
                    </button>
                  )}
                  {selMain.some((e) => e.groupIds.length) && (
                    <button className="draw-chip" title="Ungroup (⌘⇧G)" onClick={() => eng.ungroup()}>
                      Ungroup
                    </button>
                  )}
                  <button className="draw-chip" title="Lock (⌘⇧L)" onClick={() => eng.toggleLock()}>
                    <DIcon name="lock" size={15} />
                  </button>
                </div>
              </Section>
            </>
          )}
          </div>
        </div>
      )}

      {/* Bottom-left: zoom + history */}
      {!zen && (
        <div className="draw-ui draw-bottomleft">
          <div className="draw-group">
            <button className="draw-btn" title="Zoom out (⌘−)" onClick={() => eng?.zoomAt(eng.vp.zoom / 1.2)}>
              <DIcon name="minus" />
            </button>
            <button className="draw-btn draw-zoom" title="Reset zoom (⌘0) · Fit: ⇧1" onClick={() => eng?.zoomAt(1)}>
              {zoomPct}%
            </button>
            <button className="draw-btn" title="Zoom in (⌘+)" onClick={() => eng?.zoomAt(eng.vp.zoom * 1.2)}>
              <DIcon name="plus" />
            </button>
          </div>
          {!viewMode && (
            <div className="draw-group">
              <button className="draw-btn" title="Undo (⌘Z)" disabled={!eng?.canUndo()} onClick={() => eng?.undo()}>
                <DIcon name="undo" />
              </button>
              <button className="draw-btn" title="Redo (⌘⇧Z)" disabled={!eng?.canRedo()} onClick={() => eng?.redo()}>
                <DIcon name="redo" />
              </button>
            </div>
          )}
          <div className="draw-group">
            {!viewMode && (
              <button className={`draw-btn${themeOpen ? " on" : ""}`} title="Theme" onClick={() => setThemeOpen((o) => !o)}>
                <DIcon name="palette" />
              </button>
            )}
            <button className="draw-btn" title={dark ? "Light canvas (⌥⇧D)" : "Dark canvas (⌥⇧D)"} onClick={toggleDark}>
              <DIcon name={dark ? "sun" : "moon"} />
            </button>
          </div>
          <span className={`draw-save ${saveState}`} title={saveState === "error" ? "Not saved" : undefined}>
            {saveState === "saving" ? "Saving…" : saveState === "dirty" ? "Edited" : saveState === "error" ? "Not saved" : "Saved"}
          </span>
        </div>
      )}
      {(zen || viewMode) && (
        <button className="draw-ui draw-exit" onClick={() => (setZen(false), setViewMode(false))}>
          Exit {viewMode ? "view" : "zen"} mode
        </button>
      )}

      {themeOpen && !viewMode && (
        <div className="draw-ui draw-themes" onPointerDown={(e) => e.stopPropagation()}>
          <div className="draw-themes-head">
            <b>Theme</b>
            <span>Recolours the whole drawing · undo with ⌘Z</span>
            <button className="draw-chip" onClick={() => setThemeOpen(false)}>
              ✕
            </button>
          </div>
          <div className="draw-themes-grid">
            {THEMES.map((t) => (
              <button key={t.id} className="draw-theme" onClick={() => engineRef.current?.applyTheme(t)}>
                <ThemePreview t={t} />
                <span>{t.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {filmOpen && eng && (
        <FilmPanel eng={eng} name={drawing.name} elements={exportTarget()} selection={selected.length > 0} prefer={!simOpen ? null : simMode === "steps" ? "steps" : "sim"} onClose={() => setFilmOpen(false)} />
      )}

      {licenses && (
        <div className="draw-ui draw-licenses" onPointerDown={(e) => e.stopPropagation()}>
          <div className="draw-licenses-head">
            <b>Open-source licenses</b>
            <button className="draw-chip" onClick={() => setLicenses(false)}>
              Close
            </button>
          </div>
          <p>The drawing tool is BalauDeck's own code. It opens and saves the Excalidraw file format and uses these MIT-licensed libraries:</p>
          <ul>
            {DRAW_NOTICES.map((n) => (
              <li key={n.name}>
                <b>{n.name}</b> — {n.copyright}
              </li>
            ))}
          </ul>
          <pre>{MIT_TEXT}</pre>
        </div>
      )}
      {notice && (
        <div className="draw-ui draw-notice" onClick={() => setNotice(null)}>
          {notice}
        </div>
      )}
    </div>
  );
}

const e2Shape = (e: DrawElement) => ["rectangle", "ellipse", "diamond", "image"].includes(e.type);

/** Small picture of a theme: canvas, two cards, an arrow and a pill. */
function ThemePreview({ t }: { t: Theme }) {
  const fx = t.fx.glow
    ? `drop-shadow(0 0 3px ${t.stroke.blue})`
    : t.fx.card
      ? "drop-shadow(1.5px 1.5px 0 rgba(20,24,32,0.18))"
      : t.fx.shadow
        ? "drop-shadow(0 3px 3px rgba(15,20,40,0.2))"
        : undefined;
  const dots = [];
  if (t.pattern !== "none")
    for (let x = 6; x < 120; x += 10)
      for (let y = 6; y < 64; y += 10)
        dots.push(
          t.pattern === "dots" ? (
            <circle key={`${x}-${y}`} cx={x} cy={y} r={0.7} fill={isDarkColor(t.bg) ? "rgba(255,255,255,0.3)" : "rgba(110,110,120,0.4)"} />
          ) : null,
        );
  const grid =
    t.pattern === "lines" || t.pattern === "iso" ? (
      <path
        d={Array.from({ length: 12 }, (_, i) => `M${i * 10} 0V64`).join("") + Array.from({ length: 7 }, (_, i) => `M0 ${i * 10}H120`).join("")}
        stroke={isDarkColor(t.bg) ? "rgba(255,255,255,0.08)" : "rgba(128,128,128,0.12)"}
        strokeWidth={1}
      />
    ) : null;
  const sw = t.look ? 1 : 1.5;
  const rx = t.look ? 3 : 5;
  return (
    <svg viewBox="0 0 120 64" className="draw-theme-svg">
      <rect width="120" height="64" fill={t.bg} />
      {grid}
      {dots}
      <g style={{ filter: fx }}>
        <rect x="10" y="12" width="36" height="22" rx={rx} fill={t.fill.blue} stroke={t.stroke.blue} strokeWidth={sw} />
        <rect x="74" y="12" width="36" height="22" rx={rx} fill={t.fill.green} stroke={t.stroke.green} strokeWidth={sw} />
        <rect x="42" y="44" width="36" height="12" rx="6" fill={t.strong} />
      </g>
      <rect x="48" y="48.5" width="24" height="3" rx="1.5" fill={t.onStrong} />
      <path d="M47 23H71" stroke={t.line} strokeWidth={sw} />
      <path d="M67 20l4 3-4 3" stroke={t.line} strokeWidth={sw} fill="none" />
      <rect x="16" y="21" width="20" height="3" rx="1.5" fill={t.ink} opacity={0.75} />
      <rect x="80" y="21" width="20" height="3" rx="1.5" fill={t.ink} opacity={0.75} />
      <circle cx="104" cy="50" r="5" fill={t.icon.orange} />
      <circle cx="16" cy="50" r="5" fill={t.icon.violet} />
    </svg>
  );
}

/** The app whose pods a K8s Service runs. */
function PodApp({ app, jobs, onSet }: { app?: string; jobs: boolean; onSet: (app: string | null) => void }) {
  const [name, setName] = useState(app ?? (jobs ? "worker" : "web"));
  const save = () => name.trim() && onSet(name);
  return (
    <>
      <div className="draw-row draw-podapp">
        <input
          value={name}
          maxLength={24}
          aria-label="App name"
          placeholder="App name, e.g. php-fpm"
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") save();
          }}
        />
        {!app ? (
          <button className="draw-chip" onClick={save}>
            Manage pods
          </button>
        ) : (
          <>
            {appName(name) !== app && (
              <button className="draw-chip" onClick={save}>
                Rename
              </button>
            )}
            <button className="draw-chip" title="Remove these pods and use this as a plain icon again" onClick={() => onSet(null)}>
              Stop
            </button>
          </>
        )}
      </div>
      {!app && <p className="draw-hint">Runs pods of this app in the worker node boxes, and moves them when a node goes down.</p>}
    </>
  );
}

/** How a load balancer shares requests out, and the weight of each server behind it. */
function Balancer({ el, eng }: { el: DrawElement; eng: DrawEngine }) {
  const least = simCfgOf(el).balance === "least";
  const to = backends(eng.els, el);
  const total = to.reduce((n, x) => n + x.weight, 0);
  return (
    <>
      <Section label="Sends requests to">
        <Choice<"turn" | "least">
          value={least ? "least" : "turn"}
          options={[
            ["turn", "Each in turn"],
            ["least", "Least connections"],
          ]}
          onPick={(v) => eng.setSimCfg([el.id], { balance: v === "least" ? "least" : undefined })}
        />
      </Section>
      {to.length > 1 && (
        <Section label="Weight">
          {to.map((x) => (
            <label key={x.id} className="draw-cap" title="Its share against the others. 0: only when no other server is left.">
              <span>
                {x.label}
                {!least && total > 0 && <small> {Math.round((x.weight / total) * 100)}%</small>}
              </span>
              <input
                type="number"
                min={0}
                max={256}
                value={simCfgOf(eng.get(x.id)!).weight ?? ""}
                placeholder="1"
                onKeyDown={(e) => e.stopPropagation()}
                onChange={(e) => eng.setSimCfg([x.id], { weight: e.target.value === "" ? undefined : Math.max(0, Math.min(256, Math.round(Number(e.target.value)))) })}
              />
            </label>
          ))}
        </Section>
      )}
    </>
  );
}

/** Will it run out of memory, and when? */
function memoryHint(mem: number, each: number, leak: number, cap: number): string {
  const most = cap * each;
  if (most > mem) return `Runs out of memory with ${Math.floor(mem / each) + 1} requests at once: ${cap} × ${each} MB is more than ${mem} MB.`;
  if (leak > 0) return `Runs out of memory after about ${Math.floor((mem - most) / leak) + 1} requests when busy, then a restart gives it all back.`;
  return `Enough: ${cap} requests at once take ${most} MB.`;
}

/** How much one server (or each pod of a Service) can take; empty boxes follow the simulation panel. */
function Capacity({ el, eng }: { el: DrawElement; eng: DrawEngine }) {
  const perPod = k8sOf(el)?.role === "svc";
  const own = roleOf(el)!;
  const role: SimRole = perPod && own !== "worker" ? "app" : own;
  const cfg = simCfgOf(el);
  const s = restoreSim(eng.extra.sim);
  const set = (patch: SimNodeCfg) => eng.setSimCfg([el.id], { ...patch });
  const sizes = perPod ? undefined : SIZES[role];
  const names = ["small", "medium", "large"] as const;
  const none = cfg.ms === undefined && cfg.cap === undefined && cfg.line === undefined && cfg.crash === undefined && cfg.mem === undefined;
  const size = none ? "auto" : (names.find((k) => sizes && cfg.ms === sizes[k].ms && cfg.cap === sizes[k].cap && cfg.line === sizes[k].line) ?? "custom");
  const box = (key: "cap" | "line" | "mem" | "each" | "leak", label: string, auto: number, min: number, max: number, step = 1) => (
    <label className="draw-cap">
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={cfg[key] ?? ""}
        placeholder={Number.isFinite(auto) ? `auto ${auto}` : "no limit"}
        onKeyDown={(e) => e.stopPropagation()}
        onChange={(e) => set({ [key]: e.target.value === "" ? undefined : Math.max(min, Math.min(max, Math.round(Number(e.target.value) / step) / Math.round(1 / step))) })}
      />
    </label>
  );
  return (
    <Section label={perPod ? "Capacity of each pod" : "Capacity"}>
      {sizes && (
        <Choice<string>
          value={size}
          options={[
            ["auto", "Auto"],
            ["small", "Small"],
            ["medium", "Medium"],
            ["large", "Large"],
          ]}
          onPick={(v) => set(v === "auto" ? { ms: undefined, cap: undefined, line: undefined, crash: undefined, mem: undefined, each: undefined, leak: undefined } : { ...sizes[v as "small"] })}
        />
      )}
      {box("cap", CAPACITY[role] ?? "At once", defaultCap(role, s), 1, 5000)}
      {HAS_LINE.includes(role) && box("line", "Waiting line", s.line, 0, 5000)}
      {HAS_MEMORY.includes(role) && box("mem", "Memory (MB)", Infinity, 1, 1048576)}
      {HAS_MEMORY.includes(role) && !!cfg.mem && (
        <>
          {box("each", "MB per request", MEM_EACH, 0, 65536)}
          {box("leak", "Leaks per request (MB)", 0, 0, 1024, 0.1)}
          <small className="draw-hint">{memoryHint(cfg.mem, cfg.each ?? MEM_EACH, cfg.leak ?? 0, cfg.cap ?? defaultCap(role, s))}</small>
        </>
      )}
      {HAS_MEMORY.includes(role) && (
        <label className="draw-cap wide">
          <span>{role === "worker" ? "If out of memory" : "If overloaded"}</span>
          <select value={cfg.crash ?? ""} onChange={(e) => set({ crash: (e.target.value || undefined) as SimNodeCfg["crash"] })}>
            <option value="">Auto</option>
            <option value="off">Never crashes</option>
            <option value="restart">Crashes, restarts</option>
            <option value="stay">Crashes, stays down</option>
          </select>
        </label>
      )}
    </Section>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="draw-section">
      <div className="draw-label">{label}</div>
      {children}
    </div>
  );
}

function Colors({ colors, value, onPick }: { colors: string[]; value: string; onPick: (c: string) => void }) {
  return (
    <div className="draw-row">
      {colors.map((c) => (
        <button
          key={c}
          className={`draw-swatch${value === c ? " on" : ""}${c === "transparent" ? " transparent" : ""}`}
          style={{ background: c === "transparent" ? undefined : c }}
          title={c}
          onClick={() => onPick(c)}
        />
      ))}
      <label className="draw-swatch custom" title="Custom colour" style={{ background: colors.includes(value) || value === "transparent" ? undefined : value }}>
        <input type="color" value={value.startsWith("#") && value.length === 7 ? value : "#000000"} onChange={(e) => onPick(e.target.value)} />
      </label>
    </div>
  );
}

function Choice<T extends string | number>({ value, options, onPick }: { value: T; options: [T, string][]; onPick: (v: T) => void }) {
  return (
    <div className="draw-row">
      {options.map(([v, l]) => (
        <button key={String(v)} className={`draw-chip${v === value ? " on" : ""}`} onClick={() => onPick(v)}>
          {l}
        </button>
      ))}
    </div>
  );
}
