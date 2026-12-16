// Orthogonal routing for elbow arrows: a right-angled path between two
// points that goes round the boxes in its way. A* over the "interesting"
// coordinates (box edges, the two ends) with a penalty per bend, so routes
// stay short and simple.

import type { Point } from "./util";

/** [x0, y0, x1, y1] */
export type Box = [number, number, number, number];

/** Unit axis direction an end leaves (start) or is entered from (end): [±1,0] / [0,±1]. */
export type Dir = [number, number] | null;

export const ROUTE_PAD = 14;
const STUB = 32;
const BEND = 26;
const DIRS: [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const inside = (b: Box, x: number, y: number) => x > b[0] + 0.01 && x < b[2] - 0.01 && y > b[1] + 0.01 && y < b[3] - 0.01;

/** Does the axis-aligned segment a→b cut through the box's interior? */
function cuts(b: Box, a: Point, c: Point): boolean {
  if (Math.abs(a[1] - c[1]) < 0.01) {
    const y = a[1];
    if (!(y > b[1] + 0.01 && y < b[3] - 0.01)) return false;
    return Math.max(Math.min(a[0], c[0]), b[0]) < Math.min(Math.max(a[0], c[0]), b[2]) - 0.01;
  }
  const x = a[0];
  if (!(x > b[0] + 0.01 && x < b[2] - 0.01)) return false;
  return Math.max(Math.min(a[1], c[1]), b[1]) < Math.min(Math.max(a[1], c[1]), b[3]) - 0.01;
}

/** Drop repeated and collinear middle points. */
export function simplify(pts: Point[]): Point[] {
  const a: Point[] = [];
  for (const p of pts) if (!a.length || Math.hypot(p[0] - a[a.length - 1][0], p[1] - a[a.length - 1][1]) > 0.01) a.push(p);
  const out: Point[] = [];
  for (let i = 0; i < a.length; i++) {
    if (i > 0 && i < a.length - 1) {
      const [p, q, r] = [a[i - 1], a[i], a[i + 1]];
      const col = (Math.abs(p[0] - q[0]) < 0.01 && Math.abs(q[0] - r[0]) < 0.01) || (Math.abs(p[1] - q[1]) < 0.01 && Math.abs(q[1] - r[1]) < 0.01);
      if (col) continue;
    }
    out.push(a[i]);
  }
  return out;
}

class Heap {
  private k: number[] = [];
  private v: number[] = [];
  get size() {
    return this.k.length;
  }
  push(key: number, val: number) {
    const k = this.k,
      v = this.v;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = val;
  }
  pop(): number {
    const k = this.k,
      v = this.v;
    const top = v[0];
    const lk = k.pop()!,
      lv = v.pop()!;
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= k.length) break;
        if (c + 1 < k.length && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c];
        v[i] = v[c];
        i = c;
      }
      k[i] = lk;
      v[i] = lv;
    }
    return top;
  }
}

/**
 * Right-angled route from s to e avoiding `boxes` (already padded). sDir is the
 * direction the line leaves s, eDir the direction it points when it reaches e.
 * Returns null when no route exists.
 */
export function orthoRoute(s: Point, sDir: Dir, e: Point, eDir: Dir, boxes: Box[]): Point[] | null {
  const s1: Point = sDir ? [s[0] + sDir[0] * STUB, s[1] + sDir[1] * STUB] : s;
  const e1: Point = eDir ? [e[0] - eDir[0] * STUB, e[1] - eDir[1] * STUB] : e;
  // A box around either end (a container, overlapping shapes) can't be avoided: ignore it.
  const obs = boxes.filter((b) => !inside(b, s1[0], s1[1]) && !inside(b, e1[0], e1[1]));
  const xsSet = new Set<number>([s1[0], e1[0], (s1[0] + e1[0]) / 2]);
  const ysSet = new Set<number>([s1[1], e1[1], (s1[1] + e1[1]) / 2]);
  for (const b of obs) {
    xsSet.add(b[0]);
    xsSet.add(b[2]);
    ysSet.add(b[1]);
    ysSet.add(b[3]);
  }
  const xs = [...xsSet].sort((a, b) => a - b);
  const ys = [...ysSet].sort((a, b) => a - b);
  const W = xs.length,
    H = ys.length;
  if (W * H > 40000) return null;
  const blocked = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) if (obs.some((b) => inside(b, xs[i], ys[j]))) blocked[j * W + i] = 1;
  const si = xs.indexOf(s1[0]),
    sj = ys.indexOf(s1[1]),
    ei = xs.indexOf(e1[0]),
    ej = ys.indexOf(e1[1]);
  const start = sj * W + si,
    goal = ej * W + ei;
  const dirIdx = (d: Dir) => (d ? DIRS.findIndex(([x, y]) => x === d[0] && y === d[1]) : 4);
  const sd = dirIdx(sDir),
    ed = dirIdx(eDir);
  const N = W * H * 5;
  const cost = new Float64Array(N).fill(Infinity);
  const prev = new Int32Array(N).fill(-1);
  const heap = new Heap();
  const h = (n: number) => Math.abs(xs[n % W] - e1[0]) + Math.abs(ys[(n / W) | 0] - e1[1]);
  const st0 = start * 5 + sd;
  cost[st0] = 0;
  heap.push(h(start), st0);
  let end = -1;
  let endCost = Infinity;
  while (heap.size) {
    const st = heap.pop();
    const node = (st / 5) | 0,
      d = st % 5;
    const c = cost[st];
    if (c + h(node) >= endCost) break;
    if (node === goal) {
      // Arriving against the wanted entry direction costs a bend.
      const fin = c + (ed === 4 || d === ed ? 0 : BEND);
      if (fin < endCost) (endCost = fin), (end = st);
      continue;
    }
    const i = node % W,
      j = (node / W) | 0;
    for (let nd = 0; nd < 4; nd++) {
      if (d < 4 && DIRS[d][0] === -DIRS[nd][0] && DIRS[d][1] === -DIRS[nd][1]) continue;
      const ni = i + DIRS[nd][0],
        nj = j + DIRS[nd][1];
      if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
      const nn = nj * W + ni;
      if (blocked[nn]) continue;
      const a: Point = [xs[i], ys[j]],
        b: Point = [xs[ni], ys[nj]];
      if (obs.some((o) => cuts(o, a, b))) continue;
      const nc = c + Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]) + (d < 4 && d !== nd ? BEND : 0);
      const ns = nn * 5 + nd;
      if (nc < cost[ns]) {
        cost[ns] = nc;
        prev[ns] = st;
        heap.push(nc + h(nn), ns);
      }
    }
  }
  if (end < 0) return null;
  const path: Point[] = [];
  for (let st = end; st >= 0; st = prev[st]) {
    const n = (st / 5) | 0;
    path.push([xs[n % W], ys[(n / W) | 0]]);
  }
  path.reverse();
  return simplify([s, ...path, e]);
}
