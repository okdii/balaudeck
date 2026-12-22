// Git branching diagrams: one horizontal lane per branch, commits as coloured
// circles in time order (left → right), tags above, captions below, smooth
// curves where a branch starts or is merged, and notes with an arrow pointing
// at a commit. Everything is plain editable whiteboard elements; the lines are
// bound to the circles so moving a commit drags its lines along.

import type { DrawElement, ItemStyle, LinearElement, ShapeElement, TextElement } from "./types";
import type { Point } from "./util";
import { newLinear, newShape, newText } from "./scene";
import { glueLinear } from "./binding";
import { wrapText } from "./fonts";

export type CommitKind = "commit" | "release" | "hotfix";

export interface GitBranch {
  id: string;
  label: string;
  /** Short description under the name ("The main branch"). */
  note?: string;
  color?: string;
}

export interface GitCommit {
  id: string;
  branch: string;
  tag?: string;
  /** Caption under the circle ("Hotfix commit"). */
  label?: string;
  kind: CommitKind;
  /** The commit this branch starts (or restarts) from. */
  from?: string;
  /** Commits merged into this one. */
  merge: string[];
}

export interface GitNote {
  commit: string;
  text: string;
}

export interface GitGraph {
  branches: GitBranch[];
  commits: GitCommit[];
  notes: GitNote[];
}

/** Kept on a commit's circle, for playing the history step by step. */
export interface GitMark {
  branch: string;
  tag?: string;
  label?: string;
  /** First commit of a branch, off another one. */
  start?: boolean;
}

/** Commit fills (Excalidraw's light palette). */
const FILLS: Record<string, string> = {
  blue: "#a5d8ff",
  green: "#b2f2bb",
  purple: "#d0bfff",
  yellow: "#ffec99",
  orange: "#ffd8a8",
  red: "#ffc9c9",
  teal: "#96f2d7",
  pink: "#fcc2d7",
  gray: "#e9ecef",
  grey: "#e9ecef",
};
const DEFAULT_BRANCH_COLORS = ["blue", "green", "purple", "yellow", "orange", "teal", "pink"];
const NOTE_GREEN = "#2f9e44";

const COL = 92; // horizontal distance between commits
const LANE = 96; // vertical distance between branches
const R = 19; // commit radius
const BEND = 64; // width of a branch / merge curve
const LABEL_W = 250; // room for the branch names on the left
const CODE_FONT = 3; // Cascadia

const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

/** Read the "git" part of a model reply; undefined if there's nothing usable. */
export function parseGit(o: Record<string, unknown>): GitGraph | undefined {
  const rawCommits = Array.isArray(o.commits) ? (o.commits as Record<string, unknown>[]) : [];
  const branches: GitBranch[] = [];
  const bseen = new Set<string>();
  const addBranch = (id: string, r: Record<string, unknown> = {}) => {
    if (!id || bseen.has(id) || branches.length >= 12) return;
    bseen.add(id);
    branches.push({ id, label: str(r.label, 60) ?? id, note: str(r.note, 80), color: str(r.color, 20)?.toLowerCase() });
  };
  for (const b of Array.isArray(o.branches) ? (o.branches as Record<string, unknown>[]) : []) addBranch(String(b?.id ?? b?.label ?? "").trim(), b ?? {});
  for (const c of rawCommits) addBranch(String(c?.branch ?? "").trim());

  const commits: GitCommit[] = [];
  const cseen = new Set<string>();
  for (const c of rawCommits) {
    if (!c || typeof c !== "object") continue;
    const branch = String(c.branch ?? "").trim();
    if (!bseen.has(branch)) continue;
    const id = String(c.id ?? "").trim() || `c${commits.length + 1}`;
    if (cseen.has(id)) continue;
    // Only earlier commits can be parents: keeps lines going left → right.
    const from = typeof c.from === "string" && cseen.has(c.from.trim()) ? c.from.trim() : undefined;
    const mergeRaw = Array.isArray(c.merge) ? c.merge : typeof c.merge === "string" ? [c.merge] : [];
    const merge = [...new Set(mergeRaw.map((m) => String(m).trim()).filter((m) => cseen.has(m)))];
    const kind: CommitKind = c.kind === "release" || c.kind === "hotfix" ? c.kind : "commit";
    cseen.add(id);
    commits.push({ id, branch, tag: str(c.tag, 40), label: str(c.label, 60), kind, from, merge });
    if (commits.length >= 80) break;
  }
  if (!commits.length) return undefined;
  const used = new Set(commits.map((c) => c.branch));
  const notes: GitNote[] = [];
  for (const n of Array.isArray(o.notes) ? (o.notes as Record<string, unknown>[]) : []) {
    const commit = String(n?.commit ?? "").trim();
    const text = str(n?.text, 300);
    if (cseen.has(commit) && text) notes.push({ commit, text });
    if (notes.length >= 12) break;
  }
  return { branches: branches.filter((b) => used.has(b.id)), commits, notes };
}

/** Smooth S-curve from a to b with the bend at the start (branch) or the end (merge). */
function curvePoints(a: Point, b: Point, bendAtEnd: boolean): Point[] {
  const w = b[0] - a[0],
    h = b[1] - a[1];
  const bend = Math.min(BEND, Math.max(24, w));
  const x0 = bendAtEnd ? w - bend : 0;
  const s: Point[] = [
    [x0, 0],
    [x0 + bend * 0.3, h * 0.06],
    [x0 + bend * 0.5, h * 0.5],
    [x0 + bend * 0.7, h * 0.94],
    [x0 + bend, h],
  ];
  // A long straight part right after the bend would pull the curve into a kink:
  // a point close to the bend keeps it round.
  const near: Point[] = w - bend > 40 ? [bendAtEnd ? [x0 - 20, 0] : [bend + 20, h]] : [];
  const pts: Point[] = bendAtEnd ? [[0, 0], ...near, ...s] : [...s, ...near, [w, h]];
  // Drop zero-length segments (bend as wide as the whole gap).
  return pts.filter((p, i) => i === 0 || Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) > 0.5);
}

export function gitToElements(g: GitGraph, style: ItemStyle, title?: string, subtitle?: string): DrawElement[] {
  const base: ItemStyle = { ...style, fillStyle: "solid", strokeStyle: "solid", opacity: 100, textAlign: "left" };
  const lineStyle: ItemStyle = { ...base, strokeWidth: Math.max(3, style.strokeWidth + 1), arrowType: "round", roundness: "round" };
  const laneY = new Map(g.branches.map((b, i) => [b.id, i * LANE]));
  const color = new Map(g.branches.map((b, i) => [b.id, FILLS[b.color ?? ""] ? b.color! : DEFAULT_BRANCH_COLORS[i % DEFAULT_BRANCH_COLORS.length]]));
  const small = Math.max(13, style.fontSize - 6);

  const mark = (c: GitCommit): GitMark => ({
    branch: g.branches.find((b) => b.id === c.branch)!.label,
    ...(c.tag ? { tag: c.tag } : {}),
    ...(c.label ? { label: c.label } : {}),
    ...(c.from ? { start: true } : {}),
  });

  // Circles.
  const circles = new Map<string, ShapeElement>();
  const center = new Map<string, Point>();
  g.commits.forEach((c, i) => {
    const cx = i * COL,
      cy = laneY.get(c.branch)!;
    const fill = c.kind === "hotfix" ? FILLS.red : c.kind === "release" ? FILLS.blue : FILLS[color.get(c.branch)!];
    circles.set(c.id, { ...newShape("ellipse", cx - R, cy - R, { ...base, backgroundColor: fill, strokeWidth: Math.max(2, style.strokeWidth) }), width: R * 2, height: R * 2, customData: { git: mark(c) } });
    center.set(c.id, [cx, cy]);
  });
  const get = (id: string) => [...circles.values()].find((s) => s.id === id);

  const lines: DrawElement[] = [];
  const connect = (fromId: string, toId: string, kind: "straight" | "branch" | "merge" | "lead", lead?: Point) => {
    const a = lead ?? center.get(fromId)!,
      b = center.get(toId)!;
    const pts: Point[] = kind === "straight" || kind === "lead" || a[1] === b[1] ? [[0, 0], [b[0] - a[0], b[1] - a[1]]] : curvePoints(a, b, kind === "merge");
    const xs = pts.map((p) => p[0]),
      ys = pts.map((p) => p[1]);
    const sc = kind === "lead" ? undefined : circles.get(fromId)!;
    const ec = circles.get(toId)!;
    let el: LinearElement = {
      ...newLinear("arrow", a[0], a[1], lineStyle),
      points: pts,
      width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys),
      startArrowhead: null,
      endArrowhead: null,
      ...(sc ? { startBinding: { elementId: sc.id, focus: 0, gap: 1 } } : {}),
      endBinding: { elementId: ec.id, focus: 0, gap: 1 },
    };
    el = glueLinear(el, get) ?? el;
    if (sc) sc.boundElements = [...(sc.boundElements ?? []), { id: el.id, type: "arrow" }];
    ec.boundElements = [...(ec.boundElements ?? []), { id: el.id, type: "arrow" }];
    lines.push(el);
  };

  const lastOn = new Map<string, string>();
  for (const c of g.commits) {
    const prev = lastOn.get(c.branch);
    // "from" (re)starts the branch off another commit, e.g. a new release branch cut from master.
    if (c.from) connect(c.from, c.id, "branch");
    else if (prev) connect(prev, c.id, "straight");
    else connect("", c.id, "lead", [-50, laneY.get(c.branch)!]);
    for (const m of c.merge) connect(m, c.id, "merge");
    lastOn.set(c.branch, c.id);
  }

  // Text: tags, captions, branch names.
  const texts: DrawElement[] = [];
  /** What is written at a commit belongs to it. */
  const of = (commit: string) => ({ customData: { gitOf: circles.get(commit)!.id } });
  const centered = (t: TextElement, commit: string, y: number) => texts.push({ ...t, x: center.get(commit)![0] - t.width / 2, y, ...of(commit) });
  for (const c of g.commits) {
    const cy = center.get(c.id)![1];
    if (c.tag) {
      const t = newText(0, 0, c.tag, { ...base, fontSize: small + 1 });
      centered(t, c.id, cy - R - 8 - t.height);
    }
    if (c.label) centered(newText(0, 0, c.label, { ...base, fontSize: small }), c.id, cy + R + 6);
  }
  for (const b of g.branches) {
    const y = laneY.get(b.id)!;
    const name = newText(0, 0, b.label, { ...base, fontFamily: CODE_FONT, fontSize: small + 2 });
    const note = b.note ? newText(0, 0, b.note, { ...base, fontSize: small, strokeColor: NOTE_GREEN }) : null;
    const h = name.height + (note ? note.height + 4 : 0);
    texts.push({ ...name, x: -LABEL_W, y: y - h / 2 });
    if (note) texts.push({ ...note, x: -LABEL_W, y: y - h / 2 + name.height + 4 });
  }

  // Notes under the diagram, each with an arrow up to its commit; rows so they don't overlap.
  const bottom = (g.branches.length - 1) * LANE + R + 40;
  const rowsRight: number[] = [];
  for (const n of g.notes) {
    const [cx, cy] = center.get(n.commit)!;
    const wrapped = wrapText(n.text, small, base.fontFamily, 220);
    const t = newText(0, 0, wrapped, { ...base, fontSize: small, textAlign: "center" });
    const x = cx - t.width / 2;
    let row = rowsRight.findIndex((r) => r + 16 < x);
    if (row < 0) row = rowsRight.length;
    rowsRight[row] = x + t.width;
    const ty = bottom + 30 + row * (t.height + 24);
    texts.push({ ...t, x, y: ty, ...of(n.commit) });
    // Stop under the caption, if the commit has one.
    const tip = cy + R + (g.commits.find((c) => c.id === n.commit)?.label ? 30 : 10);
    const arrow: LinearElement = {
      ...newLinear("arrow", cx, ty - 6, { ...base, strokeWidth: 1, arrowType: "sharp", roundness: "sharp" }),
      points: [
        [0, 0],
        [0, tip - (ty - 6)],
      ],
      width: 0,
      height: Math.abs(tip - (ty - 6)),
      startArrowhead: null,
      endArrowhead: "arrow",
      ...of(n.commit),
    };
    lines.push(arrow);
  }

  if (title) {
    const t = newText(0, 0, title, { ...base, fontSize: 28 });
    const sub = subtitle ? newText(0, 0, subtitle, { ...base, fontSize: 16, strokeColor: "#868e96" }) : null;
    const top = -R - 70 - (sub ? sub.height + 6 : 0) - t.height;
    texts.push({ ...t, x: -LABEL_W, y: top });
    if (sub) texts.push({ ...sub, x: -LABEL_W, y: top + t.height + 6 });
  }

  // Lines under the circles, text on top.
  return [...lines, ...circles.values(), ...texts];
}
