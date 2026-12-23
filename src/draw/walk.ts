// Step-by-step playback of a drawing: what is joined by arrows is walked
// through in order. Git diagrams go commit by commit, anything else (CI/CD, a
// hotfix, a data pipeline) stage by stage. What has not happened yet is dimmed.

import type { DrawEngine } from "./engine";
import type { DrawElement, LinearElement } from "./types";
import type { Point } from "./util";
import { darkCompensate, isoOf } from "./iso";
import { elementBounds } from "./geometry";
import { along } from "./simplay";
import type { GitMark } from "./gitLayout";

interface WalkEdge {
  id: string;
  from: string;
  to: string;
  /** Drawn from `to` to `from`. */
  reverse: boolean;
}
interface WalkNode {
  id: string;
  label: string;
  git?: GitMark;
}
export interface WalkStep {
  nodes: string[];
  edges: string[];
  text: string;
}
export interface Walk {
  /** Stays the same while the drawing is edited. */
  key: string;
  name: string;
  git: boolean;
  nodes: Map<string, WalkNode>;
  edges: Map<string, WalkEdge>;
  steps: WalkStep[];
}

const gitOf = (el?: DrawElement) => el?.customData?.git as GitMark | undefined;

/** Everything in the drawing that can be walked through, the biggest first. */
export function buildWalks(els: readonly DrawElement[]): Walk[] {
  const live = els.filter((e) => !e.isDeleted);
  const byId = new Map(live.map((e) => [e.id, e]));
  const groups = new Map<string, DrawElement[]>();
  for (const e of live) {
    const g = e.groupIds[0];
    if (g) groups.set(g, [...(groups.get(g) ?? []), e]);
  }
  // An arrow may end at an icon or at the label under it: both are the icon.
  const owner = (id: string) => {
    const el = byId.get(id);
    if (!el) return null;
    return (isoOf(el) ? el : (groups.get(el.groupIds[0] ?? "") ?? []).find((e) => isoOf(e))) ?? el;
  };
  const textOf = (el: DrawElement) => {
    const t = live.find((x) => x.type === "text" && x.containerId === el.id) ?? (groups.get(el.groupIds[0] ?? "") ?? []).find((x) => x.type === "text");
    return t?.type === "text" ? t.text.replace(/\s+/g, " ").trim() : "";
  };

  const nodes = new Map<string, WalkNode>();
  const edges: WalkEdge[] = [];
  for (const el of live) {
    if (el.type !== "arrow" && el.type !== "line") continue;
    const l = el as LinearElement;
    const a = l.startBinding && owner(l.startBinding.elementId),
      b = l.endBinding && owner(l.endBinding.elementId);
    if (!a || !b || a === b) continue;
    const reverse = !!l.startArrowhead && !l.endArrowhead;
    edges.push(reverse ? { id: l.id, from: b.id, to: a.id, reverse } : { id: l.id, from: a.id, to: b.id, reverse });
    for (const n of [a, b]) if (!nodes.has(n.id)) nodes.set(n.id, { id: n.id, label: textOf(n), git: gitOf(n) });
  }

  // Separate diagrams on one canvas are walked separately.
  const near = new Map<string, string[]>([...nodes.keys()].map((id) => [id, []]));
  for (const e of edges) {
    near.get(e.from)!.push(e.to);
    near.get(e.to)!.push(e.from);
  }
  const seen = new Set<string>();
  const out: Walk[] = [];
  for (const id of nodes.keys()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const part = [id];
    for (let i = 0; i < part.length; i++) for (const to of near.get(part[i])!) if (!seen.has(to)) (seen.add(to), part.push(to));
    const inPart = new Set(part);
    const mine = edges.filter((e) => inPart.has(e.from));
    if (mine.length < 2) continue;
    out.push(plan(part.map((p) => nodes.get(p)!), mine, (p) => elementBounds(byId.get(p)!)));
  }
  return out.sort((a, b) => b.nodes.size - a.nodes.size);
}

function plan(list: WalkNode[], edges: WalkEdge[], box: (id: string) => number[]): Walk {
  const git = list.every((n) => n.git);
  const nodes = new Map(list.map((n) => [n.id, n]));
  const middle = (id: string) => (box(id)[0] + box(id)[2]) / 2;
  const into = (id: string) => edges.filter((e) => e.to === id);
  let rounds: string[][];
  if (git) rounds = [...nodes.keys()].sort((a, b) => middle(a) - middle(b)).map((id) => [id]);
  else {
    // Arrows that lead back to an earlier stage (a loop) do not hold it up.
    const state = new Map<string, 1 | 2>();
    const back = new Set<string>();
    const visit = (id: string) => {
      state.set(id, 1);
      for (const e of edges) {
        if (e.from !== id) continue;
        const s = state.get(e.to);
        if (s === 1) back.add(e.id);
        else if (!s) visit(e.to);
      }
      state.set(id, 2);
    };
    const order = [...nodes.keys()].sort((a, b) => Math.sign(into(a).length) - Math.sign(into(b).length) || middle(a) - middle(b));
    for (const id of order) if (!state.has(id)) visit(id);
    const ahead = edges.filter((e) => !back.has(e.id));
    // Where one way out leads back (a failed test, then a fix) the other ways
    // wait for it: the loop is shown first, then what follows a pass.
    const holds = ahead.map((e) => ({ from: e.from, to: e.to }));
    const reach = (id: string) => {
      const all = new Set([id]);
      for (const x of all) for (const e of holds) if (e.from === x) all.add(e.to);
      return all;
    };
    for (const loop of edges.filter((e) => back.has(e.id))) {
      const inside = [...reach(loop.to)].filter((x) => reach(x).has(loop.from));
      for (const e of ahead) if (inside.includes(e.from) && !reach(e.to).has(loop.from)) holds.push({ from: loop.from, to: e.to });
    }
    const level = new Map<string, number>();
    const depth = (id: string): number => {
      const old = level.get(id);
      if (old !== undefined) return old;
      const d = Math.max(-1, ...holds.filter((e) => e.to === id).map((e) => depth(e.from))) + 1;
      level.set(id, d);
      return d;
    };
    for (const id of nodes.keys()) depth(id);
    // Something nothing leads to (a vault, a schedule) comes in just before it is needed.
    for (const id of nodes.keys()) {
      if (ahead.some((e) => e.to === id)) continue;
      const next = ahead.filter((e) => e.from === id).map((e) => level.get(e.to)!);
      if (next.length) level.set(id, Math.max(0, Math.min(...next) - 1));
    }
    rounds = [];
    for (const [id, d] of level) (rounds[d] ??= []).push(id);
    rounds = rounds.filter((r) => r?.length);
  }
  const at = new Map(rounds.flatMap((r, i) => r.map((id) => [id, i] as const)));
  const name = (id: string) => nodes.get(id)!.label || "Unnamed";
  const steps = rounds.map((r, i): WalkStep => {
    // An arrow plays when its later end is reached (a loop back: when it starts).
    const now = edges.filter((e) => Math.max(at.get(e.from)!, at.get(e.to)!) === i);
    if (git) return { nodes: r, edges: now.map((e) => e.id), text: gitText(nodes.get(r[0])!, now.map((e) => nodes.get(e.from)!)) };
    if (r.every((id) => !nodes.get(id)!.label)) return { nodes: r, edges: now.map((e) => e.id), text: `Step ${i + 1}` };
    const from = [...new Set(now.map((e) => e.from))];
    const to = [...new Set([...now.map((e) => e.to), ...r])];
    return { nodes: r, edges: now.map((e) => e.id), text: from.length ? `${from.map(name).join(", ")} → ${to.filter((t) => !from.includes(t)).map(name).join(", ") || to.map(name).join(", ")}` : `Start: ${r.map(name).join(", ")}` };
  });
  const branches = [...new Set(list.map((n) => n.git?.branch))];
  return {
    key: [...nodes.keys()][0],
    name: git ? `Git: ${branches.slice(0, 3).join(", ")}${branches.length > 3 ? "…" : ""}` : `${name(rounds[0][0])} → ${name(rounds[rounds.length - 1][0])}`,
    git,
    nodes,
    edges: new Map(edges.map((e) => [e.id, e])),
    steps,
  };
}

function gitText(n: WalkNode, parents: WalkNode[]): string {
  const g = n.git!;
  const other = [...new Set(parents.map((p) => p.git!.branch).filter((b) => b !== g.branch))];
  const extra = [g.tag, g.label].filter(Boolean).join(", ");
  const tail = extra ? ` (${extra})` : "";
  if (!parents.length) return `${g.branch} starts${tail}`;
  if (g.start) return `${g.branch} branches off ${other[0] ?? g.branch}${tail}`;
  if (other.length) return `${other.join(", ")} merged into ${g.branch}${tail}`;
  return `New commit on ${g.branch}${tail}`;
}

export interface BranchState {
  branch: string;
  /** Newest version tag made on the branch. */
  tag?: string;
  /** Commits the first branch (main) does not have yet. */
  ahead: number;
  /** Commits on the first branch this one does not have. */
  behind: number;
}

/** Where every branch stands after step `i`. */
export function branchStates(w: Walk, i: number): BranchState[] {
  if (!w.git) return [];
  const done = w.steps.slice(0, i + 1).flatMap((s) => s.nodes);
  const tip = new Map<string, string>();
  const tag = new Map<string, string>();
  for (const id of done) {
    const g = w.nodes.get(id)!.git!;
    tip.set(g.branch, id);
    if (g.tag && /\d/.test(g.tag)) tag.set(g.branch, g.tag);
  }
  const history = (id: string) => {
    const all = new Set([id]);
    for (const x of all) for (const e of w.edges.values()) if (e.to === x) all.add(e.from);
    return all;
  };
  const main = w.nodes.get(w.steps[0].nodes[0])!.git!.branch;
  const base = history(tip.get(main)!);
  return [...tip].map(([branch, id]) => {
    const own = history(id);
    return { branch, tag: tag.get(branch), ahead: [...own].filter((x) => !base.has(x)).length, behind: [...base].filter((x) => !own.has(x)).length };
  });
}

/** Share of a step spent moving; the rest is time to read. */
const MOVE = 0.6;
export const STEP_MS = 1500;

export class WalkPlayer {
  /** Position in steps: 2.3 = 30% into the third step. */
  private pos = 0;
  private last = 0;
  private shown = "";
  playing = false;
  speed = 1;
  onChange: () => void = () => {};

  constructor(
    private eng: DrawEngine,
    public walk: Walk,
  ) {}

  /** Step being shown. */
  get step() {
    return Math.min(this.walk.steps.length - 1, Math.floor(this.pos));
  }
  get finished() {
    return this.pos >= this.walk.steps.length;
  }
  /** The drawing was edited. */
  setWalk(w: Walk) {
    this.walk = w;
    this.pos = Math.min(this.pos, w.steps.length);
    this.focus(true);
  }
  play() {
    if (this.finished) this.pos = 0;
    this.playing = true;
    this.last = 0;
    this.focus(true);
    this.eng.setAnim(this.paint);
    this.onChange();
  }
  pause() {
    this.playing = false;
    this.onChange();
  }
  /** Show a step as it is once finished, and stay there. */
  goTo(i: number) {
    this.playing = false;
    this.pos = Math.max(0, Math.min(this.walk.steps.length - 1, i)) + MOVE + 0.01;
    this.focus(true);
    this.eng.setAnim(this.paint);
    this.onChange();
  }
  /** Show an exact moment, in steps (2.3 = 30% into the third), without playing; for exports. */
  seek(pos: number) {
    this.playing = false;
    this.pos = Math.max(0, Math.min(this.walk.steps.length, pos));
    this.focus();
    this.eng.setAnim(this.paint);
  }
  stop() {
    this.playing = false;
    this.eng.setAnim(null);
    this.eng.setFocus(null);
  }

  private get arrived() {
    return this.step === 0 || this.pos - this.step >= MOVE;
  }

  /** Dim what has not happened yet. */
  private focus(force = false) {
    const i = this.step;
    const key = this.finished ? "end" : `${i}${this.arrived}`;
    if (key === this.shown && !force) return;
    this.shown = key;
    if (this.finished) return this.eng.setFocus(null);
    const hide = new Set<string>();
    this.walk.steps.forEach((s, k) => {
      if (k > i) s.edges.forEach((e) => hide.add(e));
      if (k > i || (k === i && !this.arrived)) s.nodes.forEach((n) => hide.add(n));
    });
    const groups = new Set([...hide].flatMap((id) => this.eng.get(id)?.groupIds.slice(0, 1) ?? []));
    const show = this.eng.els.filter((e) => {
      const of = e.customData?.gitOf as string | undefined;
      return !(hide.has(e.id) || groups.has(e.groupIds[0]) || (of && hide.has(of)) || (e.type === "text" && e.containerId && hide.has(e.containerId)));
    });
    this.eng.setFocus(new Set(show.map((e) => e.id)));
  }

  private paint = (ctx: CanvasRenderingContext2D, wall: number): boolean => {
    const was = this.step;
    // A hidden window makes one long frame: do not jump ahead for it.
    if (this.playing && this.last) this.pos += (Math.min(100, wall - this.last) * this.speed) / STEP_MS;
    this.last = wall;
    this.focus();
    if (this.finished) {
      this.playing = false;
      this.onChange();
      return false;
    }
    if (this.step !== was) this.onChange();
    const eng = this.eng;
    const step = this.walk.steps[this.step];
    const col = (c: string) => (eng.isDark ? darkCompensate(c) : c);
    const z = Math.max(0.6, Math.min(1.4, eng.vp.zoom));
    const k = (this.pos - this.step) / MOVE;
    if (!this.arrived)
      for (const id of step.edges) {
        const e = this.walk.edges.get(id)!;
        const raw = eng.linePath(id);
        if (!raw) continue;
        const ease = k < 0.5 ? 2 * k * k : 1 - (2 - 2 * k) ** 2 / 2;
        const p: Point = along(e.reverse ? [...raw].reverse() : raw, ease);
        const [x, y] = eng.toScreen(p[0], p[1]);
        ctx.fillStyle = col("#7950f2");
        ctx.strokeStyle = col("#ffffff");
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(x, y, 8 * z, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    else
      for (const id of step.nodes) {
        const el = eng.get(id);
        if (!el) continue;
        const b = elementBounds(el);
        const [x0, y0] = eng.toScreen(b[0], b[1]),
          [x1, y1] = eng.toScreen(b[2], b[3]);
        ctx.strokeStyle = col("#7950f2");
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.ellipse((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2 + 7, (y1 - y0) / 2 + 7, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    return true;
  };
}
