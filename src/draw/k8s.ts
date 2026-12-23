// Kubernetes in the drawing: a cluster template (control plane + VIP, worker
// nodes holding pods, a Service in front) and a small controller that keeps
// it honest while you play with it:
//  - a worker node taken Down: its pods go "Unknown" and, if the control
//    plane still has quorum, replacements are scheduled on the live nodes;
//  - the node comes back: its stale pods are cleaned up (no rebalancing);
//  - control plane quorum lost: nothing is rescheduled;
//  - the VIP follows the first live control plane node;
//  - the Service keeps `replicas` pods; requests go only to Running pods.
// Everything is ordinary drawing elements tagged with customData.k8s.
//
// It also works without the template: a K8s Service icon told to manage pods
// (customData.k8s role "svc") runs them in any box whose simulation role is
// "K8s worker node", in the free space between what is drawn there. A
// background worker icon can do the same: it is then a Deployment without a
// Service, and its pods take jobs from the queue instead of requests.

import type { BinaryFiles, DrawElement, ImageElement, ItemStyle, LinearElement, TextElement } from "./types";
import { isoFile, isoInfo, isoNode, isoOf, recolorIso } from "./iso";
import { mutate, newImage, newLinear, newShape, newText } from "./scene";
import { randomId } from "./util";
import { boundsIntersect, commonBounds, elementBounds, type Bounds } from "./geometry";

export type K8sRole = "cp" | "vip" | "vipLink" | "node" | "svc" | "pod";
export type PodPhase = "Running" | "Creating" | "Unknown";

export interface K8sData {
  role: K8sRole;
  /** Service selector / pod label. */
  app?: string;
  /** Service: desired pods. */
  replicas?: number;
  /** Service: last rollout restart (ms); pods older than this get replaced. */
  restartAt?: number;
  /** Pod: the worker node element it runs on, and its slot there. */
  node?: string;
  slot?: number;
  phase?: PodPhase;
  /** When the pod entered its phase (ms, wall clock). */
  since?: number;
}

export const k8sOf = (el: DrawElement): K8sData | undefined => {
  const d = el.customData?.k8s as K8sData | undefined;
  return d && typeof d === "object" && typeof d.role === "string" ? d : undefined;
};
const isUp = (el: DrawElement) => (el.customData?.sim as { up?: boolean } | undefined)?.up !== false;

const BOXES = ["rectangle", "ellipse", "diamond", "frame"];
const boxRole = (el: DrawElement) => (BOXES.includes(el.type) ? (el.customData?.sim as { role?: string } | undefined)?.role : undefined);
/** A box pods can run in: the template's, or any box given the worker node role. */
export const isWorker = (el: DrawElement) => k8sOf(el)?.role === "node" || (!k8sOf(el) && boxRole(el) === "k8snode");
/** A control plane: the template's nodes, or anything given that role by hand. */
export const isControlPlane = (el: DrawElement) => k8sOf(el)?.role === "cp" || (!k8sOf(el) && (el.customData?.sim as { role?: string } | undefined)?.role === "cp");
/** A control plane VIP: the template's, or an icon given that role by hand. */
export const isVip = (el: DrawElement) => k8sOf(el)?.role === "vip" || (el.customData?.sim as { role?: string } | undefined)?.role === "vip";
/** Background work (a worker icon, or the role given by hand): its pods take jobs, not requests. */
export const runsJobs = (el: DrawElement) => {
  const role = (el.customData?.sim as { role?: string } | undefined)?.role;
  return role ? role === "worker" : isoOf(el)?.kind === "worker";
};
/** An app name as Kubernetes would take it. */
export const appName = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "app";

const POD_COLOR = "#326ce5";
/** Pods take the colour of the Service or worker icon that runs them. */
const podColor = (owner: DrawElement) => isoOf(owner)?.color ?? POD_COLOR;
const POD_W = 50;
const CREATE_MS = 1600;
const NODE_TITLE = 34;
const SLOT_W = 100,
  SLOT_H = 86;

/** Top-left of pod slot `i` inside a node box (2 per row). */
function slotPos(node: DrawElement, i: number): [number, number] {
  const cols = Math.max(1, Math.floor((node.width - 16) / SLOT_W));
  const c = i % cols,
    r = Math.floor(i / cols);
  const pad = (node.width - cols * SLOT_W) / 2;
  return [node.x + pad + c * SLOT_W + (SLOT_W - POD_W) / 2, node.y + NODE_TITLE + r * SLOT_H];
}

const podName = (app: string) =>
  `${app}-${Array.from({ length: 5 }, () => "bcdfghjklmnpqrstvwxz2456789"[Math.floor(Math.random() * 27)]).join("")}`;

/** A pod picture with its name under it, grouped. */
export function makePod(app: string, node: DrawElement, slot: number, phase: PodPhase, now: number, style: ItemStyle, color = POD_COLOR): { elements: DrawElement[]; files: BinaryFiles } {
  const { w, h, ...file } = isoFile("pod", color);
  const ph = (h / w) * POD_W;
  const [x, y] = slotPos(node, slot);
  const gid = randomId();
  const base: ItemStyle = { ...style, roughness: 0, opacity: 100, strokeStyle: "solid", fillStyle: "solid" };
  const img: ImageElement = {
    ...newImage(x, y, POD_W, ph, file.id, base),
    groupIds: [gid],
    customData: { iso: { kind: "pod", color }, k8s: { role: "pod", app, node: node.id, slot, phase, since: now } satisfies K8sData },
  };
  const t = newText(0, 0, podName(app), { ...base, fontFamily: 6, fontSize: 11, strokeColor: "#1e1e1e", textAlign: "center" });
  const label: TextElement = { ...t, x: x + POD_W / 2 - t.width / 2, y: y + ph + 2, groupIds: [gid] };
  return { elements: [img, label], files: { [file.id]: file } };
}

/** A new pod in a hand-drawn box: moved to the first gap big enough, else below everything (the box then grows). */
function placeInGap(els: DrawElement[], box: DrawElement, others: readonly DrawElement[]): DrawElement[] {
  const b = commonBounds(els)!;
  const w = b[2] - b[0] + 10,
    h = b[3] - b[1] + 10;
  const [x0, y0, x1] = elementBounds(box);
  const area = box.width * box.height;
  const taken: Bounds[] = [];
  for (const e of others) {
    if (e.id === box.id || e.width * e.height >= area) continue;
    // Arrows may run behind a pod; a loose line is a divider.
    if (e.type === "arrow" || (e.type === "line" && ((e as LinearElement).startBinding || (e as LinearElement).endBinding))) continue;
    const o = elementBounds(e);
    if (o[2] > x0 && o[0] < x1 && o[3] > y0) taken.push(o);
  }
  const room = Math.max(0, x1 - x0 - 12 - w);
  let x = x0 + (x1 - x0 - w) / 2,
    y = Math.max(y0, ...taken.map((o) => o[3])) + 6;
  search: for (let ty = y0 + 8; ty < y; ty += 6)
    for (let tx = 0; tx <= room; tx += 6) {
      const at: Bounds = [x0 + 6 + tx, ty, x0 + 6 + tx + w, ty + h];
      if (taken.some((o) => boundsIntersect(o, at))) continue;
      [x, y] = [at[0], ty];
      break search;
    }
  return els.map((e) => ({ ...e, x: e.x + x + 5 - b[0], y: e.y + y + 5 - b[1] }));
}

function arrow(a: DrawElement, b: DrawElement, style: ItemStyle, extra: Partial<LinearElement> = {}): LinearElement {
  const ax = a.x + a.width / 2,
    ay = a.y + a.height / 2,
    bx = b.x + b.width / 2,
    by = b.y + b.height / 2;
  const el: LinearElement = {
    ...newLinear("arrow", ax, ay, { ...style, roughness: 0, strokeWidth: 2, strokeStyle: "solid", roundness: "sharp", arrowType: "sharp" }),
    points: [
      [0, 0],
      [bx - ax, by - ay],
    ],
    width: Math.abs(bx - ax),
    height: Math.abs(by - ay),
    startBinding: { elementId: a.id, focus: 0, gap: 6, fixedPoint: [0.5, 0.5] },
    endBinding: { elementId: b.id, focus: 0, gap: 6, fixedPoint: [0.5, 0.5] },
    startArrowhead: null,
    endArrowhead: "arrow",
    ...extra,
  };
  a.boundElements = [...(a.boundElements ?? []), { id: el.id, type: "arrow" }];
  b.boundElements = [...(b.boundElements ?? []), { id: el.id, type: "arrow" }];
  return el;
}

function tag<T extends DrawElement>(el: T, k8s: K8sData, sim?: Record<string, unknown>): T {
  el.customData = { ...(el.customData ?? {}), k8s, ...(sim ? { sim } : {}) };
  return el;
}

/**
 * The cluster template, laid out from (x, y): users → ingress → nginx
 * Service → php-fpm Service → Redis and MySQL; jobs go php-fpm → queue →
 * worker Deployment → Gotenberg Service. The pods are spread over 3 worker
 * nodes, with the control plane (3 nodes behind a VIP) on top.
 * `taken`: app names already used in the drawing; Services with the same app
 * would share their pods, so this cluster gets names of its own.
 */
export function k8sCluster(x: number, y: number, style: ItemStyle, taken: ReadonlySet<string> = new Set(), now = Date.now()): { elements: DrawElement[]; files: BinaryFiles } {
  const files: BinaryFiles = {};
  const out: DrawElement[] = [];
  const pill = new Map<DrawElement, DrawElement>();
  const node = (kind: Parameters<typeof isoNode>[0], label: string, cx: number, top: number, color?: string) => {
    const r = isoNode(kind, label, cx, top, style, color);
    Object.assign(files, r.files);
    out.push(...r.elements);
    // Arrows from above and below stop at the label, not across it.
    pill.set(r.node, r.elements[1]);
    return r.node;
  };
  const base: ItemStyle = { ...style, roughness: 0, opacity: 100, strokeStyle: "solid", fillStyle: "solid", fontFamily: 6 };

  const title = newText(0, 0, "Kubernetes cluster", { ...base, fontSize: 28, textAlign: "left" });
  out.push({ ...title, x, y });

  let nth = 1;
  const named = (app: string) => (nth > 1 ? `${app}-${nth}` : app);
  const apps = ["nginx", "php-fpm", "worker", "gotenberg"];
  while (apps.some((a) => taken.has(named(a)))) nth++;
  const [web, php, jobs, pdf] = apps.map(named);
  // A colour for each app: its pods have it too, so it shows what runs where.
  const color: Record<string, string> = { [web]: isoInfo("svc").color, [php]: "#9775fa", [jobs]: isoInfo("worker").color, [pdf]: "#20c997" };

  // Control plane row.
  const cpY = y + 70;
  const vip = tag(node("lb", "Control plane VIP", x + 770, cpY), { role: "vip" }, { role: "none" });
  const cps = [0, 1, 2].map((i) => tag(node("k8s", `Control plane ${i + 1}`, x + 970 + i * 200, cpY), { role: "cp" }));
  out.push(tag(arrow(vip, cps[0], style, { strokeStyle: "dashed", elbowed: true }), { role: "vipLink" }));

  // Worker nodes with their pods.
  const nY = cpY + 210;
  const nodes = [0, 1, 2].map((i) => {
    const r = newShape("rectangle", x + 730 + i * 300, nY, { ...base, strokeColor: "#326ce5", backgroundColor: "#e7f0ff", strokeWidth: 2, roundness: "round" });
    const box = tag({ ...r, width: 260, height: NODE_TITLE + SLOT_H * 3 + 6 }, { role: "node" }) as DrawElement;
    const gid = randomId();
    box.groupIds = [gid];
    const t = newText(0, 0, `Worker node ${i + 1}`, { ...base, fontSize: 15, strokeColor: "#1c3d8f", textAlign: "left" });
    out.push(box, { ...t, x: box.x + 12, y: box.y + 9, groupIds: [gid] });
    return box;
  });
  // No app has all its pods on one node, so any single node can go down.
  const run = [
    [web, php, jobs, pdf],
    [web, php, jobs],
    [web, php, pdf],
  ];
  nodes.forEach((n, i) =>
    run[i].forEach((app, slot) => {
      const p = makePod(app, n, slot, "Running", now - CREATE_MS, style, color[app]);
      Object.assign(files, p.files);
      out.push(...p.elements);
    }),
  );

  // Traffic path.
  const midY = nY + 70;
  const user = node("user", "Users", x + 30, midY);
  const ing = node("ingress", "Ingress", x + 190, midY);
  const front = tag(node("svc", `Service: ${web}`, x + 375, midY, color[web]), { role: "svc", app: web, replicas: 3 });
  const back = tag(node("svc", `Service: ${php}`, x + 590, midY, color[php]), { role: "svc", app: php, replicas: 3 });
  // What php-fpm uses, and the background jobs under it.
  const redis = node("cache", "Redis", x + 590, cpY + 20);
  const db = node("database", "MySQL", x + 590, midY + 220);
  const queue = node("queue", "Queue", x + 375, midY + 220);
  const worker = tag(node("worker", `Deployment: ${jobs}`, x + 375, midY + 430), { role: "svc", app: jobs, replicas: 2 });
  const got = tag(node("svc", `Service: ${pdf}`, x + 120, midY + 430, color[pdf]), { role: "svc", app: pdf, replicas: 2 });
  const under = (n: DrawElement) => pill.get(n)!;
  out.push(
    arrow(user, ing, style),
    arrow(ing, front, style),
    arrow(front, back, style),
    arrow(back, under(redis), style),
    arrow(under(back), db, style),
    arrow(under(back), queue, style),
    arrow(under(queue), worker, style),
    arrow(worker, got, style),
    arrow(worker, under(db), style, { elbowed: true }),
  );
  return { elements: out, files };
}

// ---------------------------------------------------------------- controller

export interface K8sStatus {
  /** Control plane nodes up / total (0 total = no control plane drawn). */
  cpUp: number;
  cpTotal: number;
  quorum: boolean;
  /** Pods wanted but nowhere to run. */
  unscheduled: number;
}

export interface K8sChange {
  /** Elements replaced or added (whole elements). */
  put: DrawElement[];
  /** Element ids to delete. */
  remove: Set<string>;
  files: BinaryFiles;
  /** VIP arrows → the control plane element each should point at. */
  vips: { arrow: string; target: string }[];
}

export function k8sStatus(els: readonly DrawElement[]): K8sStatus | null {
  let any = false;
  let cpUp = 0,
    cpTotal = 0;
  for (const e of els) {
    if (e.isDeleted) continue;
    if (k8sOf(e) || isVip(e)) any = true;
    if (isControlPlane(e)) {
      cpTotal++;
      if (isUp(e)) cpUp++;
    }
  }
  if (!any) return null;
  return { cpUp, cpTotal, quorum: cpTotal === 0 || cpUp > cpTotal / 2, unscheduled: 0 };
}

/** One controller pass: what to change so the cluster matches its rules. Null when nothing to do. */
export function reconcile(els: readonly DrawElement[], now: number, style: ItemStyle): (K8sChange & { status: K8sStatus }) | null {
  const status = k8sStatus(els);
  if (!status) return null;
  const live = els.filter((e) => !e.isDeleted);
  const byId = new Map(live.map((e) => [e.id, e]));
  const nodes = live.filter(isWorker);
  const pods = live.filter((e) => k8sOf(e)?.role === "pod");
  const svcs = live.filter((e) => k8sOf(e)?.role === "svc");
  const put = new Map<string, DrawElement>();
  const remove = new Set<string>();
  const files: BinaryFiles = {};
  const groupOf = (el: DrawElement) => {
    const g = el.groupIds[el.groupIds.length - 1];
    return g ? live.filter((m) => m.groupIds.includes(g)) : [el];
  };
  const kill = (pod: DrawElement) => groupOf(pod).forEach((m) => remove.add(m.id));
  const setPhase = (pod: DrawElement, phase: PodPhase) => {
    const d = k8sOf(pod)!;
    put.set(pod.id, mutate(pod, { customData: { ...pod.customData, k8s: { ...d, phase, since: now } } }));
  };

  // Pods follow their node.
  for (const p of pods) {
    const d = k8sOf(p)!;
    const n = d.node ? byId.get(d.node) : undefined;
    if (!n || !isWorker(n)) {
      kill(p);
      continue;
    }
    const nodeUp = isUp(n);
    if (!nodeUp && d.phase !== "Unknown") setPhase(p, "Unknown");
    else if (nodeUp && d.phase === "Unknown" && status.quorum) kill(p); // node rejoined: stale pod cleaned up
    else if (nodeUp && d.phase === "Creating" && now - (d.since ?? 0) >= CREATE_MS) setPhase(p, "Running");
  }

  // Services keep their replica count (needs a working control plane).
  const served = new Set<string>();
  if (status.quorum) {
    for (const s of svcs) {
      const d = k8sOf(s)!;
      // Two Services for one app share its pods: the first one counts them.
      if (!d.app || served.has(d.app)) continue;
      served.add(d.app);
      const want = Math.max(0, Math.min(40, d.replicas ?? 0));
      const mine = pods.filter((p) => k8sOf(p)!.app === d.app && !remove.has(p.id));
      const active = mine.filter((p) => {
        const ph = (put.get(p.id) && k8sOf(put.get(p.id)!)!.phase) || k8sOf(p)!.phase;
        return ph !== "Unknown";
      });
      const phaseOf = (p: DrawElement) => k8sOf(put.get(p.id) ?? p)!.phase;
      // Rollout restart: pods started before the restart are replaced one at a
      // time (one extra pod first, then one old pod goes), so the service never
      // drops below its replicas and the new pods land on the emptiest nodes.
      const old = d.restartAt ? active.filter((p) => (k8sOf(p)!.since ?? 0) < d.restartAt! && phaseOf(p) === "Running") : [];
      const creating = active.filter((p) => phaseOf(p) === "Creating").length;
      let missing = want - active.length;
      if (old.length && want > 0) {
        if (creating) missing = Math.max(0, missing);
        else if (active.length > want) {
          // A replacement is up: retire one old pod, from the busiest node.
          // From the busiest node; on a tie, the one that just got the new pod.
          const load = (id?: string) => active.filter((p) => k8sOf(p)!.node === id).length;
          const fresh = (id?: string) => active.filter((p) => k8sOf(p)!.node === id && (k8sOf(p)!.since ?? 0) >= d.restartAt!).length;
          const victim = [...old].sort((a, b) => load(k8sOf(b)!.node) - load(k8sOf(a)!.node) || fresh(k8sOf(b)!.node) - fresh(k8sOf(a)!.node))[0];
          kill(victim);
          missing = 0;
        } else missing = want - active.length + 1;
      } else if (active.length > want) {
        // Scale down: newest first.
        const extra = [...active].sort((a, b) => (k8sOf(b)!.since ?? 0) - (k8sOf(a)!.since ?? 0)).slice(0, active.length - want);
        extra.forEach(kill);
      }
      const upNodes = nodes.filter(isUp);
      while (missing > 0) {
        if (!upNodes.length) {
          status.unscheduled += missing;
          break;
        }
        // The node with the fewest pods of this app (so replicas are spread), then
        // the least loaded one; there, the first free slot.
        const same = (n: DrawElement) =>
          [...pods.filter((p) => !remove.has(p.id)), ...[...put.values()].filter((p) => !byId.has(p.id))].filter((p) => k8sOf(p)?.role === "pod" && k8sOf(p)!.app === d.app && k8sOf(p)!.node === n.id).length;
        const load = (n: DrawElement) =>
          pods.filter((p) => k8sOf(p)!.node === n.id && !remove.has(p.id)).length + [...put.values()].filter((p) => !byId.has(p.id) && k8sOf(p)?.role === "pod" && k8sOf(p)!.node === n.id).length;
        // Ties go to the node still holding pods a rollout will retire, so the swap stays even.
        const oldOn = (n: DrawElement) => old.filter((p) => k8sOf(p)!.node === n.id && !remove.has(p.id)).length;
        const target = [...upNodes].sort((a, b) => same(a) - same(b) || load(a) - load(b) || oldOn(b) - oldOn(a) || a.x - b.x)[0];
        const used = new Set(
          [...pods.filter((p) => !remove.has(p.id)), ...[...put.values()].filter((p) => !byId.has(p.id))]
            .filter((p) => k8sOf(p)?.role === "pod" && k8sOf(p)!.node === target.id)
            .map((p) => k8sOf(p)!.slot ?? 0),
        );
        let slot = 0;
        while (used.has(slot)) slot++;
        const made = makePod(d.app, target, slot, "Creating", now, style, podColor(s));
        if (!k8sOf(target)) made.elements = placeInGap(made.elements, target, [...live.filter((e) => !remove.has(e.id)), ...[...put.values()].filter((e) => !byId.has(e.id))]);
        Object.assign(files, made.files);
        for (const m of made.elements) put.set(m.id, m);
        missing--;
      }
    }
  } else {
    for (const s of svcs) {
      const d = k8sOf(s)!;
      const active = pods.filter((p) => k8sOf(p)!.app === d.app && k8sOf(p)!.phase !== "Unknown" && isUp(byId.get(k8sOf(p)!.node ?? "") ?? p)).length;
      status.unscheduled += Math.max(0, (d.replicas ?? 0) - active);
    }
  }

  // Node boxes grow to fit their pods.
  const all = [...pods.filter((p) => !remove.has(p.id)), ...[...put.values()].filter((p) => !byId.has(p.id) && k8sOf(p)?.role === "pod")];
  for (const n of nodes) {
    if (!k8sOf(n)) {
      // Room for the pod and its name.
      const need = Math.max(0, ...all.filter((p) => k8sOf(p)!.node === n.id).map((p) => p.y + p.height + 26 - n.y));
      if (n.height < need - 0.5) put.set(n.id, mutate(n, { height: need }));
      continue;
    }
    const slots = all.filter((p) => k8sOf(p)!.node === n.id).map((p) => k8sOf(p)!.slot ?? 0);
    if (!slots.length) continue;
    const cols = Math.max(1, Math.floor((n.width - 16) / SLOT_W));
    const need = NODE_TITLE + (Math.floor(Math.max(...slots) / cols) + 1) * SLOT_H + 6;
    if (n.height < need - 0.5) put.set(n.id, mutate(n, { height: need }));
  }

  // VIP follows the first live control plane node.
  // that belongs to it (each control plane belongs to its nearest VIP, so two
  // clusters in one drawing keep to their own). A VIP drawn with an arrow to
  // every control plane node is left as it is.
  const vips: K8sChange["vips"] = [];
  const cps = live.filter(isControlPlane).sort((a, b) => a.x - b.x || a.y - b.y);
  const heads = live.filter(isVip);
  if (heads.length && cps.length) {
    const ownerOf = (id: string | undefined, from: DrawElement[]) => {
      const e = id ? byId.get(id) : undefined;
      return e && (from.find((x) => x.id === e.id) ?? from.find((x) => x.groupIds.length > 0 && e.groupIds.includes(x.groupIds[x.groupIds.length - 1])));
    };
    const gap = (a: DrawElement, b: DrawElement) => Math.hypot(a.x + a.width / 2 - b.x - b.width / 2, a.y + a.height / 2 - b.y - b.height / 2);
    const nearest = (c: DrawElement) => heads.reduce((m, v) => (gap(v, c) < gap(m, c) ? v : m));
    const links = live.filter((e): e is LinearElement => e.type === "arrow" || e.type === "line");
    for (const v of heads) {
      const mine = links.filter((l) => ownerOf(l.startBinding?.elementId, heads) === v && ownerOf(l.endBinding?.elementId, cps));
      const holder = cps.find((c) => isUp(c) && nearest(c) === v);
      if (mine.length === 1 && holder && ownerOf(mine[0].endBinding?.elementId, cps) !== holder) vips.push({ arrow: mine[0].id, target: holder.id });
    }
  }

  // Pods keep the colour of what runs them, also when that is changed later.
  const colors = new Map<string, string>();
  for (const s of svcs) if (k8sOf(s)!.app && !colors.has(k8sOf(s)!.app!)) colors.set(k8sOf(s)!.app!, podColor(s));
  for (const p of pods) {
    const want = colors.get(k8sOf(p)!.app ?? "");
    const cur = put.get(p.id) ?? p;
    if (!want || remove.has(p.id) || cur.type !== "image" || !isoOf(cur) || isoOf(cur)!.color === want) continue;
    const r = recolorIso(cur, want);
    if (!r) continue;
    files[r.file.id] = r.file;
    put.set(p.id, mutate(cur, { fileId: r.el.fileId, customData: r.el.customData }));
  }

  for (const id of remove) put.delete(id);
  return { put: [...put.values()], remove, files, vips, status };
}

/** Service: pods still waiting to be replaced by a rollout restart. */
export function rolloutLeft(els: readonly DrawElement[], svc: DrawElement): number {
  const d = k8sOf(svc);
  if (d?.role !== "svc" || !d.restartAt) return 0;
  return els.filter((e) => {
    const p = k8sOf(e);
    return !e.isDeleted && p?.role === "pod" && p.app === d.app && p.phase === "Running" && (p.since ?? 0) < d.restartAt!;
  }).length;
}

/** Pods that aren't serving (drawn faded) and their phase, for badges. */
export function podStates(els: readonly DrawElement[]): Map<string, PodPhase> {
  const out = new Map<string, PodPhase>();
  for (const e of els) {
    if (e.isDeleted) continue;
    const d = k8sOf(e);
    if (d?.role === "pod" && d.phase && d.phase !== "Running") out.set(e.id, d.phase);
  }
  return out;
}

/** Is this pod able to take requests right now? */
export function podServing(el: DrawElement, byId: (id: string) => DrawElement | undefined): boolean {
  const d = k8sOf(el);
  if (d?.role !== "pod") return true;
  if (d.phase && d.phase !== "Running") return false;
  const n = d.node ? byId(d.node) : undefined;
  return !!n && isUp(n);
}
