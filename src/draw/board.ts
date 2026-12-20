// "Board" diagrams: architecture / design-review style. Groups become columns
// (tiers), nodes become cards (icon + title + subtitle) coloured by change
// status, and edges are labelled right-angle arrows. Everything is plain
// Excalidraw elements: a card is a rectangle grouped with its texts and icon.

import type { BinaryFiles, DrawElement, ItemStyle, LinearElement, ShapeElement, TextElement } from "./types";
import type { Graph, GraphNode } from "./ai";
import { flowData } from "./themes";
import { layoutBoundText, newFrame, newImage, newLinear, newShape, newText } from "./scene";
import { glueLinear } from "./binding";
import { measureText } from "./fonts";
import { randomId } from "./util";

export type NodeStatus = "new" | "changed" | "retired" | "unchanged";

const STATUS: Record<NodeStatus, { stroke: string; fill: string; sub: string; label: string }> = {
  new: { stroke: "#40c057", fill: "#ebfbee", sub: "#2f9e44", label: "New" },
  changed: { stroke: "#fab005", fill: "#fff9db", sub: "#e67700", label: "Changed" },
  retired: { stroke: "#fa5252", fill: "#fff5f5", sub: "#e03131", label: "Retired" },
  unchanged: { stroke: "#ced4da", fill: "#ffffff", sub: "#868e96", label: "Unchanged" },
};

/** Card colours for nodes without a status (AI "color"). */
const TINTS: Record<string, { stroke: string; fill: string; sub: string }> = {
  red: { stroke: "#fa5252", fill: "#fff5f5", sub: "#e03131" },
  green: { stroke: "#40c057", fill: "#ebfbee", sub: "#2f9e44" },
  blue: { stroke: "#4dabf7", fill: "#e7f5ff", sub: "#1971c2" },
  yellow: { stroke: "#fab005", fill: "#fff9db", sub: "#e67700" },
  orange: { stroke: "#ff922b", fill: "#fff4e6", sub: "#e8590c" },
  purple: { stroke: "#9775fa", fill: "#f3f0ff", sub: "#6741d9" },
  gray: { stroke: "#ced4da", fill: "#ffffff", sub: "#868e96" },
};

/** Column tints (light background, soft border). */
const COLUMN: Record<string, { stroke: string; fill: string }> = {
  red: { stroke: "#ffa8a8", fill: "#fff5f5" },
  green: { stroke: "#8ce99a", fill: "#ebfbee" },
  blue: { stroke: "#a5d8ff", fill: "#e7f5ff" },
  yellow: { stroke: "#ffe066", fill: "#fff9db" },
  orange: { stroke: "#ffc078", fill: "#fff4e6" },
  purple: { stroke: "#d0bfff", fill: "#f3f0ff" },
  gray: { stroke: "#adb5bd", fill: "#e9ecef" },
};

// Simple line icons, 24×24, drawn with the card's status colour.
const ICONS: Record<string, string> = {
  user: `<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/>`,
  users: `<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.5 3-5.5 6.5-5.5s6.5 2 6.5 5.5"/><path d="M15.5 4.8a3.5 3.5 0 0 1 0 6.4M18 14.8c2.2.7 3.5 2.4 3.5 5.2"/>`,
  server: `<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>`,
  database: `<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>`,
  cloud: `<path d="M7 19h10.5a4.5 4.5 0 0 0 .4-9A6.5 6.5 0 0 0 5.5 9.8 4.6 4.6 0 0 0 7 19z"/>`,
  gateway: `<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 12h10M13 8l4 4-4 4"/>`,
  api: `<path d="M8 4C6 4 5 5 5 7v2c0 1.2-.8 3-2 3 1.2 0 2 1.8 2 3v2c0 2 1 3 3 3M16 4c2 0 3 1 3 3v2c0 1.2.8 3 2 3-1.2 0-2 1.8-2 3v2c0 2-1 3-3 3"/>`,
  queue: `<rect x="2.5" y="7" width="19" height="10" rx="1.5"/><path d="M7.5 7v10M12 7v10M16.5 7v10"/>`,
  storage: `<path d="M4 7h16l-1.6 12.2a2 2 0 0 1-2 1.8H7.6a2 2 0 0 1-2-1.8z"/><ellipse cx="12" cy="7" rx="8" ry="2.5"/>`,
  logs: `<path d="M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01"/>`,
  document: `<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>`,
  globe: `<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>`,
  lock: `<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>`,
  shield: `<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>`,
  key: `<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3"/>`,
  mail: `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>`,
  mobile: `<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18h2"/>`,
  browser: `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M6 6.5h.01M8.5 6.5h.01"/>`,
  chart: `<path d="M4 20V11M10 20V5M16 20v-7M3 20h18"/>`,
  search: `<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>`,
  settings: `<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>`,
  bolt: `<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>`,
  code: `<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/>`,
  box: `<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>`,
  bell: `<path d="M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/>`,
  payment: `<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M2.5 10h19M6 14.5h4"/>`,
  building: `<rect x="5" y="3" width="14" height="18" rx="1"/><path d="M9 7h1M14 7h1M9 11h1M14 11h1M9 15h1M14 15h1M10.5 21v-3h3v3"/>`,
  printer: `<path d="M6 9V3h12v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M7 14h10v7H7z"/>`,
  clock: `<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`,
  check: `<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>`,
  cpu: `<rect x="6" y="6" width="12" height="12" rx="1.5"/><path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5"/>`,
  ai: `<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/>`,
  network: `<circle cx="12" cy="5" r="2.2"/><circle cx="5" cy="19" r="2.2"/><circle cx="19" cy="19" r="2.2"/><path d="M12 7.2V12M12 12l-5.4 5.4M12 12l5.4 5.4"/>`,
  cart: `<path d="M3 4h2.5l2.2 11h11l2-8H6.4"/><circle cx="9" cy="19.5" r="1.5"/><circle cx="17" cy="19.5" r="1.5"/>`,
  calendar: `<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>`,
  folder: `<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>`,
  health: `<path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.3 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"/><path d="M8 12h2.5l1-2 2 4 1-2H16"/>`,
  docker: `<rect x="3" y="11" width="5" height="4.5"/><rect x="9.5" y="11" width="5" height="4.5"/><rect x="16" y="11" width="5" height="4.5"/><rect x="9.5" y="5.5" width="5" height="4.5"/><path d="M2 17.5c2 2.5 5 3.5 9 3.5 5 0 9-2 11-6"/>`,
  helm: `<path d="M12 2.5l7.4 3.6 1.8 8-5.1 6.4H7.9l-5.1-6.4 1.8-8z"/><circle cx="12" cy="12" r="3.5"/><path d="M12 5.5v3M12 15.5v3M6 10l3 1M18 10l-3 1M8 17l2.2-2.5M16 17l-2.2-2.5"/>`,
  terminal: `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12.5 15H17"/>`,
};

export const ICON_NAMES = Object.keys(ICONS);

export function iconFile(name: string, color: string) {
  const body = ICONS[name];
  if (!body) return null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const id = `icon-${name}-${color.replace("#", "")}`;
  return { id, dataURL: `data:image/svg+xml;base64,${btoa(svg)}`, mimeType: "image/svg+xml", created: Date.now() };
}

const FONT = 6; // "Normal" sans
const TITLE = 15;
const SUB = 12;
const CARD_H = 64;
const ROW_GAP = 52;
const COL_GAP = 96;
const PAD_X = 22;
const PAD_TOP = 22;
const ICON = 22;

function colours(n: GraphNode) {
  if (n.status) return STATUS[n.status];
  return TINTS[(n.color ?? "").toLowerCase().replace("grey", "gray")] ?? TINTS.gray;
}

export function boardToElements(g: Graph, style: ItemStyle): { elements: DrawElement[]; files: BinaryFiles } {
  const base: ItemStyle = { ...style, roughness: 0, fontFamily: FONT, strokeWidth: 1, strokeStyle: "solid", fillStyle: "solid", opacity: 100 };
  const files: BinaryFiles = {};

  // Columns: groups in order of first use (ungrouped nodes form their own).
  const colKeys: string[] = [];
  for (const n of g.nodes) if (!colKeys.includes(n.group ?? "")) colKeys.push(n.group ?? "");
  const colOf = new Map(g.nodes.map((n) => [n.id, colKeys.indexOf(n.group ?? "")]));

  // Card widths: widest text in the column decides.
  const need = (n: GraphNode) => {
    const t = measureText(n.label, TITLE, FONT, 1.25).width;
    const s = n.sub ? measureText(n.sub, SUB, FONT, 1.25).width : 0;
    return Math.ceil(14 + ICON + 12 + Math.max(t, s) + 16);
  };
  const colW = colKeys.map((_, k) => Math.max(200, Math.min(320, ...g.nodes.filter((n) => colOf.get(n.id) === k).map(need))));

  // Rows: explicit "row" wins; otherwise sit level with connected nodes.
  const rowOf = new Map<string, number>();
  const taken = colKeys.map(() => new Set<number>());
  const nbrs = (id: string) => g.edges.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : []));
  for (let k = 0; k < colKeys.length; k++) {
    const members = g.nodes.filter((n) => colOf.get(n.id) === k);
    for (const n of members) if (n.row !== undefined && !taken[k].has(n.row)) (rowOf.set(n.id, n.row), taken[k].add(n.row));
    for (const n of members) {
      if (rowOf.has(n.id)) continue;
      const placed = nbrs(n.id).filter((m) => rowOf.has(m) && colOf.get(m) !== k).map((m) => rowOf.get(m)!);
      let want = placed.length ? Math.round(placed.reduce((a, b) => a + b, 0) / placed.length) : 0;
      if (!placed.length) while (taken[k].has(want)) want++;
      let r = want;
      for (let d = 0; d < 200; d++) {
        const c = [want + d, want - d].find((x) => x >= 0 && !taken[k].has(x));
        if (c !== undefined) {
          r = c;
          break;
        }
      }
      rowOf.set(n.id, r);
      taken[k].add(r);
    }
  }
  const rows = Math.max(1, ...[...rowOf.values()].map((r) => r + 1));

  const colX: number[] = [];
  let x = 0;
  for (const w of colW) {
    colX.push(x + PAD_X);
    x += w + PAD_X * 2 + COL_GAP;
  }
  const top = 0;
  const cardY = (r: number) => top + PAD_TOP + r * (CARD_H + ROW_GAP);
  const colH = PAD_TOP * 2 + rows * CARD_H + (rows - 1) * ROW_GAP;

  const frames: DrawElement[] = [];
  const frameOf: string[] = [];
  colKeys.forEach((key, k) => {
    const gr = g.groups.find((x) => x.id === key);
    if (!gr) return void (frameOf[k] = "");
    const tint = COLUMN[(gr.color ?? "gray").toLowerCase().replace("grey", "gray")] ?? COLUMN.gray;
    const f = {
      ...newFrame(colX[k] - PAD_X, top, gr.label),
      width: colW[k] + PAD_X * 2,
      height: colH,
      strokeColor: tint.stroke,
      backgroundColor: tint.fill,
      strokeStyle: "solid" as const,
    };
    frames.push(f);
    frameOf[k] = f.id;
  });

  const cards = new Map<string, ShapeElement>();
  const parts: DrawElement[] = [];
  for (const n of g.nodes) {
    const k = colOf.get(n.id)!;
    const c = colours(n);
    const w = colW[k];
    const cx0 = colX[k],
      cy0 = cardY(rowOf.get(n.id)!);
    const fid = frameOf[k] || null;
    const gid = randomId();
    const card: ShapeElement = {
      ...newShape("rectangle", cx0, cy0, {
        ...base,
        strokeColor: c.stroke,
        backgroundColor: c.fill,
        strokeStyle: n.status === "retired" ? "dashed" : "solid",
        strokeWidth: 2,
        roundness: "round",
      }),
      width: w,
      height: CARD_H,
      groupIds: [gid],
      frameId: fid,
    };
    cards.set(n.id, card);
    parts.push(card);
    const icon = n.icon ? iconFile(n.icon, c.sub === "#868e96" ? "#495057" : c.sub) : null;
    const textLeft = icon ? cx0 + 14 + ICON + 10 : cx0 + 12;
    const textMid = (textLeft + cx0 + w - 12) / 2;
    if (icon) {
      files[icon.id] = icon;
      parts.push({ ...newImage(cx0 + 14, cy0 + (CARD_H - ICON) / 2, ICON, ICON, icon.id, base), groupIds: [gid], frameId: fid });
    }
    const title = newText(0, 0, n.label, { ...base, fontSize: TITLE, strokeColor: "#1e1e1e", textAlign: "center" });
    const sub = n.sub ? newText(0, 0, n.sub, { ...base, fontSize: SUB, strokeColor: c.sub, textAlign: "center" }) : null;
    const blockH = title.height + (sub ? sub.height + 2 : 0);
    const ty = cy0 + (CARD_H - blockH) / 2;
    parts.push({ ...title, x: textMid - title.width / 2, y: ty, groupIds: [gid], frameId: fid });
    if (sub) parts.push({ ...sub, x: textMid - sub.width / 2, y: ty + title.height + 2, groupIds: [gid], frameId: fid });
  }

  // Spread several arrows leaving / entering one side of a card.
  type Side = "l" | "r" | "t" | "b";
  const ends: { node: string; side: Side; other: string; set: (p: [number, number]) => void }[] = [];
  const fixed = new Map<string, { s: [number, number]; e: [number, number] }>();
  g.edges.forEach((e, i) => {
    const ca = colOf.get(e.from)!,
      cb = colOf.get(e.to)!;
    const ra = rowOf.get(e.from)!,
      rb = rowOf.get(e.to)!;
    let ss: Side, es: Side;
    if (ca < cb) (ss = "r"), (es = "l");
    else if (ca > cb) (ss = "l"), (es = "r");
    else if (Math.abs(rb - ra) > 1) (ss = "r"), (es = "r"); // loop round the side, not through cards
    else if (rb > ra) (ss = "b"), (es = "t");
    else (ss = "t"), (es = "b");
    const rec = { s: [0.5, 0.5] as [number, number], e: [0.5, 0.5] as [number, number] };
    fixed.set(String(i), rec);
    ends.push({ node: e.from, side: ss, other: e.to, set: (p) => (rec.s = p) });
    ends.push({ node: e.to, side: es, other: e.from, set: (p) => (rec.e = p) });
  });
  const bySide = new Map<string, typeof ends>();
  for (const en of ends) {
    const key = `${en.node}|${en.side}`;
    bySide.set(key, [...(bySide.get(key) ?? []), en]);
  }
  for (const list of bySide.values()) {
    const vertical = list[0].side === "l" || list[0].side === "r";
    list.sort((a, b) => (vertical ? rowOf.get(a.other)! - rowOf.get(b.other)! : colOf.get(a.other)! - colOf.get(b.other)!));
    list.forEach((en, i) => {
      const t = (i + 1) / (list.length + 1);
      const p: [number, number] = en.side === "l" ? [0, t] : en.side === "r" ? [1, t] : en.side === "t" ? [t, 0] : [t, 1];
      en.set(p);
    });
  }

  const get = (id: string) => [...cards.values()].find((c) => c.id === id);
  const arrows: DrawElement[] = [];
  g.edges.forEach((e, i) => {
    const a = cards.get(e.from)!,
      b = cards.get(e.to)!;
    const f = fixed.get(String(i))!;
    const sx = a.x + f.s[0] * a.width,
      sy = a.y + f.s[1] * a.height;
    let arrow: LinearElement = {
      ...newLinear("arrow", sx, sy, { ...base, strokeColor: "#868e96", strokeWidth: 1, strokeStyle: e.dashed ? "dashed" : "solid", arrowType: "elbow" }),
      points: [
        [0, 0],
        [b.x + f.e[0] * b.width - sx, b.y + f.e[1] * b.height - sy],
      ],
      startBinding: { elementId: a.id, focus: 0, gap: 4, fixedPoint: f.s },
      endBinding: { elementId: b.id, focus: 0, gap: 4, fixedPoint: f.e },
      startArrowhead: null,
      endArrowhead: "arrow",
      ...flowData(e),
    };
    arrow = glueLinear(arrow, get) ?? arrow;
    a.boundElements = [...(a.boundElements ?? []), { id: arrow.id, type: "arrow" }];
    b.boundElements = [...(b.boundElements ?? []), { id: arrow.id, type: "arrow" }];
    if (e.label) {
      const t: TextElement = newText(0, 0, e.label, { ...base, fontSize: 13, strokeColor: "#495057", textAlign: "center" }, arrow.id);
      arrow = { ...arrow, boundElements: [{ id: t.id, type: "text" }] };
      const laid = layoutBoundText(arrow, t);
      arrows.push(laid.container, laid.text);
    } else arrows.push(arrow);
  });

  // Header: title + subtitle on the left, status legend on the right.
  const header: DrawElement[] = [];
  const right = x - COL_GAP;
  let headBottom = top - 40;
  const counts = (Object.keys(STATUS) as NodeStatus[]).map((s) => [s, g.nodes.filter((n) => n.status === s).length] as const).filter(([, c]) => c > 0);
  if (counts.length) {
    const gid = randomId();
    const CW = 118,
      CH = 30,
      GAP = 8;
    let lx = right - counts.length * (CW + GAP) + GAP;
    const ly = top - 40 - CH;
    for (const [s, c] of counts) {
      const st = STATUS[s];
      const chip = {
        ...newShape("rectangle", lx, ly, { ...base, strokeColor: st.stroke, backgroundColor: st.fill, strokeStyle: s === "retired" ? "dashed" : "solid", roundness: "round" }),
        width: CW,
        height: CH,
        groupIds: [gid],
      };
      const t = newText(0, 0, `${st.label} · ${c}`, { ...base, fontSize: 13, strokeColor: "#343a40", textAlign: "center" }, chip.id);
      const laid = layoutBoundText({ ...chip, boundElements: [{ id: t.id, type: "text" }] }, t);
      header.push(laid.container, { ...laid.text, groupIds: [gid] });
      lx += CW + GAP;
    }
    headBottom = ly;
  }
  if (g.title) {
    const sub = g.subtitle ? newText(0, 0, g.subtitle, { ...base, fontSize: 16, strokeColor: "#868e96", textAlign: "left" }) : null;
    const t = newText(0, 0, g.title, { ...base, fontSize: 28, strokeColor: "#1e1e1e", textAlign: "left" });
    const bottom = Math.min(headBottom + 30, top - 40);
    if (sub) header.push({ ...sub, x: 0, y: bottom - sub.height });
    header.push({ ...t, x: 0, y: bottom - (sub ? sub.height + 6 : 0) - t.height });
  }

  return { elements: [...frames, ...arrows, ...parts, ...header], files };
}
