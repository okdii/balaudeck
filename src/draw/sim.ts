// Request simulation over a drawing. Nodes are elements with a simulation
// role (isometric icons get one from their kind; any element can be given one
// in customData.sim); edges are arrows bound at both ends. Each request is a
// small process (generator) run by a discrete-event scheduler in virtual
// milliseconds, so worker pools and DB connections queue realistically. The
// result is a trace the canvas plays back slowly as moving envelopes.

import type { DrawElement, LinearElement } from "./types";
import { isoOf, type IsoKind } from "./iso";
import { k8sOf, podServing, runsJobs } from "./k8s";
import { elementBounds } from "./geometry";

export type SimRole = "client" | "dns" | "cdn" | "lb" | "app" | "cache" | "db" | "proxy" | "store" | "queue" | "worker" | "pass" | "k8snode" | "cp" | "vip" | "search" | "ws" | "broker" | "cron" | "auth" | "ext" | "ai" | "monitor" | "bi";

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
  { role: "search", label: "Search engine" },
  { role: "ws", label: "WebSocket / realtime" },
  { role: "broker", label: "Message broker (every consumer)" },
  { role: "cron", label: "Scheduler" },
  { role: "auth", label: "Sign-in / SSO" },
  { role: "ext", label: "External API" },
  { role: "ai", label: "AI / LLM" },
  { role: "monitor", label: "Monitoring" },
  { role: "bi", label: "BI / analytics" },
  { role: "k8snode", label: "K8s worker node" },
  { role: "cp", label: "K8s control plane" },
  { role: "vip", label: "K8s control plane VIP" },
];

export interface SimNodeCfg {
  role?: SimRole | "none";
  /** Processing time per visit (ms). */
  ms?: number;
  /** Concurrent slots (app workers, DB connections, background workers). */
  cap?: number;
  /** App server, database: how many may wait for a free worker or connection (unset = the simulation's setting). */
  line?: number;
  /** What it does when it stays overloaded or runs out of memory (unset = the simulation's setting). */
  crash?: SimSettings["crash"];
  /** Memory for its requests (MB); unset = not looked at. */
  mem?: number;
  /** Memory each request takes while it is worked on (MB; unset = MEM_EACH). */
  each?: number;
  /** Memory leak: what each finished request leaves behind until a restart (MB). */
  leak?: number;
  up?: boolean;
  /** Takes traffic only when the others beside it are down. */
  standby?: boolean;
  /** Load balancer: how it chooses a server (unset = in turn). */
  balance?: "least";
  /** Behind a load balancer: its share against the others (default 1; 0 = only when nothing else is left). */
  weight?: number;
  /** Database: primary (takes writes) or replica (reads only); unset = worked out from the drawing. */
  db?: DbRole;
  /** DB proxy: percent of reads sent to replicas (default 100; 0 = no split). */
  reads?: number;
  /** Search, external API, AI, a server or Service that others call: percent of requests that use it. */
  share?: number;
  /** External API, AI: percent of calls that time out. */
  fail?: number;
  /** Scheduler, monitoring, BI: runs every … ms. */
  every?: number;
}
/** Ready-made machine sizes: speed (ms per request), how much at once, how long a line. */
export const SIZES: Partial<Record<SimRole, Record<"small" | "medium" | "large", Pick<SimNodeCfg, "ms" | "cap" | "line">>>> = {
  app: { small: { ms: 22, cap: 4, line: 20 }, medium: { ms: 11, cap: 16, line: 100 }, large: { ms: 6, cap: 64, line: 500 } },
  db: { small: { ms: 24, cap: 5 }, medium: { ms: 12, cap: 20 }, large: { ms: 6, cap: 100 } },
};
/** Roles that handle a limited number of things at once, and what those are called. */
export const CAPACITY: Partial<Record<SimRole, string>> = { app: "Max connections", db: "Max connections", worker: "Jobs at once", ai: "Calls at once", ext: "Calls at once" };
/** Roles that can wait in a line of limited length, and crash when it stays full. */
export const HAS_LINE: readonly SimRole[] = ["app", "db"];
/** Roles that can run out of memory. */
export const HAS_MEMORY: readonly SimRole[] = ["app", "db", "worker"];
export const MEM_EACH = 32;
/** Slots of a node without a setting of its own. */
export const defaultCap = (role: SimRole, s: SimSettings) => (role === "app" ? s.workers : role === "db" ? s.dbConns : role === "worker" ? 2 : role === "ai" ? 4 : Infinity);
/** Where a load balancer sends traffic on to, with their weights (nothing for a Kubernetes Service: its pods are all alike). */
export function backends(els: readonly DrawElement[], el: DrawElement): SimNode[] {
  if (roleOf(el) !== "lb" || k8sOf(el)) return [];
  const g = buildGraph(els, DEFAULT_SIM);
  const ids = new Set((g.adj.get(el.id) ?? []).filter((e) => e.forward && isFront(g.nodes.get(e.to)) && g.nodes.get(e.to)!.role !== "client").map((e) => e.to));
  return [...ids].map((id) => g.nodes.get(id)!);
}
/** Roles that can wait on standby. */
export const CAN_STANDBY: readonly SimRole[] = ["lb", "app", "cdn", "pass", "proxy"];
/** Roles only some requests need, with the default share (percent). */
export const SHARE: Partial<Record<SimRole, number>> = { search: 30, ext: 30, ai: 30 };
/** Roles whose calls time out now and then, with the default rate (percent). */
export const FLAKY: Partial<Record<SimRole, number>> = { ext: 10, ai: 0 };
/** Roles that work by themselves, on a timer, with the default interval (ms). */
export const TIMED: Partial<Record<SimRole, number>> = { cron: 200, monitor: 200, bi: 200 };
/** Tries before giving up on an external call, and how long a timeout takes. */
const TRIES = 3;
const TIMEOUT_X = 2;
export type DbRole = "primary" | "replica";

export interface SimSettings {
  count: number;
  /** Requests are spread evenly over this window (ms); 0 = all at once. */
  spread: number;
  /** Cache hit rate, percent. */
  cacheHit: number;
  /** CDN hit rate (static content served at the edge), percent. */
  edgeHit: number;
  /** Share of requests that write (DB insert + background job) instead of reading, percent. */
  writes: number;
  workers: number;
  dbConns: number;
  /** Requests that may wait at one server or database for a free worker or connection; the next ones are turned away. */
  line: number;
  /** Longest a request waits in line before it is given up on (ms); 0 = for ever. */
  timeout: number;
  /** What a server or database does when it stays overloaded or runs out of memory: carry on, or crash. */
  crash: "off" | "restart" | "stay";
  /** Loop mode: requests per (simulated) second. */
  rate: number;
}

export const DEFAULT_SIM: SimSettings = { count: 30, spread: 300, cacheHit: 80, edgeHit: 0, writes: 10, workers: 16, dbConns: 10, line: 100, timeout: 1000, crash: "restart", rate: 50 };
/** A server that keeps turning requests away for this long crashes (a break of CALM ends it); and how long a restart takes (ms). A database first recovers its data. */
const CRASH_AFTER = 300;
const CALM = 100;
const RESTART = 400;
const DB_RESTART = 800;

export function restoreSim(raw: unknown): SimSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const n = (k: Exclude<keyof SimSettings, "crash">, lo: number, hi: number) => {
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
    line: Math.round(n("line", 0, 5000)),
    timeout: n("timeout", 0, 60000),
    crash: r.crash === "off" || r.crash === "stay" ? r.crash : DEFAULT_SIM.crash,
    rate: Math.round(n("rate", 1, 1000)),
  };
}

/** Null: a picture only, never part of the traffic. */
const KIND_ROLE: Record<IsoKind, SimRole | null> = {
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
  search: "search",
  websocket: "ws",
  broker: "broker",
  scheduler: "cron",
  auth: "auth",
  external: "ext",
  ai: "ai",
  monitoring: "monitor",
  bi: "bi",
  vpn: "pass",
  git: null,
  cicd: null,
  vm: "app",
  helmchart: null,
  pvc: "store",
  mesh: "pass",
  artifact: null,
  tests: null,
  scanner: null,
  release: null,
  gitops: null,
  issues: null,
  iac: null,
  config: null,
  secrets: null,
  cert: null,
  terminal: null,
  backup: null,
  logs: null,
  metrics: "monitor",
  tracing: null,
  alert: null,
  switch: "pass",
  router: "pass",
  datacenter: null,
  rdp: null,
  sftp: null,
  sshkey: null,
  mail: "ext",
  iot: "client",
  ide: null,
  serverless: "app",
  microservices: "app",
  bug: null,
  docs: null,
  webhook: null,
  library: null,
  desktop: "client",
  featureflag: null,
  team: "client",
  review: null,
  environments: null,
  dbtable: null,
  warehouse: "db",
  etl: "worker",
  vectordb: "search",
  chat: null,
  cost: null,
};

const DEFAULT_MS: Record<SimRole, number> = { client: 0, dns: 8, cdn: 2, lb: 1, pass: 1, app: 11, cache: 1, proxy: 1, db: 12, store: 6, queue: 1, worker: 15, k8snode: 0, cp: 0, vip: 0, search: 5, ws: 1, broker: 1, cron: 1, auth: 4, ext: 40, ai: 150, monitor: 0, bi: 60 };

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

/** Is this a server or Service that another server, Service or worker calls (so it can be needed by only some requests)? */
export function calledByOthers(els: readonly DrawElement[], el: DrawElement): boolean {
  const role = roleOf(el);
  if ((role !== "app" && role !== "lb") || k8sOf(el)?.role === "pod") return false;
  const live = els.filter((e) => !e.isDeleted);
  const nodeAt = (id?: string) => {
    const e = id ? live.find((x) => x.id === id) : undefined;
    if (!e || roleOf(e)) return e;
    const gid = e.groupIds[e.groupIds.length - 1];
    return gid ? live.find((x) => x.groupIds.includes(gid) && roleOf(x)) : undefined;
  };
  return live.some((e) => {
    if (e.type !== "arrow" && e.type !== "line") return false;
    const a = e as LinearElement;
    if (!a.startBinding || nodeAt(a.endBinding?.elementId)?.id !== el.id) return false;
    const from = nodeAt(a.startBinding.elementId);
    return !!from && from.id !== el.id && (["app", "worker"].includes(roleOf(from) ?? "") || (k8sOf(from)?.role === "svc" && !!k8sOf(from)?.app));
  });
}

/**
 * What stands inside a box that is Down (a worker node drawn as a rectangle
 * with its pods and services in it) is down with it: element id → box id.
 * Pods run by a Service follow the node they are scheduled on instead.
 */
export function insideDown(els: readonly DrawElement[]): Map<string, string> {
  const out = new Map<string, string>();
  const boxes = els.filter((e) => !e.isDeleted && ["rectangle", "ellipse", "diamond", "frame"].includes(e.type) && simCfgOf(e).up === false && roleOf(e));
  if (!boxes.length) return out;
  for (const box of boxes) {
    const b = elementBounds(box);
    const area = (b[2] - b[0]) * (b[3] - b[1]);
    for (const e of els) {
      if (e === box || e.isDeleted || out.has(e.id) || e.type === "arrow" || e.type === "line" || k8sOf(e)?.role === "pod") continue;
      const [x0, y0, x1, y1] = elementBounds(e);
      const x = (x0 + x1) / 2,
        y = (y0 + y1) / 2;
      if (x > b[0] && x < b[2] && y > b[1] && y < b[3] && (x1 - x0) * (y1 - y0) < area) out.set(e.id, box.id);
    }
  }
  return out;
}

// ---------------------------------------------------------------- graph

export interface SimNode {
  id: string;
  role: SimRole;
  label: string;
  ms: number;
  cap: number;
  line: number;
  crash: SimSettings["crash"];
  /** Memory (MB): in all (Infinity = not looked at), per request, and left behind per request. */
  mem: number;
  each: number;
  leak: number;
  /** Has a capacity of its own instead of the simulation's. */
  own: boolean;
  up: boolean;
  standby?: boolean;
  balance?: "least";
  weight: number;
  /** A Deployment of background workers: its pods, which do the work. */
  pods?: string[];
  /** Down because the box it stands in is: that box. */
  inside?: string;
  /** Databases: known primary / replica (undefined = nothing in the drawing says). */
  db?: DbRole;
  /** DB proxies: percent of reads sent to replicas. */
  reads?: number;
  share: number;
  fail: number;
  every: number;
  /** Sign-in drawn between the client and the app, or a Kubernetes worker node traffic is sent to: it passes through. */
  inline?: boolean;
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

const memOf = (el: DrawElement): Pick<SimNodeCfg, "mem" | "each" | "leak"> => {
  const { mem, each, leak } = simCfgOf(el);
  return { mem, each, leak };
};

export function buildGraph(els: readonly DrawElement[], s: SimSettings): SimGraph {
  const live = els.filter((e) => !e.isDeleted);
  const nodes = new Map<string, SimNode>();
  const owner = new Map<string, string>(); // any element id → its node id
  const texts = live.filter((e) => e.type === "text");
  const byId = new Map(live.map((e) => [e.id, e]));
  const boxed = insideDown(live);
  // Pods of a worker Deployment take jobs, with the settings of its icon.
  const crews = new Map<string, DrawElement>();
  // The other pods have the capacity set on their Service.
  const services = new Map<string, DrawElement>();
  for (const e of live) {
    const d = k8sOf(e);
    if (d?.role === "svc" && d.app && runsJobs(e) && !crews.has(d.app)) crews.set(d.app, e);
    if (d?.role === "svc" && d.app && !runsJobs(e) && !services.has(d.app)) services.set(d.app, e);
  }
  for (const el of live) {
    const crew = k8sOf(el)?.role === "pod" ? crews.get(k8sOf(el)!.app ?? "") : undefined;
    const role = crew ? "worker" : roleOf(el);
    if (!role) continue;
    const svc = k8sOf(el)?.role === "pod" ? services.get(k8sOf(el)!.app ?? "") : undefined;
    const top = svc && simCfgOf(svc);
    const cfg: SimNodeCfg = crew
      ? { ...simCfgOf(el), ms: simCfgOf(crew).ms, cap: simCfgOf(crew).cap, crash: simCfgOf(crew).crash, ...memOf(crew) }
      : top
        ? { ...simCfgOf(el), cap: top.cap, line: top.line, crash: top.crash, ...memOf(svc) }
        : k8sOf(el)?.role === "svc" && !runsJobs(el)
          ? { ...simCfgOf(el), cap: undefined }
          : simCfgOf(el);
    const limited = HAS_MEMORY.includes(role) && !!cfg.mem;
    const gid = el.groupIds[el.groupIds.length - 1];
    const label =
      (texts.find((t) => t.type === "text" && (t.containerId === el.id || (gid && t.groupIds.includes(gid)))) as { text?: string } | undefined)?.text?.trim() ||
      SIM_ROLES.find((r) => r.role === role)!.label;
    const inside = boxed.get(el.id);
    const up = cfg.up !== false && !inside && podServing(el, (id) => byId.get(id));
    nodes.set(el.id, {
      id: el.id,
      role,
      label,
      ms: cfg.ms ?? DEFAULT_MS[role],
      cap: cfg.cap ?? defaultCap(role, s),
      line: cfg.line ?? s.line,
      crash: cfg.crash ?? s.crash,
      mem: limited ? cfg.mem! : Infinity,
      each: cfg.each ?? MEM_EACH,
      leak: limited ? (cfg.leak ?? 0) : 0,
      own: cfg.cap !== undefined || cfg.line !== undefined,
      up,
      ...(inside ? { inside } : {}),
      ...(cfg.standby ? { standby: true } : {}),
      ...(cfg.balance ? { balance: cfg.balance } : {}),
      weight: cfg.weight ?? 1,
      share: cfg.share ?? SHARE[role] ?? 100,
      fail: cfg.fail ?? FLAKY[role] ?? 0,
      every: Math.max(20, cfg.every ?? TIMED[role] ?? 200),
      ...(role === "db" ? { db: cfg.db } : {}),
      ...(role === "proxy" ? { reads: cfg.reads ?? 100 } : {}),
    });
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
    else if (/replica|slave|standby|secondary|read[- ]?only|reader|sekunder/i.test(n.label)) n.db = "replica";
    else if (/primary|master|writer|\bmain\b|utama/i.test(n.label)) n.db = "primary";
  }
  // A sign-in service with traffic arrows both into it and on to a server is a
  // stop on the way in; otherwise it is asked on the side.
  for (const n of nodes.values()) {
    if (n.role !== "auth") continue;
    const es = adj.get(n.id)!;
    const front = (id: string) => FRONT.includes(nodes.get(id)!.role);
    n.inline = es.some((e) => !e.forward && front(e.to)) && es.some((e) => e.forward && front(e.to) && nodes.get(e.to)!.role !== "client" && !es.some((x) => !x.forward && x.to === e.to));
  }
  // Kubernetes Services reach their pods by label (no arrows), and the pods
  // use whatever the Service is wired to behind it (DB, cache, queue).
  for (const svc of live) {
    const d = k8sOf(svc);
    if (d?.role !== "svc" || !d.app || !nodes.has(svc.id)) continue;
    if (runsJobs(svc)) {
      // A worker Deployment: jobs go to its pods, which use what it is wired to.
      const own = nodes.get(svc.id)!;
      const crew = live.filter((e) => k8sOf(e)?.role === "pod" && k8sOf(e)!.app === d.app && nodes.has(e.id));
      own.pods = crew.map((p) => p.id);
      own.cap = Infinity;
      own.up = own.up && crew.some((p) => nodes.get(p.id)!.up);
      for (const e of adj.get(svc.id)!) {
        const role = nodes.get(e.to)!.role;
        if (!e.forward && !["db", "proxy", "store", "cache", "search", "ext", "ai"].includes(role)) continue;
        for (const pod of crew) {
          adj.get(pod.id)!.push({ to: e.to, arrow: "", forward: true });
          if (role !== "pass") adj.get(e.to)!.push({ to: pod.id, arrow: "", forward: false });
        }
      }
      continue;
    }
    const backends = adj.get(svc.id)!.filter((e) => ["db", "proxy", "store", "cache", "queue", "search", "ws", "broker", "auth", "ext", "ai"].includes(nodes.get(e.to)?.role ?? ""));
    // … and what it reaches through a VPN or firewall. No way back is recorded:
    // the tunnel must not look like another road to the pods.
    const tunnels = adj.get(svc.id)!.filter((e) => e.forward && nodes.get(e.to)?.role === "pass");
    // Traffic goes only to the Service's own pods; servers and other Services
    // it points at are what those pods call.
    const pods = live.filter((e) => k8sOf(e)?.role === "pod" && k8sOf(e)!.app === d.app && nodes.has(e.id));
    const onward = adj.get(svc.id)!.filter((e) => e.forward && e.arrow && ["app", "lb", "cdn", "k8snode"].includes(nodes.get(e.to)?.role ?? ""));
    // A server with an arrow into the Service calls it; it gets no traffic from it.
    if (pods.length) adj.set(svc.id, adj.get(svc.id)!.filter((e) => e.forward || !e.arrow || nodes.get(e.to)?.role !== "app"));
    if (pods.length)
      for (const o of onward) {
        adj.set(svc.id, adj.get(svc.id)!.filter((e) => e !== o));
        adj.set(o.to, adj.get(o.to)!.filter((e) => e.to !== svc.id || e.forward || e.arrow !== o.arrow));
        for (const pod of pods) {
          adj.get(pod.id)!.push({ to: o.to, arrow: "", forward: true });
          adj.get(o.to)!.push({ to: pod.id, arrow: "", forward: false });
        }
      }
    for (const pod of live) {
      const p = k8sOf(pod);
      if (p?.role !== "pod" || p.app !== d.app || !nodes.has(pod.id)) continue;
      adj.get(svc.id)!.push({ to: pod.id, arrow: "", forward: true });
      adj.get(pod.id)!.push({ to: svc.id, arrow: "", forward: false });
      for (const b of backends) {
        adj.get(pod.id)!.push({ to: b.to, arrow: "", forward: true });
        adj.get(b.to)!.push({ to: pod.id, arrow: "", forward: false });
      }
      for (const v of tunnels) adj.get(pod.id)!.push({ to: v.to, arrow: "", forward: true });
    }
  }
  // Traffic sent to a worker node (load balancer → nodes, a NodePort): any node
  // takes it and hands it to the Ingress, or to the Services when there is
  // none, whichever node the pods run on.
  const ofKind = (test: (e: DrawElement) => boolean) => live.filter((e) => nodes.has(e.id) && test(e)).map((e) => e.id);
  const ingresses = ofKind((e) => isoOf(e)?.kind === "ingress");
  const svcs = ofKind((e) => k8sOf(e)?.role === "svc" && !runsJobs(e));
  // A Service that pods or background workers call is not where traffic comes in.
  const outer = svcs.filter((id) => !adj.get(id)!.some((e) => !e.forward && nodes.get(e.to)!.role === "worker") && !adj.get(id)!.some((e) => !e.forward && k8sOf(byId.get(e.to)!)?.role === "pod" && k8sOf(byId.get(e.to)!)!.app !== k8sOf(byId.get(id)!)!.app));
  const entry = ingresses.length ? ingresses : outer.length ? outer : svcs;
  for (const n of nodes.values()) {
    if (n.role !== "k8snode") continue;
    const es = adj.get(n.id)!;
    if (!es.some((e) => !e.forward && FRONT.includes(nodes.get(e.to)!.role))) continue;
    // Arrows drawn on from the node win over the implied ones.
    const onward = es.some((e) => e.forward && FRONT.includes(nodes.get(e.to)!.role) && nodes.get(e.to)!.role !== "client");
    if (!onward)
      for (const to of entry) {
        adj.get(n.id)!.push({ to, arrow: "", forward: true });
        adj.get(to)!.push({ to: n.id, arrow: "", forward: false });
      }
    n.inline = onward || entry.length > 0;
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
  /** User requests: one that reads or one that writes (decided when it is sent). */
  rw?: "R" | "W";
  /** A background job (not a user request). */
  job?: boolean;
  /** A monitoring check: not work, and its failures are alerts. */
  check?: boolean;
}

export interface PoolState {
  /** The waiting line is full: new requests are turned away. */
  full: boolean;
  node: string;
  cap: number;
  busy: number;
  queued: number;
  peak: number;
  /** Memory in use and in all (MB), where it is limited. */
  mem?: { used: number; of: number };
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
  /** The result is known; the answer is still on its way back. */
  | { k: "mark"; outcome: Outcome }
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
  /** The last hop ended here, at a VPN or firewall that is down, not where it was going. */
  stuck?: string;
  /** Gave up waiting in line: it goes on without a slot. */
  late?: boolean;
  /** Nodes where it occupies a worker or connection. */
  held?: string[];
  /** Connections load balancers keep open for it (see LiveSim.conns). */
  open?: string[];
}
/** A connection to another node, directly or through VPNs and firewalls (`via`). */
interface Link {
  to: string;
  forward: boolean;
  via: string[];
}
interface Pool {
  busy: number;
  queue: Proc[];
  peak: number;
  /** Memory lost to a leak since the last start (MB). */
  leaked: number;
}

const FRONT: SimRole[] = ["client", "cdn", "lb", "pass", "app"];
/** What an app server can call, or call through, to reach another app server. */
const CALLABLE: SimRole[] = ["app", "lb", "pass", "cdn"];

/** Can traffic on its way to an app server go through this node? */
const isFront = (n?: SimNode) => !!n && (FRONT.includes(n.role) || !!n.inline);
const isCallable = (n?: SimNode) => !!n && (CALLABLE.includes(n.role) || !!n.inline);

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
  /** Calls to outside services: tries that timed out, and calls given up on. */
  outside = new Map<string, { calls: number; retries: number; failed: number }>();
  now = 0;
  problems: string[] = [];
  /** Servers and databases that crashed → when they are back (Infinity: not by themselves). */
  crashed = new Map<string, number>();
  crashes = 0;
  /** Which of the crashed ones ran out of memory, and how many did so far. */
  oom = new Set<string>();
  ooms = 0;

  /** The drawing as it is; `g` also has the crashed servers down. */
  private base!: SimGraph;
  /** Servers about to crash (once the current step is over). */
  private failing = new Map<string, "load" | "memory">();
  /** Servers turning requests away: since when, and the last time. */
  private fullSince = new Map<string, { since: number; last: number }>();
  /** Per load balancer and server ("lb>server"): connections open now, and requests sent so far. */
  conns = new Map<string, { lb: string; to: string; open: number; sent: number }>();
  /** Smooth weighted turns: how much each server is owed. */
  private owed = new Map<string, number>();
  private running: Proc | null = null;
  /** The running process's wait just timed out (see Proc.late). */
  private late = false;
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
  /** Everything a node is linked to, also through tunnels (cleared with the graph). */
  private linked = new Map<string, Link[]>();
  /** Where the running process's last hop got stuck (see Proc.stuck). */
  private stuck: string | null = null;
  private nextId = 0;
  /** Next run of each scheduler, monitor and report. */
  private timers = new Map<string, number>();
  private timed: SimNode[] = [];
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
  setGraph(drawn: SimGraph, s: SimSettings) {
    this.base = drawn;
    // Switched off by hand, removed, or crashes no longer wanted.
    for (const id of this.crashed.keys()) if (!drawn.nodes.get(id)?.up || drawn.nodes.get(id)?.crash === "off") this.crashed.delete(id);
    for (const id of this.oom) if (!this.crashed.has(id)) this.oom.delete(id);
    const g = this.crashed.size ? { ...drawn, nodes: new Map([...drawn.nodes].map(([id, n]) => [id, this.crashed.has(id) ? { ...n, up: false } : n])) } : drawn;
    const fell = new Set([...g.nodes.values()].filter((n) => !n.up && this.g.nodes.get(n.id)?.up).map((n) => n.id));
    this.g = g;
    this.s = s;
    // A stopped server gives its memory back.
    for (const id of fell) this.pool(id).leaked = 0;
    this.linked.clear();
    this.problems = graphProblems(drawn);
    const apps = [...g.nodes.values()].filter((n) => n.role === "app");
    const dist = (onlyUp: boolean) => {
      const d = new Map<string, number>();
      const q: string[] = [];
      for (const a of apps) if (!onlyUp || a.up) (d.set(a.id, 0), q.push(a.id));
      while (q.length) {
        const c = q.shift()!;
        for (const e of this.nbrs(c)) {
          const n = g.nodes.get(e.to)!;
          if (!isFront(n) || d.has(e.to)) continue;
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
    this.timed = [...g.nodes.values()].filter((n) => TIMED[n.role]);
    // Requests start at the outermost client (a user in front of a browser
    // starts there and passes through the browser).
    const clients = [...g.nodes.values()].filter((n) => n.role === "client");
    this.starts = clients.filter(
      (c) => this.dAll.has(c.id) && !this.nbrs(c.id).some((e) => g.nodes.get(e.to)?.role === "client" && (this.dAll.get(e.to) ?? -1) > this.dAll.get(c.id)!),
    );
    if (!this.problems.length && !this.starts.length)
      this.problems.push("The client is not connected to an app server. Bind arrows between the icons (drag an arrow from one icon onto another).");
    if (fell.size) this.drop(fell);
    // Capacity may have grown: let waiting requests in.
    for (const [id, p] of this.pools) this.drain(id, p, this.now);
  }

  /** Start a crashed server again. */
  revive(id: string) {
    if (!this.crashed.delete(id)) return;
    this.fullSince.delete(id);
    this.setGraph(this.base, this.s);
  }
  private crash() {
    for (const [id, why] of this.failing) {
      const n = this.node(id);
      if (!n?.up) continue;
      this.crashed.set(id, n.crash === "stay" ? Infinity : this.now + (n.role === "db" ? DB_RESTART : RESTART));
      if (why === "memory") (this.oom.add(id), this.ooms++);
      this.fullSince.delete(id);
      this.crashes++;
    }
    this.failing.clear();
    this.setGraph(this.base, this.s);
  }
  /** It turned a request away, or let one wait too long: kept up for long enough, that brings it down. */
  private strain(id: string) {
    const was = this.fullSince.get(id);
    const since = was && this.now - was.last <= CALM ? was.since : this.now;
    this.fullSince.set(id, { since, last: this.now });
    if (this.node(id)?.crash !== "off" && this.now - since >= CRASH_AFTER && !this.failing.has(id)) this.failing.set(id, "load");
  }
  /** Memory in use: the requests being worked on, and what leaked. */
  private memUsed(n: SimNode, p: Pool) {
    return p.busy * n.each + p.leaked;
  }
  /** One more request took a slot: is there memory for it? */
  private fill(id: string, p: Pool) {
    p.busy++;
    p.peak = Math.max(p.peak, p.busy);
    const n = this.node(id);
    if (n?.up && n.crash !== "off" && this.memUsed(n, p) > n.mem) this.failing.set(id, "memory");
  }
  /** What happened to a node that is not up, in words. */
  private fate(id: string, otherwise: string) {
    return this.oom.has(id) ? "ran out of memory" : this.crashed.has(id) ? "crashed" : otherwise;
  }
  private down(id: string, otherwise: string) {
    return this.oom.has(id) ? "ran out of memory and is down" : this.crashed.has(id) ? "has crashed" : otherwise;
  }

  /** The waiting request that runs out of time first. */
  private nextLate(): { t: number; p: Proc; pool: Pool } | null {
    if (!this.s.timeout) return null;
    let best: { t: number; p: Proc; pool: Pool } | null = null;
    for (const pool of this.pools.values())
      for (const p of pool.queue) {
        // Background jobs have nobody waiting for them.
        const t = p.tr.job ? Infinity : p.tr.start + this.s.timeout;
        if (t < (best?.t ?? Infinity)) best = { t, p, pool };
      }
    return best;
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
    // Going faster must not wait for the next request of the old, slower rate.
    this.loopNext = every === null ? null : Math.min(Math.max(this.loopNext ?? this.now, this.now), this.now + every);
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
      out.push({ full: HAS_LINE.includes(n.role) && (p?.busy ?? 0) >= n.cap && (p?.queue.length ?? 0) >= n.line, node: n.id, cap: n.cap, busy: p?.busy ?? 0, queued: p?.queue.length ?? 0, peak: p?.peak ?? 0, ...(Number.isFinite(n.mem) ? { mem: { used: p ? this.memUsed(n, p) : 0, of: n.mem } } : {}) });
    }
    return out;
  }

  /** Run events up to simulated time t. */
  advance(t: number) {
    for (let guard = 0; guard < 200000; guard++) {
      const nextLoop = this.loopNext ?? Infinity;
      const nextEv = this.heap.length ? this.heap[0].t : Infinity;
      const timer = this.nextTimer();
      const late = this.nextLate();
      const back = Math.min(Infinity, ...this.crashed.values());
      const next = Math.min(nextLoop, nextEv, timer?.t ?? Infinity, late?.t ?? Infinity, back);
      if (next === Infinity || next > t) break;
      if (back === next) {
        this.now = Math.max(this.now, next);
        for (const [id, at] of [...this.crashed]) if (at <= next) this.revive(id);
        continue;
      }
      if (late && late.t === next) {
        // Its time may have run out before it got in line.
        this.now = Math.max(this.now, next);
        late.pool.queue.splice(late.pool.queue.indexOf(late.p), 1);
        const w = late.p.tr.segs[late.p.tr.segs.length - 1];
        if (w?.k === "at" && w.wait) w.t1 = this.now;
        late.p.late = true;
        this.push(this.now, late.p);
        continue;
      }
      if (timer && timer.t === next) {
        this.now = next;
        this.timers.set(timer.n.id, next + timer.n.every);
        this.tick(timer.n, next);
        continue;
      }
      if (nextLoop <= nextEv) {
        this.now = nextLoop;
        this.spawn(nextLoop);
        this.loopNext = nextLoop + this.loopEvery;
        continue;
      }
      const { t: et, p } = this.pop();
      this.now = et;
      this.step(p, et);
      if (this.failing.size) this.crash();
    }
    if (Number.isFinite(t)) this.now = Math.max(this.now, t);
    // Loop mode runs forever: forget old finished requests.
    if (this.reqs.length > 400) this.reqs = this.reqs.filter((r) => r.end === Infinity || r.end > this.now - 2000);
    if (this.jobs.length > 200) this.jobs = this.jobs.filter((r) => r.end === Infinity || r.end > this.now - 2000);
    if (this.done.length > 400) this.done = this.done.slice(-200);
  }

  // ---- internals

  /** The scheduler, monitor or report due next (they run while there is user traffic). */
  private nextTimer(): { t: number; n: SimNode } | null {
    if (!this.timed.length || this.problems.length || (this.loopNext === null && this.sent === this.ok + this.failed)) return null;
    let best: { t: number; n: SimNode } | null = null;
    for (const n of this.timed) {
      const due = this.timers.get(n.id);
      // First run (or first after a quiet spell): shortly after traffic starts.
      const t = due === undefined || due < this.now ? this.now + (due === undefined ? n.every / 2 : 0) : due;
      if (t !== due) this.timers.set(n.id, t);
      if (!best || t < best.t) best = { t, n };
    }
    return best;
  }
  private tick(n: SimNode, t: number) {
    if (!n.up) return;
    const gen = n.role === "cron" ? this.cronRun(n) : n.role === "monitor" ? this.scrape(n) : this.report(n);
    const tr: ReqTrace = { id: this.jobs.length, start: t, end: Infinity, segs: [], job: true, ...(n.role === "monitor" ? { check: true } : {}) };
    this.jobs.push(tr);
    this.push(t, { gen, tr, at: n.id });
  }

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
    return this.links(id)
      .filter((l) => this.node(l.to)?.role === r)
      .map((l) => this.end(l));
  }
  /** The node at the end of a link; not up when a tunnel on the way is down. */
  private end(l: Link): SimNode {
    const n = this.node(l.to)!;
    return n.up && !l.via.every((v) => this.up(v)) ? { ...n, up: false } : n;
  }
  /**
   * Direct neighbours first, then the nodes behind pass-through ones (app →
   * VPN → database). Arrows must run the same way all along: two things that
   * both hang off a firewall are not connected to each other.
   */
  private links(id: string): Link[] {
    let out = this.linked.get(id);
    if (out) return out;
    out = this.nbrs(id).map((e) => ({ to: e.to, forward: e.forward, via: [] }));
    const seen = new Set([id, ...out.map((l) => l.to)]);
    for (const forward of [true, false]) {
      const q = out.filter((l) => l.forward === forward && !l.via.length && this.node(l.to)?.role === "pass");
      const been = new Set(q.map((l) => l.to));
      while (q.length) {
        const l = q.shift()!;
        for (const e of this.nbrs(l.to)) {
          if (e.forward !== forward || e.to === id || been.has(e.to)) continue;
          been.add(e.to);
          const next = { to: e.to, forward, via: [...l.via, l.to] };
          if (this.node(e.to)?.role === "pass") q.push(next);
          if (!seen.has(e.to)) (seen.add(e.to), out.push(next));
        }
      }
    }
    this.linked.set(id, out);
    return out;
  }
  /** Tunnels to go through between two nodes, in order. */
  private between(a: string, b: string): string[] {
    const there = this.links(a).find((l) => l.to === b);
    if (there) return there.via;
    return [...(this.links(b).find((l) => l.to === a)?.via ?? [])].reverse();
  }
  /** Right after a hop: the failure if a tunnel on the way was down. */
  private cut(from: string, to: string): Served | null {
    const at = this.stuck;
    return at ? { outcome: "fail", failedAt: at, error: `${this.L(at)} is down: ${this.L(from)} cannot reach ${this.L(to)}.`, via: this.L(from) } : null;
  }

  private spawn(t: number) {
    if (this.problems.length || !this.starts.length) return;
    const client = this.starts[this.nextId % this.starts.length];
    const write = this.rand() * 100 < this.s.writes;
    const tr: ReqTrace = { id: this.nextId++, start: t, end: Infinity, segs: [], rw: write ? "W" : "R" };
    this.reqs.push(tr);
    this.sent++;
    this.push(t, { gen: this.request(client.id, write), tr, at: client.id });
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
        if (visited.has(e.to) || !isFront(this.node(e.to))) continue;
        visited.add(e.to);
        q.push(e.to);
      }
    }
    return false;
  }

  /** Of the healthy ones: those not on standby, or the standbys when nothing else is left. */
  private active(ids: string[]): string[] {
    const on = ids.filter((id) => !this.node(id)?.standby);
    return on.length ? on : ids;
  }
  private ready(xs: SimNode[]): SimNode[] {
    const up = xs.filter((x) => x.up);
    const on = up.filter((x) => !x.standby);
    return on.length ? on : up;
  }

  private pick(cur: string, seen: Set<string>): string | null {
    const cand = this.nbrs(cur)
      .map((e) => e.to)
      .filter((id) => !seen.has(id) && this.dAll.has(id));
    if (!cand.length) return null;
    const up = cand.filter((id) => this.dUp.has(id));
    const pool = up.length ? up : cand;
    const d = up.length ? this.dUp : this.dAll;
    // A load balancer spreads over every neighbour that leads on towards an
    // app server: the closer ones, plus any it has an arrow to that gets there
    // by its own route, however long (DNS → server, DNS → K8s Service → pod).
    // Never sideways into a node whose only way back is through the balancer
    // (monitoring, logging…): that is a dead end, not a failure.
    const here = d.get(cur);
    const fwd = new Set(this.nbrs(cur).filter((e) => e.forward).map((e) => e.to));
    const onward = here === undefined ? pool : pool.filter((id) => d.get(id)! < here || (fwd.has(id) && this.reaches(id, seen, up.length > 0)));
    // Standbys wait until nothing else gets there.
    const lb = this.node(cur)?.role === "lb";
    const open = this.active(lb && onward.length ? onward : pool);
    const best = Math.min(...open.map((id) => d.get(id)!));
    const ties = lb ? open : open.filter((id) => d.get(id) === best);
    return lb ? this.balance(cur, cur, ties) : this.turn(cur, ties);
  }

  /** The server a load balancer sends the next request to. */
  private balance(lb: string, key: string, ids: string[]): string | null {
    const on = ids.filter((id) => this.node(id)!.weight > 0);
    const xs = on.length ? on : ids;
    const w = (id: string) => (on.length ? this.node(id)!.weight : 1);
    const name = (id: string) => `${lb}>${id}`;
    let to: string | null;
    if (this.node(lb)?.balance === "least") {
      const load = (id: string) => (this.conns.get(name(id))?.open ?? 0) / w(id);
      const least = Math.min(...xs.map(load));
      to = this.turn(key, xs.filter((id) => load(id) === least));
    } else if (xs.every((id) => w(id) === w(xs[0]))) to = this.turn(key, xs);
    else {
      // Smooth weighted round robin, as nginx does it: 3 to 1 gives A A B A.
      let total = 0;
      to = xs[0];
      for (const id of xs) {
        total += w(id);
        this.owed.set(name(id), (this.owed.get(name(id)) ?? 0) + w(id));
        if (this.owed.get(name(id))! > this.owed.get(name(to))!) to = id;
      }
      this.owed.set(name(to), this.owed.get(name(to))! - total);
    }
    if (to === null) return null;
    const c = this.conns.get(name(to)) ?? { lb, to, open: 0, sent: 0 };
    c.open++;
    c.sent++;
    this.conns.set(name(to), c);
    (this.running!.open ??= []).push(name(to));
    return to;
  }
  /** The answer is back: the balancers' connections close, down to the first `keep`. */
  private hangUp(p: Proc, keep = 0) {
    while ((p.open?.length ?? 0) > keep) this.conns.get(p.open!.pop()!)!.open--;
  }

  /**
   * Arrows drawn from an app server to another one (directly or through a
   * balancer) are calls it makes. Arrows that lead back round to the caller
   * are left out: calls must end, and pools waiting on each other would jam.
   */
  private callMap() {
    const fwd = (id: string) => this.nbrs(id).filter((e) => e.forward && isCallable(this.node(e.to))).map((e) => e.to);
    const reach = new Map<string, Set<string>>();
    for (const n of this.g.nodes.values()) {
      if (!isCallable(n)) continue;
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
    const up = this.active(all.filter((x) => this.callable(x)));
    const xs = up.length ? up : all;
    return this.node(id)?.role === "lb" && xs.length ? this.balance(id, `call:${id}`, xs) : this.turn(`call:${id}`, xs);
  }
  /**
   * Call the servers and Services `from` leads on to: one of those every
   * request needs (they take turns), then each that only some requests need.
   */
  private *callOn(from: string, all: string[], write: boolean): Generator<Act, Served | null, void> {
    const some = all.filter((x) => this.node(x)!.share < 100);
    const main = all.filter((x) => !some.includes(x));
    const up = this.active(main.filter((x) => this.callable(x)));
    const next = this.turn(`call:${from}`, up.length ? up : main);
    const got = next ? yield* this.call(from, next, write) : null;
    if (got?.outcome === "fail") return got;
    for (const x of some) {
      if (this.rand() * 100 >= this.node(x)!.share) continue;
      const bad = yield* this.call(from, x, write);
      if (bad.outcome === "fail") return bad;
    }
    return got;
  }
  /** How busy a background worker is (a Deployment: its least busy running pod). */
  private load(id: string): number {
    const n = this.node(id);
    if (n?.pods) return Math.min(...n.pods.filter((p) => this.up(p)).map((p) => this.load(p)));
    const p = this.pools.get(id);
    return ((p?.busy ?? 0) + (p?.queue.length ?? 0)) / (n?.cap || 1);
  }
  /** The running worker with the most room; they take turns when equal. */
  private freest(key: string, ids: string[]): string | null {
    const up = ids.filter((id) => this.up(id));
    const least = Math.min(...up.map((id) => this.load(id)));
    return this.turn(`job:${key}`, up.filter((id) => this.load(id) === least));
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
  private *query(app: string, target: SimNode, write: boolean, ms?: number): Generator<Act, Served | null, void> {
    const rw = write ? "W" : "R";
    const what = write ? "writes" : "reads";
    const path = [app];
    let db: SimNode | null = target;
    const fail = (at: string, error: string): Served => ({ outcome: "fail", failedAt: at, error, via: this.L(app) });
    if (target.role === "proxy") {
      yield { k: "hop", to: target.id, rw };
      path.push(target.id);
      const cut = this.cut(app, target.id);
      if (cut) {
        yield { k: "work", ms: 1 };
        yield* this.back(path);
        return cut;
      }
      if (!this.up(target.id)) {
        yield { k: "work", ms: 1 };
        yield* this.back(path);
        return fail(target.id, `${this.L(target.id)} is down: ${this.L(app)} cannot reach any database.`);
      }
      yield { k: "work", ms: target.ms };
      db = this.route(this.node(target.id) ?? target, write);
      if (!db) {
        yield* this.back(path);
        const none = !this.near(target.id, "db").length;
        return fail(
          target.id,
          none ? `${this.L(target.id)} has no database connected to it.` : write ? `${this.L(target.id)} has no primary database it can reach: writes fail.` : `${this.L(target.id)} has no database it can reach for reads.`,
        );
      }
    }
    yield { k: "hop", to: db.id, rw };
    path.push(db.id);
    const cut = this.cut(path[path.length - 2], db.id);
    if (cut) {
      yield { k: "work", ms: 1 };
      yield* this.back(path);
      return { ...cut, via: this.L(app) };
    }
    if (!this.up(db.id)) {
      // Told now: it may be back by the time the answer is.
      const bad = fail(db.id, `${this.dbName(db.id)} ${this.down(db.id, "is down")}: ${what} from ${this.L(app)} fail.`);
      yield { k: "work", ms: 1 };
      yield* this.back(path);
      return bad;
    }
    const pl = this.pool(db.id);
    const { line } = this.node(db.id)!;
    if (pl.busy >= this.cap(db.id) && pl.queue.length >= line) {
      this.strain(db.id);
      yield { k: "work", ms: 1 };
      yield* this.back(path);
      return fail(db.id, `${this.dbName(db.id)} has too many connections: all ${this.cap(db.id)} are busy and its waiting line of ${line} is full.`);
    }
    yield { k: "acq" };
    if (this.late) {
      this.strain(db.id);
      yield* this.back(path);
      return { ...this.gaveUp(db.id, "connection"), via: this.L(app) };
    }
    // Went down while this query waited for a connection.
    if (!this.up(db.id)) {
      yield { k: "rel", node: db.id };
      yield* this.back(path);
      return fail(db.id, `${this.dbName(db.id)} ${this.fate(db.id, "went down")} while ${what} from ${this.L(app)} waited for a connection.`);
    }
    yield { k: "work", ms: ms ?? this.node(db.id)?.ms ?? 12 };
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
    const cut = this.cut(app, store.id);
    const up = !cut && this.up(store.id);
    yield { k: "work", ms: up ? store.ms : 1 };
    yield { k: "hop", to: app, back: true };
    return cut ?? (up ? null : { outcome: "fail", failedAt: store.id, error: `${this.L(store.id)} is down: ${write ? "uploads" : "file reads"} from the app fail.`, via: this.L(app) });
  }

  /** Call another app server (through balancers on the way) and come back. */
  private *call(from: string, first: string, write: boolean): Generator<Act, Served, void> {
    const me = this.running!;
    const open = me.open?.length ?? 0;
    const r = yield* this.callThrough(from, first, write);
    this.hangUp(me, open);
    return r;
  }
  private *callThrough(from: string, first: string, write: boolean): Generator<Act, Served, void> {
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
        const why = this.down(nx, "is down or not ready");
        yield { k: "work", ms: 1 };
        yield* this.back(path);
        return { outcome: "fail", failedAt: nx, error: `${this.L(nx)} ${why}; ${this.L(prev)} calls it.`, via: this.L(from) };
      }
      if (n.role === "app") break;
      if (n.ms) yield { k: "work", ms: n.ms };
      nx = this.nextCall(nx);
    }
    const r = yield* this.serve(path[path.length - 1], write);
    yield* this.back(path);
    return r;
  }

  private gaveUp(at: string, what: string): Served {
    const ms = this.s.timeout;
    return { outcome: "fail", failedAt: at, error: `Timed out (504): no free ${what} at ${this.L(at)} within ${ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`}.` };
  }

  /** Handle a request at an app server: call on, then cache, database, files and queue. */
  private *serve(app: string, write: boolean): Generator<Act, Served, void> {
    const pl = this.pool(app);
    const { line } = this.node(app)!;
    if (pl.busy >= this.cap(app) && pl.queue.length >= line) {
      this.strain(app);
      yield { k: "work", ms: 1 };
      return { outcome: "fail", failedAt: app, error: `${this.L(app)} is overloaded (503): all its workers are busy and its waiting line of ${line} is full.` };
    }
    yield { k: "acq" };
    if (this.late) return this.gaveUp(app, "worker");
    // Went down while this request waited for a worker.
    if (!this.up(app)) {
      yield { k: "rel", node: app };
      return { outcome: "fail", failedAt: app, error: `${this.L(app)} ${this.fate(app, "went down")} while the request waited for a free worker.` };
    }
    yield { k: "work", ms: this.node(app)?.ms ?? 11 };
    const r = yield* this.handle(app, write);
    yield { k: "rel", node: app };
    return r;
  }

  /** Sign-in services to ask at this node (not the ones traffic passes through). */
  private *signIn(at: string): Generator<Act, Served | null, void> {
    // On the way in, a VPN or firewall asks for itself when the request gets there.
    const direct = this.nbrs(at).map((e) => e.to);
    const all = this.near(at, "auth").filter((n) => !n.inline && (this.node(at)?.role === "app" || direct.includes(n.id)));
    const a = this.turn(`au:${at}`, all.filter((n) => n.up)) ?? all[0];
    if (!a) return null;
    yield { k: "hop", to: a.id };
    const cut = this.cut(at, a.id);
    const up = !cut && this.up(a.id);
    yield { k: "work", ms: up ? a.ms : 1 };
    yield { k: "hop", to: at, back: true };
    return cut ?? (up ? null : { outcome: "fail", failedAt: a.id, error: `${this.L(a.id)} is down: nobody can be signed in.`, via: this.L(at) });
  }

  /** App → search engine and back. */
  private *find(app: string, n: SimNode): Generator<Act, Served | null, void> {
    yield { k: "hop", to: n.id };
    const cut = this.cut(app, n.id);
    const up = !cut && this.up(n.id);
    yield { k: "work", ms: up ? n.ms : 1 };
    yield { k: "hop", to: app, back: true };
    return cut ?? (up ? null : { outcome: "fail", failedAt: n.id, error: `${this.L(n.id)} is down: searches fail, the rest keeps working.`, via: this.L(app) });
  }

  /** Call an outside service: a try that times out is made again. */
  private *outsideCall(from: string, n: SimNode): Generator<Act, Served | null, void> {
    const st = this.outside.get(n.id) ?? { calls: 0, retries: 0, failed: 0 };
    this.outside.set(n.id, st);
    st.calls++;
    let cut: Served | null = null;
    for (let i = 1; i <= TRIES; i++) {
      const now = this.node(n.id) ?? n;
      yield { k: "hop", to: n.id };
      cut = this.cut(from, n.id);
      const bad = !!cut || !this.up(n.id) || this.rand() * 100 < now.fail;
      if (!cut && Number.isFinite(now.cap)) {
        yield { k: "acq" };
        if (this.late) {
          yield { k: "hop", to: from, back: true };
          st.failed++;
          return { ...this.gaveUp(n.id, "slot"), via: this.L(from) };
        }
        yield { k: "work", ms: bad ? now.ms * TIMEOUT_X : now.ms };
        yield { k: "rel", node: n.id };
      } else yield { k: "work", ms: bad ? now.ms * TIMEOUT_X : now.ms };
      yield { k: "hop", to: from, back: true };
      if (!bad) return null;
      if (i < TRIES) st.retries++;
    }
    st.failed++;
    if (cut) return cut;
    return { outcome: "fail", failedAt: n.id, error: `${this.L(n.id)} timed out ${TRIES} times${this.up(n.id) ? "" : " (it is down)"}.`, via: this.L(from) };
  }

  private *lost(why: Served): Generator<Act, void, void> {
    yield { k: "end", ...why };
  }
  /** Every consumer of a broker gets its own copy of a message. */
  private *publish(b: string): Generator<Act, void, void> {
    if (!this.up(b)) return yield { k: "end", outcome: "fail", failedAt: b, error: `${this.L(b)} is down: the event is lost.` };
    const to = [...new Set(this.links(b).filter((e) => ["worker", "queue", "ws"].includes(this.node(e.to)!.role) || (e.forward && this.node(e.to)!.role === "app")).map((e) => e.to))];
    if (!to.length) return yield { k: "end", outcome: "fail", failedAt: b, error: `${this.L(b)} has no consumer connected to it.` };
    for (const c of to) yield { k: "job", gen: () => this.consume(b, c) };
    yield { k: "end", outcome: "db" };
  }
  private *consume(from: string, id: string): Generator<Act, void, void> {
    const role = this.node(id)?.role;
    yield { k: "hop", to: id };
    const cut = this.cut(from, id);
    if (cut) {
      yield { k: "work", ms: 1 };
      return yield { k: "end", ...cut };
    }
    if (!this.up(id)) {
      yield { k: "work", ms: 1 };
      return yield { k: "end", outcome: "fail", failedAt: id, error: role === "ws" ? `${this.L(id)} is down: live updates do not reach the users.` : `${this.L(id)} is down: work from ${this.L(from)} is not done.` };
    }
    if (role === "ws") return yield* this.live(id);
    if (role === "queue") return yield* this.emailJob(id);
    if (role === "broker") return yield* this.publish(id);
    yield* this.labour(id);
  }
  /** Background work at a worker or app server: its own time, then the services it is wired to. */
  private *labour(id: string, db?: SimNode): Generator<Act, void, void> {
    const crew = this.node(id)?.pods;
    if (crew) {
      const pod = this.freest(id, crew);
      if (!pod) return yield { k: "end", outcome: "fail", failedAt: id, error: `${this.L(id)} has no running pod: the job is not done.` };
      yield { k: "hop", to: pod };
      id = pod;
    }
    yield { k: "acq" };
    if (!this.up(id)) {
      yield { k: "rel", node: id };
      return yield { k: "end", outcome: "fail", failedAt: id, error: `${this.L(id)} went down while the job waited.` };
    }
    yield { k: "work", ms: this.node(id)?.ms ?? 15 };
    const bad = this.node(id)?.role === "worker" ? yield* this.chores(id) : db ? yield* this.query(id, db, true) : null;
    yield { k: "rel", node: id };
    yield { k: "end", ...(bad ?? { outcome: "db" as const }) };
  }

  /** What a background worker does for a job: call the services it needs, then save the file and the result. */
  private *chores(id: string): Generator<Act, Served | null, void> {
    const servers = [...new Set(this.nbrs(id).filter((e) => e.forward && (this.node(e.to)!.role === "app" || this.calls.get(e.to)?.length)).map((e) => e.to))];
    const got = yield* this.callOn(id, servers, false);
    if (got?.outcome === "fail") return got;
    const ext = this.near(id, "ext")[0] ?? this.near(id, "ai")[0];
    const late = ext ? yield* this.outsideCall(id, ext) : null;
    if (late) return late;
    const stores = this.near(id, "store");
    const store = stores.find((x) => x.up) ?? stores[0];
    const lost = store ? yield* this.files(id, store, true) : null;
    if (lost) return lost;
    const db = this.jobDb(id);
    return db ? yield* this.query(id, db, true) : null;
  }
  /** Where background work writes: through the DB proxy if there is one, else a primary. */
  private jobDb(id: string): SimNode | undefined {
    return this.near(id, "proxy")[0] ?? this.near(id, "db").sort((a, b) => Number(a.db === "replica") - Number(b.db === "replica"))[0];
  }

  /** A live update pushed to the clients: straight to connected ones, else back along the way they came in. */
  private *live(ws: string): Generator<Act, void, void> {
    if (!this.up(ws)) return yield { k: "end", outcome: "fail", failedAt: ws, error: `${this.L(ws)} is down: live updates do not reach the users.` };
    yield { k: "work", ms: this.node(ws)?.ms ?? 1 };
    const direct = this.near(ws, "client");
    if (direct.length) {
      for (const c of direct.slice(1)) yield { k: "job", gen: () => this.deliver([c.id]) };
      return yield* this.deliver([direct[0].id]);
    }
    const from = new Map<string, string>([[ws, ""]]);
    const q = [ws];
    while (q.length) {
      const c = q.shift()!;
      if (this.node(c)!.role === "client") {
        const path: string[] = [];
        for (let x = c; x !== ws; x = from.get(x)!) path.unshift(x);
        return yield* this.deliver(path);
      }
      for (const e of this.nbrs(c)) if (!from.has(e.to) && isFront(this.node(e.to)) && this.up(e.to)) (from.set(e.to, c), q.push(e.to));
    }
    yield { k: "end", outcome: "fail", failedAt: ws, error: `${this.L(ws)} has no way to reach a client.` };
  }
  private *deliver(path: string[]): Generator<Act, void, void> {
    for (const id of path) {
      yield { k: "hop", to: id };
      if (this.stuck) return yield { k: "end", outcome: "fail", failedAt: this.stuck, error: `${this.L(this.stuck)} is down: live updates do not reach the users.` };
    }
    yield { k: "end", outcome: "db" };
  }

  /** The scheduler starts one job, taking turns over what it is wired to. */
  private *cronRun(n: SimNode): Generator<Act, void, void> {
    const all = this.links(n.id).filter((e) => e.forward || this.node(e.to)!.role !== "app").map((e) => this.end(e));
    const c = this.turn(`cr:${n.id}`, all.filter((x) => ["app", "worker", "queue", "broker"].includes(x.role)));
    yield { k: "work", ms: n.ms };
    if (!c) return yield { k: "end", outcome: "fail", failedAt: n.id, error: `${this.L(n.id)} has no server, worker or queue to start a job on.` };
    if (c.role === "queue" || c.role === "broker" || !c.up) return yield* this.consume(n.id, c.id);
    yield { k: "hop", to: c.id };
    yield* this.labour(c.id, this.jobDb(c.id));
  }

  /** Monitoring asks one node after the other how it is doing. */
  private *scrape(n: SimNode): Generator<Act, void, void> {
    const c = this.turn(`mo:${n.id}`, [...new Set(this.links(n.id).map((e) => e.to))]);
    if (!c) return yield { k: "end", outcome: "db" };
    yield { k: "hop", to: c };
    const cut = this.cut(n.id, c);
    const up = !cut && this.up(c);
    yield { k: "work", ms: 1 };
    yield { k: "hop", to: n.id, back: true };
    yield up ? { k: "end", outcome: "db" } : { k: "end", outcome: "fail", failedAt: c, error: cut?.error ?? `${this.L(c)} does not answer.`, via: this.L(n.id) };
  }

  /** A report: one heavy read, from a replica if there is one. */
  private *report(n: SimNode): Generator<Act, void, void> {
    const dbs = this.near(n.id, "db").sort((a, b) => Number(b.db === "replica") - Number(a.db === "replica"));
    const db = this.near(n.id, "proxy")[0] ?? dbs.find((d) => d.up) ?? dbs[0];
    if (!db) return yield { k: "end", outcome: "db" };
    const bad = yield* this.query(n.id, db, false, n.ms);
    yield { k: "end", ...(bad ?? { outcome: "db" as const }) };
  }

  private *handle(app: string, write: boolean): Generator<Act, Served, void> {
    const denied = yield* this.signIn(app);
    if (denied) return denied;
    const down = yield* this.callOn(app, this.calls.get(app) ?? [], write);
    if (down?.outcome === "fail") return down;
    // Some reads are searches: the search engine answers those by itself.
    const engines = this.near(app, "search");
    const engine = this.turn(`se:${app}`, engines.filter((x) => x.up)) ?? engines[0];
    if (engine && !write && this.rand() * 100 < engine.share) return (yield* this.find(app, engine)) ?? { outcome: "db" };
    for (const n of [...this.near(app, "ai"), ...this.near(app, "ext")]) {
      if (this.rand() * 100 >= n.share) continue;
      const bad = yield* this.outsideCall(app, n);
      if (bad) return bad;
    }
    const cache = this.near(app, "cache").find((c) => c.up);
    // An app wired to a proxy talks to its databases through it.
    const proxies = this.near(app, "proxy");
    const db: SimNode | undefined = this.turn(`px:${app}`, this.ready(proxies)) ?? proxies[0] ?? this.near(app, "db")[0];
    const stores = this.near(app, "store");
    const store = this.turn(`st:${app}`, stores.filter((x) => x.up)) ?? stores[0];
    let outcome: Outcome = down && !cache && !db && !store ? down.outcome : "db";
    let hit = false;
    if (cache && !write) {
      yield { k: "hop", to: cache.id };
      yield { k: "work", ms: cache.ms };
      yield { k: "hop", to: app, back: true };
      hit = this.rand() * 100 < this.s.cacheHit;
    }
    if (hit) outcome = "hit";
    else if (!write) {
      const bad = db ? yield* this.query(app, db, false) : store ? yield* this.files(app, store, false) : null;
      if (bad) return bad;
    }
    const q = this.near(app, "queue")[0];
    if (write) {
      const bad = (db ? yield* this.query(app, db, true) : null) ?? (store ? yield* this.files(app, store, true) : null);
      if (bad) return bad;
      if (q && q.up) {
        yield { k: "hop", to: q.id };
        yield { k: "work", ms: q.ms };
        yield { k: "job", gen: () => this.emailJob(q.id) };
        yield { k: "hop", to: app, back: true };
      }
      for (const b of this.near(app, "broker")) {
        // A consumer does not publish what it was sent.
        if (this.links(b.id).some((e) => e.forward && e.to === app) && !this.links(app).some((e) => e.forward && e.to === b.id)) continue;
        yield { k: "hop", to: b.id };
        const cut = this.cut(app, b.id);
        yield { k: "work", ms: b.ms };
        yield { k: "job", gen: () => (cut ? this.lost(cut) : this.publish(b.id)) };
        yield { k: "hop", to: app, back: true };
      }
      for (const w of this.near(app, "ws")) yield { k: "job", gen: () => this.consume(app, w.id) };
      if (db || store || q || !down) outcome = "db";
    }
    return { outcome };
  }

  private *emailJob(queue: string): Generator<Act, void, void> {
    const w = this.freest(queue, this.near(queue, "worker").filter((n) => n.up).map((n) => n.id));
    if (!w) return yield { k: "end", outcome: "fail", failedAt: queue, error: `${this.L(queue)} has no running worker for the background job.` };
    yield { k: "hop", to: w };
    yield* this.labour(w);
  }

  /** The answer travels back to the client. */
  private *reply(path: string[], r: Served): Generator<Act, void, void> {
    yield { k: "mark", outcome: r.outcome };
    yield* this.back(path);
    yield { k: "end", ...r };
  }

  private *request(start: string, write: boolean): Generator<Act, void, void> {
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
      const denied = yield* this.signIn(cur);
      if (denied) {
        return yield* this.reply(path, denied);
      }
      const nx = this.pick(cur, seen);
      if (!nx) {
        return yield* this.reply(path, { outcome: "fail", failedAt: cur, error: `No route from ${this.L(cur)} to an app server: no arrow from it leads to one.` });
      }
      yield { k: "hop", to: nx };
      path.push(nx);
      seen.add(nx);
      cur = nx;
      const n = this.node(cur);
      if (!n || !n.up) {
        const why = this.down(cur, "is down or not ready");
        yield { k: "work", ms: 1 };
        const prev = path[path.length - 2];
        return yield* this.reply(path, {
          outcome: "fail",
          failedAt: cur,
          error: `${this.L(cur)} ${why}; ${this.L(prev)} sent the request there${
            this.node(prev)?.role === "lb" ? " because no healthy server was left" : ""
          }.`,
        });
      }
      if (n.role !== "app" && n.ms) yield { k: "work", ms: n.ms };
      if (n.role === "cdn" && this.rand() * 100 < this.s.edgeHit) {
        return yield* this.reply(path, { outcome: "edge" });
      }
    }
    yield* this.reply(path, yield* this.serve(cur, write));
  }

  private pool(id: string) {
    let p = this.pools.get(id);
    if (!p) this.pools.set(id, (p = { busy: 0, queue: [], peak: 0, leaked: 0 }));
    return p;
  }
  private cap(id: string) {
    return this.node(id)?.cap ?? Infinity;
  }
  /** Hand free slots to waiting requests. */
  private drain(id: string, p: Pool, t: number) {
    while (p.queue.length && p.busy < this.cap(id)) {
      const nx = p.queue.shift()!;
      this.fill(id, p);
      (nx.held ??= []).push(id);
      const w = nx.tr.segs[nx.tr.segs.length - 1];
      if (w && w.k === "at" && w.wait) w.t1 = t;
      this.push(t, nx);
    }
  }

  /** Nodes that just went down take the requests they were working on with them. */
  private drop(fell: Set<string>) {
    const lost = (p: Proc) => {
      const last = p.tr.segs[p.tr.segs.length - 1];
      // Waiting in line there: told so when its turn comes.
      return p.held?.find((id) => fell.has(id)) ?? (fell.has(p.at) && last?.k === "at" && !last.wait ? p.at : undefined);
    };
    const gone: [Proc, string][] = [];
    const stays = (p: Proc) => {
      const at = lost(p);
      if (at) gone.push([p, at]);
      return !at;
    };
    // Sorted by time is a valid heap.
    this.heap = this.heap.filter((h) => stays(h.p)).sort((a, b) => a.t - b.t || a.seq - b.seq);
    for (const pl of this.pools.values()) pl.queue = pl.queue.filter(stays);
    for (const [p, at] of gone) {
      for (const id of p.held ?? []) this.pool(id).busy = Math.max(0, this.pool(id).busy - 1);
      p.held = [];
      for (const seg of p.tr.segs) seg.t1 = Math.min(seg.t1, Math.max(seg.t0, this.now));
      p.tr.outcome = "fail";
      p.tr.failedAt = at;
      p.tr.error = `${this.L(at)} ${this.fate(at, "went down")} while working on the request.`;
      this.finish(p, this.now);
    }
  }

  private finish(p: Proc, t: number) {
    p.tr.end = t;
    this.hangUp(p);
    if (!p.tr.outcome) p.tr.outcome = "db";
    if (p.tr.job) return;
    if (p.tr.outcome === "fail") this.failed++;
    else this.ok++;
    this.done.push(p.tr);
  }

  private hopMs(a: string, b: string) {
    return this.node(a)?.role === "client" || this.node(b)?.role === "client" ? 8 : 2;
  }

  private step(p: Proc, t: number) {
    for (let guard = 0; guard < 10000; guard++) {
      this.stuck = p.stuck ?? null;
      this.late = !!p.late;
      this.running = p;
      p.late = false;
      const r = p.gen.next();
      if (r.done) {
        this.finish(p, t);
        return;
      }
      const a = r.value;
      switch (a.k) {
        case "hop": {
          p.stuck = undefined;
          let at = t;
          for (const to of [...this.between(p.at, a.to), a.to]) {
            const e = this.nbrs(p.at).find((x) => x.to === to);
            // Way back out of a tunnel: the same arrow, looked up from the other end.
            const r2 = e ? undefined : this.nbrs(to).find((x) => x.to === p.at);
            const d = this.hopMs(p.at, to);
            p.tr.segs.push({ k: "hop", from: p.at, to, arrow: (e ?? r2)?.arrow || null, forward: e ? e.forward : r2 ? !r2.forward : true, t0: at, t1: at + d, back: !!a.back, ...(a.rw ? { rw: a.rw } : {}) });
            p.at = to;
            at += d;
            if (to === a.to || a.back) continue;
            const n = this.node(to);
            if (!n?.up) {
              p.stuck = to;
              break;
            }
            if (n.ms) p.tr.segs.push({ k: "at", node: to, t0: at, t1: (at += n.ms), wait: false });
          }
          return this.push(at, p);
        }
        case "work":
          p.tr.segs.push({ k: "at", node: p.at, t0: t, t1: t + a.ms, wait: false });
          return this.push(t + a.ms, p);
        case "acq": {
          const pl = this.pool(p.at);
          if (pl.busy < this.cap(p.at)) {
            this.fill(p.at, pl);
            (p.held ??= []).push(p.at);
            break;
          }
          pl.queue.push(p);
          p.tr.segs.push({ k: "at", node: p.at, t0: t, t1: Infinity, wait: true });
          return;
        }
        case "rel": {
          const pl = this.pool(a.node);
          pl.busy = Math.max(0, pl.busy - 1);
          const slot = p.held?.lastIndexOf(a.node) ?? -1;
          if (slot >= 0) p.held!.splice(slot, 1);
          if (this.up(a.node)) pl.leaked += this.node(a.node)!.leak;
          this.drain(a.node, pl, t);
          break;
        }
        case "job": {
          const tr: ReqTrace = { id: this.jobs.length, start: t, end: Infinity, segs: [], job: true };
          this.jobs.push(tr);
          this.push(t, { gen: a.gen(), tr, at: p.at });
          break;
        }
        case "mark":
          p.tr.outcome = a.outcome;
          break;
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
  const doneJobs = jobs.filter((j) => j.end !== Infinity && !j.check && j.segs.length);
  if (doneJobs.length) parts.push(`${doneJobs.length} job${doneJobs.length === 1 ? "" : "s"} ran in the background.`);
  return parts.join(" ");
}

/**
 * Nodes switched off in the simulation ("Down"): the nodes (with their label
 * pills), what stands inside a box that is down, and every arrow touching them, so the canvas can grey them out and
 * mark them.
 */
export function downSets(els: readonly DrawElement[]): { nodes: Set<string>; dim: Set<string> } | null {
  const down = els.filter((e) => !e.isDeleted && simCfgOf(e).up === false && roleOf(e));
  if (!down.length) return null;
  const nodes = new Set(down.map((e) => e.id));
  const dim = new Set([...nodes, ...insideDown(els).keys()]);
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
