// Request simulation over a drawing. Nodes are elements with a simulation
// role (isometric icons get one from their kind; any element can be given one
// in customData.sim); edges are arrows bound at both ends. Each request is a
// small process (generator) run by a discrete-event scheduler in virtual
// milliseconds, so worker pools and DB connections queue realistically. The
// result is a trace the canvas plays back slowly as moving envelopes.

import type { DrawElement, LinearElement } from "./types";
import { isoOf, type IsoKind } from "./iso";
import { k8sOf, podServing } from "./k8s";

export type SimRole = "client" | "dns" | "cdn" | "lb" | "app" | "cache" | "db" | "proxy" | "store" | "queue" | "worker" | "pass" | "k8snode" | "cp";

export const SIM_ROLES: { role: SimRole; label: string }[] = [
  { role: "client", label: "Client" },
  { role: "dns", label: "DNS" },
  { role: "cdn", label: "CDN / edge" },
  { role: "lb", label: "Load balancer" },
  { role: "pass", label: "Pass-through" },
  { role: "app", label: "App server" },
  { role: "cache", label: "Cache" },
  { role: "proxy", label: "DB proxy (read/write split)" },
  { role: "db", label: "Database" },
  { role: "store", label: "File / object storage" },
  { role: "queue", label: "Queue" },
  { role: "worker", label: "Background worker" },
  { role: "k8snode", label: "K8s worker node" },
  { role: "cp", label: "K8s control plane" },
];

export interface SimNodeCfg {
  role?: SimRole | "none";
  /** Processing time per visit (ms). */
  ms?: number;
  /** Concurrent slots (app workers, DB connections, background workers). */
  cap?: number;
  up?: boolean;
  /** Database: primary (takes writes) or replica (reads only); unset = worked out from the drawing. */
  db?: DbRole;
  /** DB proxy: percent of reads sent to replicas (default 100; 0 = no split). */
  reads?: number;
}
export type DbRole = "primary" | "replica";

export interface SimSettings {
  count: number;
  /** Requests are spread evenly over this window (ms); 0 = all at once. */
  spread: number;
  /** Cache hit rate, percent. */
  cacheHit: number;
  /** CDN hit rate (static content served at the edge), percent. */
  edgeHit: number;
  /** Share of requests that write (DB insert + background job), percent. */
  writes: number;
  workers: number;
  dbConns: number;
  /** Loop mode: requests per (simulated) second. */
  rate: number;
}

export const DEFAULT_SIM: SimSettings = { count: 30, spread: 300, cacheHit: 80, edgeHit: 0, writes: 10, workers: 16, dbConns: 10, rate: 50 };

export function restoreSim(raw: unknown): SimSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const n = (k: keyof SimSettings, lo: number, hi: number) => {
    const v = r[k];
    return typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : DEFAULT_SIM[k];
  };
  return {
    count: Math.round(n("count", 1, 500)),
    spread: n("spread", 0, 10000),
    cacheHit: n("cacheHit", 0, 100),
    edgeHit: n("edgeHit", 0, 100),
    writes: n("writes", 0, 100),
    workers: Math.round(n("workers", 1, 256)),
    dbConns: Math.round(n("dbConns", 1, 256)),
    rate: Math.round(n("rate", 1, 1000)),
  };
}

const KIND_ROLE: Record<IsoKind, SimRole> = {
  user: "client",
  laptop: "client",
  mobile: "client",
  dns: "dns",
  cdn: "cdn",
  lb: "lb",
  gateway: "lb",
  firewall: "pass",
  cloud: "pass",
  globe: "pass",
  server: "app",
  api: "app",
  cache: "cache",
  database: "db",
  storage: "store",
  objstore: "store",
  proxysql: "proxy",
  queue: "queue",
  worker: "worker",
  docker: "app",
  container: "app",
  pod: "app",
  k8snode: "app",
  ingress: "lb",
  svc: "lb",
  k8s: "pass",
  registry: "pass",
};

const DEFAULT_MS: Record<SimRole, number> = { client: 0, dns: 8, cdn: 2, lb: 1, pass: 1, app: 11, cache: 1, proxy: 1, db: 12, store: 6, queue: 1, worker: 15, k8snode: 0, cp: 0 };

export const simCfgOf = (el: DrawElement): SimNodeCfg => (el.customData?.sim as SimNodeCfg | undefined) ?? {};

export function roleOf(el: DrawElement): SimRole | null {
  const c = simCfgOf(el);
  if (c.role === "none") return null;
  if (c.role && SIM_ROLES.some((r) => r.role === c.role)) return c.role;
  const k = k8sOf(el)?.role;
  if (k === "node") return "k8snode";
  if (k === "cp") return "cp";
  const iso = isoOf(el);
  return iso ? KIND_ROLE[iso.kind] : null;
}

// ---------------------------------------------------------------- graph

export interface SimNode {
  id: string;
  role: SimRole;
  label: string;
  ms: number;
  cap: number;
  up: boolean;
  /** Databases: known primary / replica (undefined = nothing in the drawing says). */
  db?: DbRole;
  /** DB proxies: percent of reads sent to replicas. */
  reads?: number;
}

export interface SimEdge {
  to: string;
  arrow: string;
  /** The arrow is drawn from this node to `to` (else the other way). */
  forward: boolean;
}

export interface SimGraph {
  nodes: Map<string, SimNode>;
  adj: Map<string, SimEdge[]>;
}

export function buildGraph(els: readonly DrawElement[], s: SimSettings): SimGraph {
  const live = els.filter((e) => !e.isDeleted);
  const nodes = new Map<string, SimNode>();
  const owner = new Map<string, string>(); // any element id → its node id
  const texts = live.filter((e) => e.type === "text");
  const byId = new Map(live.map((e) => [e.id, e]));
  for (const el of live) {
    const role = roleOf(el);
    if (!role) continue;
    const cfg = simCfgOf(el);
    const gid = el.groupIds[el.groupIds.length - 1];
    const label =
      (texts.find((t) => t.type === "text" && (t.containerId === el.id || (gid && t.groupIds.includes(gid)))) as { text?: string } | undefined)?.text?.trim() ||
      SIM_ROLES.find((r) => r.role === role)!.label;
    const defCap = role === "app" ? s.workers : role === "db" ? s.dbConns : role === "worker" ? 2 : Infinity;
    const up = cfg.up !== false && podServing(el, (id) => byId.get(id));
    nodes.set(el.id, { id: el.id, role, label, ms: cfg.ms ?? DEFAULT_MS[role], cap: cfg.cap ?? defCap, up, ...(role === "db" ? { db: cfg.db } : {}), ...(role === "proxy" ? { reads: cfg.reads ?? 100 } : {}) });
    owner.set(el.id, el.id);
    if (gid) for (const m of live) if (m.groupIds.includes(gid) && !owner.has(m.id) && !roleOf(m)) owner.set(m.id, el.id);
  }
  const adj = new Map<string, SimEdge[]>([...nodes.keys()].map((k) => [k, []]));
  for (const el of live) {
    if (el.type !== "arrow" && el.type !== "line") continue;
    const a = el as LinearElement;
    const from = a.startBinding && owner.get(a.startBinding.elementId);
    const to = a.endBinding && owner.get(a.endBinding.elementId);
    if (!from || !to || from === to) continue;
    adj.get(from)!.push({ to, arrow: a.id, forward: true });
    adj.get(to)!.push({ to: from, arrow: a.id, forward: false });
  }
  // Replication arrows between databases say which is which: the source is the
  // primary, the target a replica. Failing that, their names.
  const into = new Set<string>(),
    outOf = new Set<string>(),
    peers = new Set<string>();
  for (const [id, es] of adj)
    for (const e of es) {
      if (!e.forward || nodes.get(id)!.role !== "db" || nodes.get(e.to)!.role !== "db") continue;
      outOf.add(id);
      into.add(e.to);
      // An arrow each way: multi-primary. (One arrow with two heads is not a
      // sign of that: isometric diagrams draw every solid link that way.)
      if (adj.get(e.to)!.some((x) => x.forward && x.to === id)) (peers.add(id), peers.add(e.to));
    }
  for (const n of nodes.values()) {
    if (n.role !== "db" || n.db) continue;
    if (peers.has(n.id)) n.db = "primary";
    else if (into.has(n.id)) n.db = "replica";
    else if (outOf.has(n.id)) n.db = "primary";
    else if (/replica|slave|standby|secondary|read[- ]?only|reader/i.test(n.label)) n.db = "replica";
    else if (/primary|master|writer/i.test(n.label)) n.db = "primary";
  }
  // Kubernetes Services reach their pods by label (no arrows), and the pods
  // use whatever the Service is wired to behind it (DB, cache, queue).
  for (const svc of live) {
    const d = k8sOf(svc);
    if (d?.role !== "svc" || !d.app || !nodes.has(svc.id)) continue;
    const backends = adj.get(svc.id)!.filter((e) => ["db", "proxy", "store", "cache", "queue"].includes(nodes.get(e.to)?.role ?? ""));
    for (const pod of live) {
      const p = k8sOf(pod);
      if (p?.role !== "pod" || p.app !== d.app || !nodes.has(pod.id)) continue;
      adj.get(svc.id)!.push({ to: pod.id, arrow: "", forward: true });
      adj.get(pod.id)!.push({ to: svc.id, arrow: "", forward: false });
      for (const b of backends) {
        adj.get(pod.id)!.push({ to: b.to, arrow: "", forward: true });
        adj.get(b.to)!.push({ to: pod.id, arrow: "", forward: false });
      }
    }
  }
  return { nodes, adj };
}

// ---------------------------------------------------------------- live simulation

/** Envelope state: travelling along an arrow, or sitting at a node. */
export type Seg =
  | { k: "hop"; from: string; to: string; arrow: string | null; forward: boolean; t0: number; t1: number; back: boolean; rw?: "R" | "W" }
  | { k: "at"; node: string; t0: number; t1: number; wait: boolean };

export type Outcome = "hit" | "db" | "edge" | "fail";

export interface ReqTrace {
  id: number;
  start: number;
  /** Infinity while still in flight. */
  end: number;
  /** Undefined while still in flight. */
  outcome?: Outcome;
  /** Where it failed. */
  failedAt?: string;
  /** Why it failed, in plain words (shown in the failure log). */
  error?: string;
  /** The server that hit the failure (the log lists them per reason). */
  via?: string;
  segs: Seg[];
  /** A background job (not a user request). */
  job?: boolean;
}

export interface PoolState {
  node: string;
  cap: number;
  busy: number;
  queued: number;
  peak: number;
}

// Tiny seeded PRNG.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Act =
  | { k: "hop"; to: string; back?: boolean; rw?: "R" | "W" }
  | { k: "work"; ms: number }
  | { k: "acq" }
  | { k: "rel"; node: string }
  | { k: "job"; gen: () => Generator<Act, void, void> }
  | { k: "end"; outcome: Outcome; failedAt?: string; error?: string; via?: string };

/** What came of handling a request at an app server. */
interface Served {
  outcome: Outcome;
  failedAt?: string;
  error?: string;
  via?: string;
}

interface Proc {
  gen: Generator<Act, void, void>;
  tr: ReqTrace;
  at: string;
}
interface Pool {
  busy: number;
  queue: Proc[];
  peak: number;
}

const FRONT: SimRole[] = ["client", "cdn", "lb", "pass", "app"];
/** What an app server can call, or call through, to reach another app server. */
const CALLABLE: SimRole[] = ["app", "lb", "pass", "cdn"];

/** Problems that stop a run before it starts. */
export function graphProblems(g: SimGraph): string[] {
  const nodes = [...g.nodes.values()];
  const out: string[] = [];
  if (!nodes.some((n) => n.role === "client")) out.push("No client (user / browser / mobile) in the drawing.");
  if (!nodes.some((n) => n.role === "app")) out.push("No app server in the drawing.");
  return out;
}

/**
 * Discrete-event simulation that advances with the clock. Every routing
 * decision reads the *current* graph and settings, so taking a server down
 * or changing the cache hit rate mid-run affects the requests still to come
 * (and those in flight, at their next step).
 */
export class LiveSim {
  /** Requests still in flight or recently finished (for drawing). */
  reqs: ReqTrace[] = [];
  jobs: ReqTrace[] = [];
  /** Finished requests, newest last (for the chart and stats). */
  done: ReqTrace[] = [];
  sent = 0;
  ok = 0;
  failed = 0;
  dbQueries = 0;
  /** Reads and writes served per database. */
  rw = new Map<string, { r: number; w: number }>();
  now = 0;
  problems: string[] = [];

  private g: SimGraph;
  private s: SimSettings;
  private rand: () => number;
  private heap: { t: number; p: Proc; seq: number }[] = [];
  private seq = 0;
  private pools = new Map<string, Pool>();
  private rr = new Map<string, number>();
  private resolved = new Set<string>();
  private dAll = new Map<string, number>();
  private dUp = new Map<string, number>();
  private starts: SimNode[] = [];
  /** App → app calls: node → the next nodes its arrows lead on to. */
  private calls = new Map<string, string[]>();
  private nextId = 0;
  /** Loop mode: next spawn time and interval (ms); null = no loop. */
  private loopNext: number | null = null;
  private loopEvery = 10;

  constructor(g: SimGraph, s: SimSettings, seed: number) {
    this.g = g;
    this.s = s;
    this.rand = rng(seed);
    this.setGraph(g, s);
  }

  /** New drawing state / settings: applies from now on. */
  setGraph(g: SimGraph, s: SimSettings) {
    this.g = g;
    this.s = s;
    this.problems = graphProblems(g);
    const apps = [...g.nodes.values()].filter((n) => n.role === "app");
    const dist = (onlyUp: boolean) => {
      const d = new Map<string, number>();
      const q: string[] = [];
      for (const a of apps) if (!onlyUp || a.up) (d.set(a.id, 0), q.push(a.id));
      while (q.length) {
        const c = q.shift()!;
        for (const e of this.nbrs(c)) {
          const n = g.nodes.get(e.to)!;
          if (!FRONT.includes(n.role) || d.has(e.to)) continue;
          if (onlyUp && !n.up) continue;
          d.set(e.to, d.get(c)! + 1);
          q.push(e.to);
        }
      }
      return d;
    };
    this.dAll = dist(false);
    this.dUp = dist(true);
    this.calls = this.callMap();
    // Requests start at the outermost client (a user in front of a browser
    // starts there and passes through the browser).
    const clients = [...g.nodes.values()].filter((n) => n.role === "client");
    this.starts = clients.filter(
      (c) => this.dAll.has(c.id) && !this.nbrs(c.id).some((e) => g.nodes.get(e.to)?.role === "client" && (this.dAll.get(e.to) ?? -1) > this.dAll.get(c.id)!),
    );
    if (!this.problems.length && !this.starts.length)
      this.problems.push("The client is not connected to an app server. Bind arrows between the icons (drag an arrow from one icon onto another).");
    // Capacity may have grown: let waiting requests in.
    for (const [id, p] of this.pools) this.drain(id, p, this.now);
  }

  /** Queue `count` requests spread over `spread` ms from now. */
  send(count: number, spread: number) {
    if (this.problems.length) return;
    const n = Math.max(1, Math.min(500, count));
    for (let i = 0; i < n; i++) this.spawn(this.now + (n > 1 ? (spread * i) / (n - 1) : 0));
  }

  /** Keep sending one request every `every` ms (null stops). */
  loop(every: number | null) {
    if (every !== null) this.loopEvery = every;
    this.loopNext = every === null ? null : Math.max(this.loopNext ?? this.now, this.now);
  }
  get looping() {
    return this.loopNext !== null;
  }

  /** Nothing left to do (and not looping). */
  get idle() {
    return !this.heap.length && this.loopNext === null;
  }

  /** Busy/queued per limited pool right now. */
  poolStates(): PoolState[] {
    const out: PoolState[] = [];
    for (const n of this.g.nodes.values()) {
      if (!Number.isFinite(n.cap)) continue;
      const p = this.pools.get(n.id);
      out.push({ node: n.id, cap: n.cap, busy: p?.busy ?? 0, queued: p?.queue.length ?? 0, peak: p?.peak ?? 0 });
    }
    return out;
  }

  /** Run events up to simulated time t. */
  advance(t: number) {
    for (let guard = 0; guard < 200000; guard++) {
      const nextLoop = this.loopNext ?? Infinity;
      const nextEv = this.heap.length ? this.heap[0].t : Infinity;
      const next = Math.min(nextLoop, nextEv);
      if (next === Infinity || next > t) break;
      if (nextLoop <= nextEv) {
        this.now = nextLoop;
        this.spawn(nextLoop);
        this.loopNext = nextLoop + this.loopEvery;
        continue;
      }
      const { t: et, p } = this.pop();
      this.now = et;
      this.step(p, et);
    }
    if (Number.isFinite(t)) this.now = Math.max(this.now, t);
    // Loop mode runs forever: forget old finished requests.
    if (this.reqs.length > 400) this.reqs = this.reqs.filter((r) => r.end === Infinity || r.end > this.now - 2000);
    if (this.jobs.length > 200) this.jobs = this.jobs.filter((r) => r.end === Infinity || r.end > this.now - 2000);
    if (this.done.length > 400) this.done = this.done.slice(-200);
  }

  // ---- internals

  private nbrs(id: string) {
    return this.g.adj.get(id) ?? [];
  }
  private node(id: string) {
    return this.g.nodes.get(id);
  }
  private up(id: string) {
    const n = this.node(id);
    return !!n && n.up;
  }
  /** A node's label for failure messages. */
  private L(id: string) {
    return this.node(id)?.label || "a node";
  }
  private dbName(id: string) {
    const l = this.L(id);
    return /data ?base|\bdb\b|sql|mongo|postgres|maria/i.test(l) ? l : `Database ${l}`;
  }
  private near(id: string, r: SimRole) {
    return this.nbrs(id)
      .map((e) => this.node(e.to))
      .filter((n): n is SimNode => !!n && n.role === r);
  }

  private spawn(t: number) {
    if (this.problems.length || !this.starts.length) return;
    const client = this.starts[this.nextId % this.starts.length];
    const tr: ReqTrace = { id: this.nextId++, start: t, end: Infinity, segs: [] };
    this.reqs.push(tr);
    this.sent++;
    this.push(t, { gen: this.request(client.id), tr, at: client.id });
  }

  /** Can `from` get to an app server without going back through `seen`? */
  private reaches(from: string, seen: Set<string>, onlyUp: boolean): boolean {
    const visited = new Set(seen).add(from);
    const q = [from];
    while (q.length) {
      const c = q.pop()!;
      const n = this.node(c);
      if (!n || (onlyUp && !n.up)) continue;
      if (n.role === "app") return true;
      for (const e of this.nbrs(c)) {
        if (visited.has(e.to) || !FRONT.includes(this.node(e.to)?.role ?? "db")) continue;
        visited.add(e.to);
        q.push(e.to);
      }
    }
    return false;
  }

  private pick(cur: string, seen: Set<string>): string | null {
    const cand = this.nbrs(cur)
      .map((e) => e.to)
      .filter((id) => !seen.has(id) && this.dAll.has(id));
    if (!cand.length) return null;
    const up = cand.filter((id) => this.dUp.has(id));
    const pool = up.length ? up : cand;
    const d = up.length ? this.dUp : this.dAll;
    const best = Math.min(...pool.map((id) => d.get(id)!));
    // A load balancer spreads over every neighbour that leads on towards an
    // app server: the closer ones, plus any it has an arrow to that gets there
    // by its own route, however long (DNS → server, DNS → K8s Service → pod).
    // Never sideways into a node whose only way back is through the balancer
    // (monitoring, logging…): that is a dead end, not a failure.
    const here = d.get(cur);
    const fwd = new Set(this.nbrs(cur).filter((e) => e.forward).map((e) => e.to));
    const onward = here === undefined ? pool : pool.filter((id) => d.get(id)! < here || (fwd.has(id) && this.reaches(id, seen, up.length > 0)));
    const ties = this.node(cur)?.role === "lb" ? (onward.length ? onward : pool) : pool.filter((id) => d.get(id) === best);
    const i = this.rr.get(cur) ?? 0;
    this.rr.set(cur, i + 1);
    return ties[i % ties.length];
  }

  /**
   * Arrows drawn from an app server to another one (directly or through a
   * balancer) are calls it makes. Arrows that lead back round to the caller
   * are left out: calls must end, and pools waiting on each other would jam.
   */
  private callMap() {
    const fwd = (id: string) => this.nbrs(id).filter((e) => e.forward && CALLABLE.includes(this.node(e.to)!.role)).map((e) => e.to);
    const reach = new Map<string, Set<string>>();
    for (const n of this.g.nodes.values()) {
      if (!CALLABLE.includes(n.role)) continue;
      const seen = new Set([n.id]);
      const all = new Set<string>();
      const q = [n.id];
      while (q.length)
        for (const to of fwd(q.pop()!)) {
          all.add(to);
          if (!seen.has(to)) (seen.add(to), q.push(to));
        }
      reach.set(n.id, all);
    }
    const out = new Map<string, string[]>();
    for (const [id] of reach) {
      const to = [...new Set(fwd(id))].filter((d) => {
        const r = reach.get(d)!;
        return !r.has(id) && (this.node(d)!.role === "app" || [...r].some((x) => this.node(x)!.role === "app"));
      });
      if (to.length) out.set(id, to);
    }
    return out;
  }
  private callable(id: string): boolean {
    const n = this.node(id);
    return !!n && n.up && (n.role === "app" || (this.calls.get(id) ?? []).some((x) => this.callable(x)));
  }
  /** Next node to call from here: takes turns over the healthy ones. */
  private nextCall(id: string): string | null {
    const all = this.calls.get(id) ?? [];
    const up = all.filter((x) => this.callable(x));
    return this.turn(`call:${id}`, up.length ? up : all);
  }
  private turn<T>(key: string, xs: T[]): T | null {
    if (!xs.length) return null;
    const i = this.rr.get(key) ?? 0;
    this.rr.set(key, i + 1);
    return xs[i % xs.length];
  }

  private *back(path: string[]): Generator<Act, void, void> {
    for (let i = path.length - 1; i > 0; i--) yield { k: "hop", to: path[i - 1], back: true };
  }

  /** The database a proxy sends a query to; null when none can take it. */
  private route(proxy: SimNode, write: boolean): SimNode | null {
    const all = this.near(proxy.id, "db");
    const primary = all.filter((d) => d.db === "primary");
    const rest = all.filter((d) => !d.db);
    // Nothing in the drawing says which is the primary: the first one wired up.
    if (!primary.length && rest.length) primary.push(rest.shift()!);
    const replicas = [...all.filter((d) => d.db === "replica"), ...rest].filter((d) => d.up);
    const main = this.turn(`w:${proxy.id}`, primary.filter((d) => d.up));
    if (write) return main;
    const share = proxy.reads ?? 100;
    if (share <= 0) return main;
    const split = this.rand() * 100 < share;
    // Reads survive the loss of either side.
    return split || !main ? (this.turn(`r:${proxy.id}`, replicas) ?? main) : main;
  }

  /** One query from an app (through its DB proxy if it has one) and back. Returns why it failed. */
  private *query(app: string, target: SimNode, write: boolean): Generator<Act, Served | null, void> {
    const rw = write ? "W" : "R";
    const what = write ? "writes" : "reads";
    const path = [app];
    let db: SimNode | null = target;
    const fail = (at: string, error: string): Served => ({ outcome: "fail", failedAt: at, error, via: this.L(app) });
    if (target.role === "proxy") {
      yield { k: "hop", to: target.id, rw };
      path.push(target.id);
      if (!this.up(target.id)) {
        yield { k: "work", ms: 1 };
        yield* this.back(path);
        return fail(target.id, `${this.L(target.id)} is down: the app cannot reach any database.`);
      }
      yield { k: "work", ms: target.ms };
      db = this.route(this.node(target.id) ?? target, write);
      if (!db) {
        yield* this.back(path);
        const none = !this.near(target.id, "db").length;
        return fail(
          target.id,
          none ? `${this.L(target.id)} has no database connected to it.` : write ? `${this.L(target.id)} has no primary database up: writes fail.` : `${this.L(target.id)} has no database up for reads.`,
        );
      }
    }
    yield { k: "hop", to: db.id, rw };
    path.push(db.id);
    if (!this.up(db.id)) {
      yield { k: "work", ms: 1 };
      yield* this.back(path);
      return fail(db.id, `${this.dbName(db.id)} is down: ${what} from the app fail.`);
    }
    yield { k: "acq" };
    yield { k: "work", ms: this.node(db.id)?.ms ?? 12 };
    yield { k: "rel", node: db.id };
    this.dbQueries++;
    const n = this.rw.get(db.id) ?? { r: 0, w: 0 };
    if (write) n.w++;
    else n.r++;
    this.rw.set(db.id, n);
    yield* this.back(path);
    return null;
  }

  /** App → file/object storage and back. */
  private *files(app: string, store: SimNode, write: boolean): Generator<Act, Served | null, void> {
    yield { k: "hop", to: store.id, rw: write ? "W" : "R" };
    const up = this.up(store.id);
    yield { k: "work", ms: up ? store.ms : 1 };
    yield { k: "hop", to: app, back: true };
    return up ? null : { outcome: "fail", failedAt: store.id, error: `${this.L(store.id)} is down: ${write ? "uploads" : "file reads"} from the app fail.`, via: this.L(app) };
  }

  /** Call another app server (through balancers on the way) and come back. */
  private *call(from: string, first: string): Generator<Act, Served, void> {
    const path = [from];
    let nx: string | null = first;
    for (;;) {
      const prev = path[path.length - 1];
      if (!nx) {
        yield* this.back(path);
        return { outcome: "fail", failedAt: prev, error: `No route from ${this.L(prev)} to an app server.`, via: this.L(from) };
      }
      yield { k: "hop", to: nx };
      path.push(nx);
      const n = this.node(nx);
      if (!n || !n.up) {
        yield { k: "work", ms: 1 };
        yield* this.back(path);
        return { outcome: "fail", failedAt: nx, error: `${this.L(nx)} is down or not ready; ${this.L(prev)} calls it.`, via: this.L(from) };
      }
      if (n.role === "app") break;
      if (n.ms) yield { k: "work", ms: n.ms };
      nx = this.nextCall(nx);
    }
    const r = yield* this.serve(path[path.length - 1]);
    yield* this.back(path);
    return r;
  }

  /** Handle a request at an app server: call on, then cache, database, files and queue. */
  private *serve(app: string): Generator<Act, Served, void> {
    yield { k: "acq" };
    // Went down while this request waited for a worker.
    if (!this.up(app)) {
      yield { k: "rel", node: app };
      return { outcome: "fail", failedAt: app, error: `${this.L(app)} went down while the request waited for a free worker.` };
    }
    yield { k: "work", ms: this.node(app)?.ms ?? 11 };
    const r = yield* this.handle(app);
    yield { k: "rel", node: app };
    return r;
  }

  private *handle(app: string): Generator<Act, Served, void> {
    const next = this.nextCall(app);
    const down = next ? yield* this.call(app, next) : null;
    if (down?.outcome === "fail") return down;
    const cache = this.near(app, "cache").find((c) => c.up);
    // An app wired to a proxy talks to its databases through it.
    const proxies = this.near(app, "proxy");
    const db: SimNode | undefined = this.turn(`px:${app}`, proxies.filter((x) => x.up)) ?? proxies[0] ?? this.near(app, "db")[0];
    const stores = this.near(app, "store");
    const store = this.turn(`st:${app}`, stores.filter((x) => x.up)) ?? stores[0];
    let outcome: Outcome = down && !cache && !db && !store ? down.outcome : "db";
    let hit = false;
    if (cache) {
      yield { k: "hop", to: cache.id };
      yield { k: "work", ms: cache.ms };
      yield { k: "hop", to: app, back: true };
      hit = this.rand() * 100 < this.s.cacheHit;
    }
    if (hit) outcome = "hit";
    else {
      const bad = db ? yield* this.query(app, db, false) : store ? yield* this.files(app, store, false) : null;
      if (bad) return bad;
    }
    const q = this.near(app, "queue")[0];
    if (this.rand() * 100 < this.s.writes) {
      const bad = (db ? yield* this.query(app, db, true) : null) ?? (store ? yield* this.files(app, store, true) : null);
      if (bad) return bad;
      if (q && q.up) {
        yield { k: "hop", to: q.id };
        yield { k: "work", ms: q.ms };
        yield { k: "job", gen: () => this.emailJob(q.id) };
        yield { k: "hop", to: app, back: true };
      }
      if (db || store || q || !down) outcome = "db";
    }
    return { outcome };
  }

  private *emailJob(queue: string): Generator<Act, void, void> {
    const w = this.near(queue, "worker").find((n) => n.up);
    if (!w) return yield { k: "end", outcome: "fail", failedAt: queue, error: `${this.L(queue)} has no running worker for the background job.` };
    yield { k: "hop", to: w.id };
    yield { k: "acq" };
    yield { k: "work", ms: this.node(w.id)?.ms ?? 15 };
    yield { k: "rel", node: w.id };
    yield { k: "end", outcome: "db" };
  }

  private *request(start: string): Generator<Act, void, void> {
    const path = [start];
    const seen = new Set(path);
    let cur = start;
    while (this.node(cur)?.role !== "app") {
      // First request from a client looks the name up; later ones use the cached answer.
      const dns = this.node(cur)?.role === "client" && !this.resolved.has(cur) ? this.near(cur, "dns").find((d) => d.up) : undefined;
      if (dns) {
        this.resolved.add(cur);
        yield { k: "hop", to: dns.id };
        yield { k: "work", ms: dns.ms };
        yield { k: "hop", to: cur, back: true };
      }
      const nx = this.pick(cur, seen);
      if (!nx) {
        yield* this.back(path);
        return yield {
          k: "end",
          outcome: "fail",
          failedAt: cur,
          error: `No route from ${this.L(cur)} to an app server: no arrow from it leads to one.`,
        };
      }
      yield { k: "hop", to: nx };
      path.push(nx);
      seen.add(nx);
      cur = nx;
      const n = this.node(cur);
      if (!n || !n.up) {
        yield { k: "work", ms: 1 };
        yield* this.back(path);
        const prev = path[path.length - 2];
        return yield {
          k: "end",
          outcome: "fail",
          failedAt: cur,
          error: `${this.L(cur)} is down or not ready; ${this.L(prev)} sent the request there${
            this.node(prev)?.role === "lb" ? " because no healthy server was left" : ""
          }.`,
        };
      }
      if (n.role !== "app" && n.ms) yield { k: "work", ms: n.ms };
      if (n.role === "cdn" && this.rand() * 100 < this.s.edgeHit) {
        yield* this.back(path);
        return yield { k: "end", outcome: "edge" };
      }
    }
    const r = yield* this.serve(cur);
    yield* this.back(path);
    yield { k: "end", ...r };
  }

  private pool(id: string) {
    let p = this.pools.get(id);
    if (!p) this.pools.set(id, (p = { busy: 0, queue: [], peak: 0 }));
    return p;
  }
  private cap(id: string) {
    return this.node(id)?.cap ?? Infinity;
  }
  /** Hand free slots to waiting requests. */
  private drain(id: string, p: Pool, t: number) {
    while (p.queue.length && p.busy < this.cap(id)) {
      const nx = p.queue.shift()!;
      p.busy++;
      p.peak = Math.max(p.peak, p.busy);
      const w = nx.tr.segs[nx.tr.segs.length - 1];
      if (w && w.k === "at" && w.wait) w.t1 = t;
      this.push(t, nx);
    }
  }

  private hopMs(a: string, b: string) {
    return this.node(a)?.role === "client" || this.node(b)?.role === "client" ? 8 : 2;
  }

  private step(p: Proc, t: number) {
    for (let guard = 0; guard < 10000; guard++) {
      const r = p.gen.next();
      if (r.done) {
        p.tr.end = t;
        if (!p.tr.outcome) p.tr.outcome = "db";
        if (!p.tr.job) {
          if (p.tr.outcome === "fail") this.failed++;
          else this.ok++;
          this.done.push(p.tr);
        }
        return;
      }
      const a = r.value;
      switch (a.k) {
        case "hop": {
          const e = this.nbrs(p.at).find((x) => x.to === a.to) ?? null;
          const d = this.hopMs(p.at, a.to);
          p.tr.segs.push({ k: "hop", from: p.at, to: a.to, arrow: e?.arrow || null, forward: e?.forward ?? true, t0: t, t1: t + d, back: !!a.back, ...(a.rw ? { rw: a.rw } : {}) });
          p.at = a.to;
          return this.push(t + d, p);
        }
        case "work":
          p.tr.segs.push({ k: "at", node: p.at, t0: t, t1: t + a.ms, wait: false });
          return this.push(t + a.ms, p);
        case "acq": {
          const pl = this.pool(p.at);
          if (pl.busy < this.cap(p.at)) {
            pl.busy++;
            pl.peak = Math.max(pl.peak, pl.busy);
            break;
          }
          pl.queue.push(p);
          p.tr.segs.push({ k: "at", node: p.at, t0: t, t1: Infinity, wait: true });
          return;
        }
        case "rel": {
          const pl = this.pool(a.node);
          pl.busy = Math.max(0, pl.busy - 1);
          this.drain(a.node, pl, t);
          break;
        }
        case "job": {
          const tr: ReqTrace = { id: this.jobs.length, start: t, end: Infinity, segs: [], job: true };
          this.jobs.push(tr);
          this.push(t, { gen: a.gen(), tr, at: p.at });
          break;
        }
        case "end":
          p.tr.outcome = a.outcome;
          if (a.failedAt) p.tr.failedAt = a.failedAt;
          if (a.error) p.tr.error = a.error;
          if (a.via) p.tr.via = a.via;
          break;
      }
    }
  }

  private push(t: number, p: Proc) {
    const heap = this.heap;
    heap.push({ t, p, seq: this.seq++ });
    let i = heap.length - 1;
    while (i > 0) {
      const j = (i - 1) >> 1;
      if (heap[j].t < heap[i].t || (heap[j].t === heap[i].t && heap[j].seq < heap[i].seq)) break;
      [heap[i], heap[j]] = [heap[j], heap[i]];
      i = j;
    }
  }
  private pop() {
    const heap = this.heap;
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      const less = (a: number, b: number) => heap[a].t < heap[b].t || (heap[a].t === heap[b].t && heap[a].seq < heap[b].seq);
      for (;;) {
        const l = i * 2 + 1,
          r = l + 1;
        let m = i;
        if (l < heap.length && less(l, m)) m = l;
        if (r < heap.length && less(r, m)) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]];
        i = m;
      }
    }
    return top;
  }
}

/** Run a batch to completion (tests, quick numbers). */
export function simulate(g: SimGraph, s: SimSettings, seed: number) {
  const sim = new LiveSim(g, s, seed);
  sim.send(s.count, s.spread);
  sim.advance(Infinity);
  return sim;
}

export function percentile(xs: number[], p: number) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Plain-language summary of a batch or of the recent loop traffic. */
export function summarize(reqs: ReqTrace[], jobs: ReqTrace[], g: SimGraph): string {
  const total = reqs.length;
  if (!total) return "";
  const ok = reqs.filter((x) => x.outcome !== "fail");
  const fail = total - ok.length;
  const times = ok.map((x) => x.end - x.start);
  const waited = reqs.filter((x) => x.segs.some((s) => s.k === "at" && s.wait && s.t1 - s.t0 > 0.5)).length;
  const parts: string[] = [];
  if (!fail) parts.push(`All ${total} succeeded.`);
  else if (!ok.length) parts.push(`All ${total} failed.`);
  else parts.push(`${ok.length} of ${total} succeeded, ${fail} failed.`);
  if (times.length) parts.push(`Fastest ${Math.round(Math.min(...times))} ms, slowest ${Math.round(Math.max(...times))} ms.`);
  parts.push(waited ? `${waited} had to wait for a free worker or connection.` : "Almost nobody waited.");
  if (fail) {
    const at = new Map<string, number>();
    for (const x of reqs) if (x.failedAt) at.set(x.failedAt, (at.get(x.failedAt) ?? 0) + 1);
    const top = [...at.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top) parts.push(`Most failures at ${g.nodes.get(top[0])?.label ?? "a node"}${g.nodes.get(top[0])?.up === false ? " (it is down)" : ""}.`);
  }
  const doneJobs = jobs.filter((j) => j.end !== Infinity);
  if (doneJobs.length) parts.push(`${doneJobs.length} background job${doneJobs.length === 1 ? "" : "s"} ran after the response.`);
  return parts.join(" ");
}

/**
 * Nodes switched off in the simulation ("Down"): the nodes (with their label
 * pills) and every arrow touching them, so the canvas can grey them out and
 * mark them.
 */
export function downSets(els: readonly DrawElement[]): { nodes: Set<string>; dim: Set<string> } | null {
  const down = els.filter((e) => !e.isDeleted && simCfgOf(e).up === false && roleOf(e));
  if (!down.length) return null;
  const nodes = new Set(down.map((e) => e.id));
  const dim = new Set(nodes);
  const groups = new Set(down.flatMap((e) => e.groupIds.slice(-1)));
  for (const e of els) if (e.groupIds.some((g) => groups.has(g))) dim.add(e.id);
  for (const e of els) {
    if (e.type !== "arrow" && e.type !== "line") continue;
    const a = (e as LinearElement).startBinding?.elementId,
      b = (e as LinearElement).endBinding?.elementId;
    if ((a && dim.has(a)) || (b && dim.has(b))) dim.add(e.id);
  }
  for (const e of els) if (e.type === "text" && e.containerId && dim.has(e.containerId)) dim.add(e.id);
  return { nodes, dim };
}
