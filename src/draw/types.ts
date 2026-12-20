// Whiteboard element model. Field names and values follow the Excalidraw file
// format, so `.excalidraw` documents load and save without conversion.

export type FillStyle = "hachure" | "cross-hatch" | "solid" | "zigzag";
export type StrokeStyle = "solid" | "dashed" | "dotted";
export type TextAlign = "left" | "center" | "right";
export type VerticalAlign = "top" | "middle" | "bottom";
export type Arrowhead = "arrow" | "bar" | "dot" | "circle" | "circle_outline" | "triangle" | "triangle_outline" | "diamond" | "diamond_outline";

/** Excalidraw's roundness types: 2 = proportional (lines/diamonds), 3 = adaptive radius (rectangles). */
export interface Roundness {
  type: number;
  value?: number;
}

export interface BoundRef {
  id: string;
  type: "arrow" | "text";
}

export interface Binding {
  elementId: string;
  focus: number;
  gap: number;
  fixedPoint?: [number, number] | null;
}

interface Base {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  strokeColor: string;
  backgroundColor: string;
  fillStyle: FillStyle;
  strokeWidth: number;
  strokeStyle: StrokeStyle;
  /** Sloppiness: 0 architect, 1 artist, 2 cartoonist. */
  roughness: number;
  opacity: number;
  roundness: Roundness | null;
  seed: number;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  groupIds: string[];
  frameId: string | null;
  boundElements: BoundRef[] | null;
  updated: number;
  link: string | null;
  locked: boolean;
  /** Fractional z-index used by newer Excalidraw files; kept, never relied on. */
  index?: string | null;
  customData?: Record<string, unknown>;
}

export interface ShapeElement extends Base {
  type: "rectangle" | "diamond" | "ellipse";
}

export interface FrameElement extends Base {
  type: "frame" | "magicframe";
  name: string | null;
}

export interface TextElement extends Base {
  type: "text";
  text: string;
  originalText: string;
  fontSize: number;
  fontFamily: number;
  textAlign: TextAlign;
  verticalAlign: VerticalAlign;
  containerId: string | null;
  autoResize: boolean;
  lineHeight: number;
  baseline?: number;
}

export interface LinearElement extends Base {
  type: "line" | "arrow";
  /** Relative to (x, y); the first point is normally [0, 0]. */
  points: [number, number][];
  lastCommittedPoint: [number, number] | null;
  startBinding: Binding | null;
  endBinding: Binding | null;
  startArrowhead: Arrowhead | null;
  endArrowhead: Arrowhead | null;
  elbowed?: boolean;
  polygon?: boolean;
}

export interface FreeDrawElement extends Base {
  type: "freedraw";
  points: [number, number][];
  pressures: number[];
  simulatePressure: boolean;
  lastCommittedPoint: [number, number] | null;
}

export interface ImageElement extends Base {
  type: "image";
  fileId: string | null;
  status: "pending" | "saved" | "error";
  scale: [number, number];
  crop?: unknown;
}

export type DrawElement = ShapeElement | FrameElement | TextElement | LinearElement | FreeDrawElement | ImageElement;
export type ElementType = DrawElement["type"];

export interface BinaryFile {
  id: string;
  mimeType: string;
  dataURL: string;
  created: number;
  lastRetrieved?: number;
}
export type BinaryFiles = Record<string, BinaryFile>;

/** The persisted subset of view/tool state (Excalidraw `appState`). */
export interface SceneAppState {
  viewBackgroundColor: string;
  gridSize: number | null;
  gridModeEnabled?: boolean;
  scrollX?: number;
  scrollY?: number;
  zoom?: { value: number };
  theme?: "light" | "dark";
  currentItemStrokeColor?: string;
  currentItemBackgroundColor?: string;
  currentItemFillStyle?: FillStyle;
  currentItemStrokeWidth?: number;
  currentItemStrokeStyle?: StrokeStyle;
  currentItemRoughness?: number;
  currentItemOpacity?: number;
  currentItemFontFamily?: number;
  currentItemFontSize?: number;
  currentItemTextAlign?: TextAlign;
  currentItemStartArrowhead?: Arrowhead | null;
  currentItemEndArrowhead?: Arrowhead | null;
  currentItemRoundness?: "round" | "sharp";
  currentItemArrowType?: ArrowType;
  /** BalauDeck: canvas pattern instead of square lines (isometric 30° guides or dots). */
  gridType?: "iso" | "dots";
}

/** A story step: a titled, highlighted part of the drawing. */
export interface StoryStep {
  id: string;
  title: string;
  body: string;
  /** Highlighted element ids (everything else is dimmed). */
  ids: string[];
  /** Camera for the step, if it was saved with one. */
  view?: Viewport;
  /** This step opens the request simulation. */
  sim?: boolean;
}

/** BalauDeck-only data stored next to the Excalidraw fields (ignored by excalidraw.com). */
export interface DocExtra {
  sim?: unknown;
  steps?: StoryStep[];
}

export interface SceneDoc {
  type: "excalidraw";
  version: number;
  source: string;
  elements: DrawElement[];
  appState: SceneAppState;
  files: BinaryFiles;
  balaudeck?: DocExtra;
}

export interface Viewport {
  scrollX: number;
  scrollY: number;
  zoom: number;
}

export type Tool =
  | "selection"
  | "hand"
  | "rectangle"
  | "diamond"
  | "database"
  | "ellipse"
  | "arrow"
  | "line"
  | "freedraw"
  | "text"
  | "image"
  | "eraser"
  | "frame"
  | "laser";

/** Style applied to newly created elements (the toolbar's "current item"). */
export interface ItemStyle {
  strokeColor: string;
  backgroundColor: string;
  fillStyle: FillStyle;
  strokeWidth: number;
  strokeStyle: StrokeStyle;
  roughness: number;
  opacity: number;
  fontFamily: number;
  fontSize: number;
  textAlign: TextAlign;
  startArrowhead: Arrowhead | null;
  endArrowhead: Arrowhead | null;
  roundness: "round" | "sharp";
  /** Lines/arrows: straight segments, a smooth curve, or right-angled (elbow). */
  arrowType: ArrowType;
}

export type ArrowType = "sharp" | "round" | "elbow";
