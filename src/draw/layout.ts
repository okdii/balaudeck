// Layered graph layout shared by the AI diagram builders.

import type { Graph, GraphEdge } from "./ai";

/** Layered layout: rank by longest path, order within a rank by neighbours. */
export function layout(g: Graph, size: Map<string, { w: number; h: number }>) {
  const idx = new Map(g.nodes.map((n, i) => [n.id, i]));
  const rank = new Map(g.nodes.map((n) => [n.id, 0]));
  // Drop back edges (loops like "error → retry") before ranking, found by DFS
  // in declaration order, so a cycle can't push nodes ever further down.
  const out = new Map<string, GraphEdge[]>(g.nodes.map((n) => [n.id, []]));
  for (const e of g.edges) out.get(e.from)!.push(e);
  const state = new Map<string, 1 | 2>();
  const back = new Set<GraphEdge>();
  const dfs = (id: string) => {
    state.set(id, 1);
    for (const e of out.get(id)!) {
      const st = state.get(e.to);
      if (st === 1) back.add(e);
      else if (!st) dfs(e.to);
    }
    state.set(id, 2);
  };
  for (const n of g.nodes) if (!state.has(n.id)) dfs(n.id);
  const forward = g.edges.filter((e) => !back.has(e));
  // Longest-path ranking over the now-acyclic graph.
  for (let pass = 0; pass < g.nodes.length; pass++) {
    let changed = false;
    for (const e of forward) {
      const r = rank.get(e.from)! + 1;
      if (r > rank.get(e.to)! && r < g.nodes.length) {
        rank.set(e.to, r);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const ranks: string[][] = [];
  for (const n of g.nodes) (ranks[rank.get(n.id)!] ??= []).push(n.id);
  const layers = ranks.filter(Boolean);
  // Groups become lanes along the cross axis, so their boxes never overlap.
  const laneKeys: string[] = [];
  for (const n of g.nodes) if (!laneKeys.includes(n.group ?? "")) laneKeys.push(n.group ?? "");
  const laneOf = new Map(g.nodes.map((n) => [n.id, laneKeys.indexOf(n.group ?? "")]));
  const lane = (id: string) => laneOf.get(id)!;
  for (const l of layers) l.sort((a, b) => lane(a) - lane(b));
  // Two barycenter sweeps to reduce crossings.
  const pos = new Map<string, number>();
  const setPos = () => layers.forEach((l) => l.forEach((id, i) => pos.set(id, i)));
  setPos();
  for (let sweep = 0; sweep < 2; sweep++) {
    for (const l of layers.slice(1)) {
      const bary = (id: string) => {
        const ps = forward.filter((e) => e.to === id).map((e) => pos.get(e.from)!);
        return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : idx.get(id)!;
      };
      l.sort((a, b) => lane(a) - lane(b) || bary(a) - bary(b));
      setPos();
    }
  }
  const lr = g.direction === "LR";
  const RANK_GAP = lr ? 110 : 90;
  const NODE_GAP = lr ? 40 : 60;
  const at = new Map<string, { x: number; y: number }>();
  const crossOf = (id: string) => (lr ? size.get(id)!.h : size.get(id)!.w);
  const grouped = laneKeys.some(Boolean);
  const LANE_GAP = grouped ? 110 : NODE_GAP;
  // Each lane is as wide as its widest rank.
  const laneSpan = laneKeys.map((_, k) =>
    Math.max(
      0,
      ...layers.map((l) => {
        const ids = l.filter((id) => lane(id) === k);
        return ids.reduce((s, id) => s + crossOf(id), 0) + NODE_GAP * Math.max(0, ids.length - 1);
      }),
    ),
  );
  const total = laneSpan.reduce((s, w) => s + w, 0) + LANE_GAP * (laneKeys.length - 1);
  const laneStart: number[] = [];
  let acc = -total / 2;
  for (const w of laneSpan) {
    laneStart.push(acc);
    acc += w + LANE_GAP;
  }
  let main = 0;
  for (const l of layers) {
    const thick = Math.max(...l.map((id) => (lr ? size.get(id)!.w : size.get(id)!.h)));
    for (let k = 0; k < laneKeys.length; k++) {
      const ids = l.filter((id) => lane(id) === k);
      if (!ids.length) continue;
      const span = ids.reduce((s, id) => s + crossOf(id), 0) + NODE_GAP * (ids.length - 1);
      let cross = laneStart[k] + (laneSpan[k] - span) / 2;
      for (const id of ids) {
        const { w, h } = size.get(id)!;
        if (lr) at.set(id, { x: main + (thick - w) / 2, y: cross });
        else at.set(id, { x: cross, y: main + (thick - h) / 2 });
        cross += crossOf(id) + NODE_GAP;
      }
    }
    main += thick + RANK_GAP;
  }
  return at;
}

/** Where the line from a node's centre towards (tx, ty) leaves its outline. */
export function edgePoint(n: { type: string; x: number; y: number; width: number; height: number }, tx: number, ty: number, gap = 6): [number, number] {
  const cx = n.x + n.width / 2,
    cy = n.y + n.height / 2;
  const dx = tx - cx,
    dy = ty - cy;
  const a = n.width / 2,
    b = n.height / 2;
  let t: number;
  if (n.type === "ellipse") t = 1 / Math.hypot(dx / a, dy / b);
  else if (n.type === "diamond") t = 1 / (Math.abs(dx) / a + Math.abs(dy) / b);
  else t = Math.min(Math.abs(dx) ? a / Math.abs(dx) : Infinity, Math.abs(dy) ? b / Math.abs(dy) : Infinity);
  const len = Math.hypot(dx, dy) || 1;
  const k = t + gap / len;
  return [cx + dx * k, cy + dy * k];
}
