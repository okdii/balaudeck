// Isometric 3D icons (server racks, databases, laptops, …) drawn in code as
// SVG. On the canvas each icon is a plain image element whose file is the
// generated SVG, tagged with customData.iso = { kind, color } so it can be
// recoloured (the SVG is regenerated). Exported .excalidraw files keep the
// picture, so excalidraw.com shows the same icon.

import type { BinaryFile, BinaryFiles, DrawElement, ImageElement, ItemStyle } from "./types";
import { newImage, newShape, newText } from "./scene";
import { iconFile } from "./board";
import { randomId } from "./util";

export type IsoKind =
  | "user"
  | "laptop"
  | "mobile"
  | "dns"
  | "cdn"
  | "lb"
  | "server"
  | "cache"
  | "database"
  | "queue"
  | "worker"
  | "proxysql"
  | "storage"
  | "objstore"
  | "gateway"
  | "firewall"
  | "cloud"
  | "globe"
  | "api"
  | "docker"
  | "container"
  | "registry"
  | "k8s"
  | "k8snode"
  | "pod"
  | "ingress"
  | "svc"
  | "search"
  | "websocket"
  | "broker"
  | "scheduler"
  | "auth"
  | "external"
  | "monitoring"
  | "bi"
  | "ai"
  | "vpn"
  | "git"
  | "cicd";

export const ISO_KINDS: { kind: IsoKind; label: string; color: string; badge: string }[] = [
  { kind: "user", label: "User", color: "#3ec7a9", badge: "user" },
  { kind: "laptop", label: "Browser", color: "#6c8cff", badge: "browser" },
  { kind: "mobile", label: "Mobile", color: "#6c8cff", badge: "mobile" },
  { kind: "dns", label: "DNS", color: "#4c6ef5", badge: "globe" },
  { kind: "cdn", label: "CDN / edge", color: "#f6c343", badge: "shield" },
  { kind: "lb", label: "Load balancer", color: "#f48fb1", badge: "network" },
  { kind: "server", label: "App server", color: "#3ec7a9", badge: "server" },
  { kind: "cache", label: "Cache", color: "#f0604d", badge: "bolt" },
  { kind: "database", label: "Database", color: "#4c6ef5", badge: "database" },
  { kind: "queue", label: "Queue", color: "#f6c343", badge: "queue" },
  { kind: "worker", label: "Worker", color: "#f783ac", badge: "settings" },
  { kind: "proxysql", label: "ProxySQL", color: "#e8590c", badge: "network" },
  { kind: "storage", label: "Storage", color: "#748ffc", badge: "server" },
  { kind: "objstore", label: "Object Storage", color: "#40c057", badge: "storage" },
  { kind: "gateway", label: "API gateway", color: "#9775fa", badge: "gateway" },
  { kind: "firewall", label: "Firewall", color: "#e8590c", badge: "shield" },
  { kind: "cloud", label: "Cloud", color: "#74c0fc", badge: "cloud" },
  { kind: "globe", label: "Internet", color: "#20c997", badge: "globe" },
  { kind: "api", label: "API", color: "#5c7cfa", badge: "api" },
  { kind: "docker", label: "Docker host", color: "#2496ed", badge: "docker" },
  { kind: "container", label: "Container", color: "#2496ed", badge: "box" },
  { kind: "registry", label: "Registry", color: "#1c7ed6", badge: "docker" },
  { kind: "k8s", label: "Kubernetes", color: "#326ce5", badge: "helm" },
  { kind: "k8snode", label: "K8s node", color: "#326ce5", badge: "server" },
  { kind: "pod", label: "Pod", color: "#326ce5", badge: "helm" },
  { kind: "ingress", label: "Ingress", color: "#326ce5", badge: "network" },
  { kind: "svc", label: "K8s Service", color: "#326ce5", badge: "network" },
  { kind: "search", label: "Search engine", color: "#f06595", badge: "search" },
  { kind: "websocket", label: "WebSocket", color: "#9775fa", badge: "bolt" },
  { kind: "broker", label: "Message broker", color: "#fab005", badge: "network" },
  { kind: "scheduler", label: "Scheduler", color: "#15aabf", badge: "clock" },
  { kind: "auth", label: "Auth / SSO", color: "#fab005", badge: "key" },
  { kind: "external", label: "External API", color: "#5c7cfa", badge: "payment" },
  { kind: "monitoring", label: "Monitoring", color: "#ff922b", badge: "health" },
  { kind: "bi", label: "BI / analytics", color: "#f6c343", badge: "chart" },
  { kind: "ai", label: "AI / LLM", color: "#845ef7", badge: "ai" },
  { kind: "vpn", label: "VPN / tunnel", color: "#20c997", badge: "lock" },
  { kind: "git", label: "Git repo", color: "#f1502f", badge: "code" },
  { kind: "cicd", label: "CI/CD", color: "#40c057", badge: "settings" },
];

/** How the picker sorts the icons; `find` = other names people search for. */
export const ISO_GROUPS: { label: string; kinds: IsoKind[] }[] = [
  { label: "Clients and network", kinds: ["user", "laptop", "mobile", "globe", "cloud", "dns", "cdn", "firewall", "vpn", "lb", "gateway"] },
  { label: "Apps and services", kinds: ["server", "api", "worker", "scheduler", "websocket", "auth", "external", "ai"] },
  { label: "Data and messages", kinds: ["database", "proxysql", "cache", "search", "storage", "objstore", "queue", "broker", "bi"] },
  { label: "Containers and Kubernetes", kinds: ["docker", "container", "registry", "k8s", "k8snode", "pod", "ingress", "svc"] },
  { label: "DevOps", kinds: ["git", "cicd", "monitoring"] },
];
const ISO_FIND: Partial<Record<IsoKind, string>> = {
  user: "person customer pengguna",
  laptop: "laptop web frontend",
  mobile: "phone android ios telefon",
  globe: "internet web",
  cdn: "cloudflare waf edge",
  lb: "nginx haproxy",
  vpn: "ssh wireguard openvpn bastion",
  server: "backend web php node laravel",
  worker: "job horizon",
  scheduler: "cron cronjob timer jadual",
  websocket: "realtime reverb pusher socket.io live",
  auth: "login oauth keycloak identity sign-in",
  external: "payment gateway sms email stripe webhook third party bayaran",
  ai: "claude gpt openai model agent",
  database: "mysql postgres mariadb mongo sql",
  proxysql: "pgbouncer maxscale read write split",
  cache: "redis memcached",
  search: "typesense elasticsearch opensearch meilisearch algolia carian",
  storage: "nas san nfs disk file",
  objstore: "s3 minio bucket blob r2",
  queue: "sqs redis",
  broker: "kafka rabbitmq nats pubsub event",
  bi: "power bi metabase tableau report dashboard laporan",
  registry: "docker hub harbor ecr",
  k8s: "control plane cluster",
  svc: "kubernetes service",
  git: "github gitlab bitbucket repository",
  cicd: "pipeline jenkins github actions deploy",
  monitoring: "grafana prometheus alert uptime logs",
};
export function isoMatches(kind: IsoKind, query: string) {
  const hay = `${kind} ${isoInfo(kind).label} ${ISO_FIND[kind] ?? ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}
export const isIsoKind = (k: unknown): k is IsoKind => ISO_KINDS.some((x) => x.kind === k);
export const isoInfo = (k: IsoKind) => ISO_KINDS.find((x) => x.kind === k)!;

export interface IsoData {
  kind: IsoKind;
  color: string;
}
export const isoOf = (el: DrawElement): IsoData | null => {
  const d = el.type === "image" ? (el.customData?.iso as IsoData | undefined) : undefined;
  return d && isIsoKind(d.kind) ? d : null;
};

// ---------------------------------------------------------------- colour

function rgb(hex: string): [number, number, number] {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.replace(/./g, "$&$&");
  const n = parseInt(h.slice(0, 6), 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [128, 128, 128];
}
function mix(hex: string, to: string, t: number) {
  const a = rgb(hex),
    b = rgb(to);
  return `#${a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}
interface Shade {
  top: string;
  left: string;
  right: string;
}
const shade = (c: string): Shade => ({ top: mix(c, "#ffffff", 0.32), left: c, right: mix(c, "#000000", 0.22) });

const OUT = "#232136";
const GRAY = "#d5d9e8";
const DARK = "#2b2d42";
const NAVY = "#3b4a8c";

// ---------------------------------------------------------------- svg builder

const C = Math.cos(Math.PI / 6);
const S = 0.5;
const f = (n: number) => (Math.round(n * 10) / 10).toString();
type UV = [number, number];

class Iso {
  parts: string[] = [];
  defs: string[] = [];
  x0 = Infinity;
  y0 = Infinity;
  x1 = -Infinity;
  y1 = -Infinity;
  private gid = 0;
  constructor(private ns = "i") {}

  grow(x: number, y: number) {
    this.x0 = Math.min(this.x0, x);
    this.y0 = Math.min(this.y0, y);
    this.x1 = Math.max(this.x1, x);
    this.y1 = Math.max(this.y1, y);
  }
  pt(x: number, y: number, z: number): UV {
    const p: UV = [(x - y) * C, (x + y) * S - z];
    this.grow(p[0], p[1]);
    return p;
  }
  private pts(p: UV[]) {
    return p.map(([a, b]) => `${f(a)},${f(b)}`).join(" ");
  }
  poly3(p: [number, number, number][], fill: string, stroke = OUT, w = 1.3) {
    this.parts.push(`<polygon points="${this.pts(p.map((q) => this.pt(...q)))}" fill="${fill}" stroke="${stroke}" stroke-width="${w}" stroke-linejoin="round"/>`);
  }
  line3(p: [number, number, number][], stroke: string, w = 1.6) {
    this.parts.push(
      `<polyline points="${this.pts(p.map((q) => this.pt(...q)))}" fill="none" stroke="${stroke}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
  }
  /** Axis-aligned box; returns face mappers for decorating it. */
  box(x: number, y: number, z: number, w: number, d: number, h: number, c: Shade) {
    this.poly3([[x + w, y, z + h], [x + w, y + d, z + h], [x + w, y + d, z], [x + w, y, z]], c.right);
    this.poly3([[x, y + d, z + h], [x + w, y + d, z + h], [x + w, y + d, z], [x, y + d, z]], c.left);
    this.poly3([[x, y, z + h], [x + w, y, z + h], [x + w, y + d, z + h], [x, y + d, z + h]], c.top);
    return {
      /** Front-left face (plane y+d): u along x, v down from the top. */
      left: (u: number, v: number): [number, number, number] => [x + u, y + d, z + h - v],
      /** Front-right face (plane x+w): u along y, v down from the top. */
      right: (u: number, v: number): [number, number, number] => [x + w, y + u, z + h - v],
      top: (u: number, v: number): [number, number, number] => [x + u, y + v, z + h],
    };
  }
  /** Polygon drawn on a face (2D face coordinates). */
  face(map: (u: number, v: number) => [number, number, number], p: UV[], fill: string, stroke = OUT, w = 1) {
    this.poly3(p.map(([u, v]) => map(u, v)), fill, stroke, w);
  }
  faceLine(map: (u: number, v: number) => [number, number, number], p: UV[], stroke: string, w = 1.6) {
    this.line3(p.map(([u, v]) => map(u, v)), stroke, w);
  }
  rectOn(map: (u: number, v: number) => [number, number, number], u: number, v: number, w: number, h: number, fill: string, stroke = OUT, sw = 1) {
    this.face(map, [[u, v], [u + w, v], [u + w, v + h], [u, v + h]], fill, stroke, sw);
  }
  circleOn(map: (u: number, v: number) => [number, number, number], u: number, v: number, r: number, fill: string, stroke = "none", sw = 1, n = 20) {
    const p: UV[] = [];
    for (let i = 0; i < n; i++) p.push([u + r * Math.cos((i / n) * Math.PI * 2), v + r * Math.sin((i / n) * Math.PI * 2)]);
    this.face(map, p, fill, stroke, sw);
  }
  /** Vertical cylinder standing on (cx, cy, z). */
  cylinder(cx: number, cy: number, z: number, r: number, h: number, body: string, top: string) {
    const [tx, ty] = this.pt(cx, cy, z + h);
    const [bx, by] = this.pt(cx, cy, z);
    const rx = r * Math.SQRT2 * C,
      ry = r * Math.SQRT2 * S;
    this.grow(tx - rx, ty - ry);
    this.grow(bx + rx, by + ry);
    const g = `${this.ns}${this.gid++}`;
    this.defs.push(
      `<linearGradient id="${g}" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="${mix(body, "#ffffff", 0.18)}"/><stop offset="0.55" stop-color="${body}"/><stop offset="1" stop-color="${mix(body, "#000000", 0.28)}"/></linearGradient>`,
    );
    this.parts.push(
      `<path d="M ${f(tx - rx)} ${f(ty)} L ${f(bx - rx)} ${f(by)} A ${f(rx)} ${f(ry)} 0 0 0 ${f(bx + rx)} ${f(by)} L ${f(tx + rx)} ${f(ty)} Z" fill="url(#${g})" stroke="${OUT}" stroke-width="1.3" stroke-linejoin="round"/>`,
      `<ellipse cx="${f(tx)}" cy="${f(ty)}" rx="${f(rx)}" ry="${f(ry)}" fill="${top}" stroke="${OUT}" stroke-width="1.3"/>`,
    );
    return { tx, ty, rx, ry };
  }
  /** A ring on a cylinder's body at height z (front half only). */
  band(cx: number, cy: number, z: number, r: number, stroke: string, w = 1.2) {
    const [x, y] = this.pt(cx, cy, z);
    const rx = r * Math.SQRT2 * C,
      ry = r * Math.SQRT2 * S;
    this.parts.push(`<path d="M ${f(x - rx)} ${f(y)} A ${f(rx)} ${f(ry)} 0 0 0 ${f(x + rx)} ${f(y)}" fill="none" stroke="${stroke}" stroke-width="${w}"/>`);
  }
  sphere(cx: number, cy: number, z: number, r: number, c: string) {
    const [x, y] = this.pt(cx, cy, z);
    this.grow(x - r, y - r);
    this.grow(x + r, y + r);
    const g = `${this.ns}${this.gid++}`;
    this.defs.push(
      `<radialGradient id="${g}" cx="0.35" cy="0.3" r="0.8"><stop offset="0" stop-color="${mix(c, "#ffffff", 0.45)}"/><stop offset="0.6" stop-color="${c}"/><stop offset="1" stop-color="${mix(c, "#000000", 0.3)}"/></radialGradient>`,
    );
    this.parts.push(`<circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="url(#${g})" stroke="${OUT}" stroke-width="1.3"/>`);
    return [x, y] as UV;
  }
  raw(s: string) {
    this.parts.push(s);
  }
  svg(scale: number) {
    const pad = 3;
    const x = this.x0 - pad,
      y = this.y0 - pad,
      w = this.x1 - this.x0 + pad * 2,
      h = this.y1 - this.y0 + pad * 2;
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${f(w * scale)}" height="${f(h * scale)}" viewBox="${f(x)} ${f(y)} ${f(w)} ${f(h)}"><defs>${this.defs.join("")}</defs>${this.parts.join("")}</svg>`,
      w,
      h,
    };
  }
}

// ---------------------------------------------------------------- icons

function globeLines(s: Iso, x: number, y: number, r: number) {
  s.raw(
    `<g fill="none" stroke="${OUT}" stroke-width="1" opacity="0.55"><ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(r * 0.45)}" ry="${f(r)}"/><line x1="${f(x - r)}" y1="${f(y)}" x2="${f(x + r)}" y2="${f(y)}"/><path d="M ${f(x - r * 0.85)} ${f(y - r * 0.5)} Q ${f(x)} ${f(y - r * 0.35)} ${f(x + r * 0.85)} ${f(y - r * 0.5)} M ${f(x - r * 0.85)} ${f(y + r * 0.5)} Q ${f(x)} ${f(y + r * 0.65)} ${f(x + r * 0.85)} ${f(y + r * 0.5)}"/></g>`,
  );
}

function rackSlots(s: Iso, face: (u: number, v: number) => [number, number, number], w: number, h: number, c: string) {
  const n = Math.max(2, Math.floor((h - 6) / 11));
  const sh = (h - 6) / n;
  for (let i = 0; i < n; i++) {
    const v = 4 + i * sh;
    s.rectOn(face, 4, v, w - 8, sh - 3, mix(c, "#000000", 0.35), OUT, 0.8);
    s.faceLine(face, [[8, v + (sh - 3) / 2], [w - 14, v + (sh - 3) / 2]], mix(c, "#ffffff", 0.25), 1);
    s.circleOn(face, w - 9, v + (sh - 3) / 2, 1.4, i % 2 ? "#ffd43b" : "#69db7c", "none", 0, 8);
  }
}

/** Kubernetes-style helm wheel on a face. */
function helm(s: Iso, map: (u: number, v: number) => [number, number, number], cu: number, cv: number, r: number, fill: string, line: string) {
  const at = (k: number, rr: number, off = 0): UV => {
    const a = -Math.PI / 2 + ((k + off) * Math.PI * 2) / 7;
    return [cu + rr * Math.cos(a), cv + rr * Math.sin(a)];
  };
  s.face(map, Array.from({ length: 7 }, (_, k) => at(k, r, 0.5)), fill, OUT, 1.1);
  const ring: UV[] = Array.from({ length: 22 }, (_, k) => [cu + r * 0.55 * Math.cos((k / 22) * Math.PI * 2), cv + r * 0.55 * Math.sin((k / 22) * Math.PI * 2)]);
  s.faceLine(map, [...ring, ring[0]], line, 1.6);
  for (let k = 0; k < 7; k++) s.faceLine(map, [at(k, r * 0.15), at(k, r * 0.82)], line, 1.6);
  s.circleOn(map, cu, cv, r * 0.16, line, "none", 0, 10);
}

/** Shipping container: ribbed sides and doors. */
function shipBox(s: Iso, x: number, y: number, z: number, w: number, d: number, h: number, c: string, ribs = true) {
  const b = s.box(x, y, z, w, d, h, shade(c));
  const rib = mix(c, "#000000", 0.28);
  if (ribs) {
    for (let u = 3; u < w - 1; u += 3.5) s.faceLine(b.left, [[u, 1.5], [u, h - 1.5]], rib, 0.8);
    s.faceLine(b.right, [[d / 2, 1], [d / 2, h - 1]], rib, 1);
    s.faceLine(b.right, [[d / 2 - 2.5, h * 0.35], [d / 2 - 2.5, h * 0.65]], "#ffffff", 1);
    s.faceLine(b.right, [[d / 2 + 2.5, h * 0.35], [d / 2 + 2.5, h * 0.65]], "#ffffff", 1);
  }
  return b;
}

const DRAW = {
  user(s, c) {
    s.box(0, 0, 0, 40, 40, 5, shade(c));
    s.cylinder(20, 20, 5, 5, 13, NAVY, mix(NAVY, "#ffffff", 0.2));
    s.cylinder(20, 20, 18, 7.5, 15, "#e8554e", "#f07a70");
    const [hx, hy] = s.sphere(20, 20, 41, 7, "#f2b98f");
    s.raw(`<path d="M ${f(hx - 7)} ${f(hy - 1)} A 7 7 0 0 1 ${f(hx + 7)} ${f(hy - 1)} Q ${f(hx)} ${f(hy - 4)} ${f(hx - 7)} ${f(hy - 1)} Z" fill="${DARK}"/>`);
  },
  laptop(s, c) {
    const b = s.box(0, 0, 0, 56, 40, 4, shade(GRAY));
    for (let r = 0; r < 3; r++) for (let k = 0; k < 7; k++) s.rectOn(b.top, 6 + k * 6.5, 14 + r * 6, 5, 4.5, "#ffffff", "#9aa1b9", 0.6);
    s.rectOn(b.top, 20, 33, 16, 5, "#ffffff", "#9aa1b9", 0.6);
    const sc = s.box(0, 0, 4, 56, 3, 36, shade(DARK));
    s.rectOn(sc.left, 3, 3, 50, 30, c, OUT, 0.8);
    s.rectOn(sc.left, 3, 3, 50, 5, "#ffffff", OUT, 0.8);
    s.rectOn(sc.left, 7, 12, 18, 15, mix(c, "#ffffff", 0.55), "none");
    for (let i = 0; i < 4; i++) s.faceLine(sc.left, [[29, 13 + i * 4], [49 - (i % 2) * 6, 13 + i * 4]], "#ffffff", 1.4);
  },
  mobile(s, c) {
    const p = s.box(0, 0, 0, 22, 4, 42, shade(DARK));
    s.rectOn(p.left, 2.5, 4, 17, 32, c, OUT, 0.8);
    s.rectOn(p.left, 4.5, 7, 13, 6, mix(c, "#ffffff", 0.55), "none");
    for (let i = 0; i < 3; i++) s.faceLine(p.left, [[5, 17 + i * 5], [17, 17 + i * 5]], "#ffffff", 1.3);
    s.circleOn(p.left, 11, 39, 1.3, "#9aa1b9", "none", 0, 8);
  },
  dns(s, c) {
    const b = s.box(0, 0, 0, 40, 40, 22, shade("#eef0f8"));
    s.rectOn(b.left, 4, 6, 32, 5, NAVY, OUT, 0.8);
    s.rectOn(b.left, 4, 14, 32, 4, "#c2c7da", "none");
    s.rectOn(b.right, 4, 6, 32, 10, "#ffffff", OUT, 0.8);
    s.cylinder(20, 20, 22, 3, 5, "#9aa1b9", "#c2c7da");
    const [x, y] = s.sphere(20, 20, 42, 15, c);
    globeLines(s, x, y, 15);
  },
  cdn(s, c) {
    const leg = shade("#4263eb");
    s.box(3, 3, 0, 10, 34, 22, leg);
    s.box(43, 3, 0, 10, 34, 22, leg);
    const t = s.box(0, 0, 22, 56, 40, 8, shade(c));
    s.rectOn(t.left, 14, 2, 28, 4, mix(c, "#000000", 0.25), "none");
    // Shield standing on the desk.
    const pl = (u: number, v: number): [number, number, number] => [16 + u, 20, 58 - v];
    s.face(pl, [[0, 2], [12, 0], [24, 2], [24, 12], [12, 26], [0, 12]], "#38c172", OUT, 1.3);
    s.face(pl, [[12, 0], [24, 2], [24, 12], [12, 26]], "#2f9e60", "none");
    s.faceLine(pl, [[6, 11], [11, 16], [19, 7]], "#ffffff", 2.2);
  },
  lb(s, c) {
    s.cylinder(24, 24, 0, 22, 9, "#f8f9fc", c);
    const tp = (u: number, v: number): [number, number, number] => [u, v, 9];
    s.faceLine(tp, [[10, 30], [24, 24]], OUT, 2);
    s.faceLine(tp, [[24, 24], [36, 12]], OUT, 2);
    s.faceLine(tp, [[24, 24], [38, 30]], OUT, 2);
    s.faceLine(tp, [[31, 11], [36, 12], [35, 17]], OUT, 2);
    s.faceLine(tp, [[34, 26], [38, 30], [33, 32]], OUT, 2);
  },
  server(s, c) {
    const b = s.box(0, 0, 0, 36, 36, 50, shade(c));
    rackSlots(s, b.left, 36, 50, c);
    rackSlots(s, b.right, 36, 50, mix(c, "#000000", 0.15));
  },
  cache(s, c) {
    const sh = shade(c);
    for (let i = 0; i < 3; i++) {
      const b = s.box(0, 0, i * 9, 44, 44, 8, sh);
      s.rectOn(b.left, 3, 3, 38, 2, mix(c, "#000000", 0.35), "none");
    }
    const tp = (u: number, v: number): [number, number, number] => [u, v, 26];
    s.face(tp, [[22, 10], [34, 22], [22, 34], [10, 22]], "#ffffff", OUT, 1);
    s.face(tp, [[22, 16], [28, 22], [22, 28], [16, 22]], c, "none");
  },
  database(s, c) {
    for (let i = 0; i < 3; i++) {
      s.cylinder(22, 22, i * 13, 21, 12, c, mix(c, "#ffffff", 0.35));
      s.band(22, 22, i * 13 + 4, 21, mix(c, "#ffffff", 0.45), 1.4);
    }
  },
  queue(s, c) {
    const belt = s.box(0, 0, 4, 84, 26, 6, shade("#8f96b2"));
    for (let k = 0; k < 7; k++) s.circleOn(belt.left, 6 + k * 12, 3, 2, "#ffffff", OUT, 0.6, 10);
    s.box(4, 2, 0, 6, 22, 4, shade(DARK));
    s.box(74, 2, 0, 6, 22, 4, shade(DARK));
    for (let k = 0; k < 3; k++) {
      const b = s.box(8 + k * 25, 5, 10, 17, 16, 14, shade(c));
      s.faceLine(b.top, [[8.5, 0], [8.5, 16]], mix(c, "#000000", 0.3), 1.4);
      s.faceLine(b.left, [[8.5, 0], [8.5, 5]], mix(c, "#000000", 0.3), 1.4);
    }
  },
  worker(s, c) {
    const b = s.box(0, 0, 0, 44, 44, 30, shade(c));
    s.cylinder(12, 12, 30, 4, 9, "#9aa1b9", "#c2c7da");
    s.rectOn(b.left, 5, 6, 22, 16, DARK, OUT, 0.8);
    for (let i = 0; i < 3; i++) s.faceLine(b.left, [[8, 10 + i * 4], [16 + (i % 2) * 6, 10 + i * 4]], "#8ce99a", 1.2);
    const g: UV[] = [];
    for (let i = 0; i < 16; i++) {
      const r = i % 2 ? 9 : 6.5;
      const a = (i / 16) * Math.PI * 2;
      g.push([22 + r * Math.cos(a), 15 + r * Math.sin(a)]);
    }
    s.face(b.right, g, "#495057", OUT, 0.8);
    s.circleOn(b.right, 22, 15, 3, mix(c, "#000000", 0.22), "none", 0, 10);
    const [x, y] = s.pt(12, 12, 46);
    s.raw(`<circle cx="${f(x)}" cy="${f(y)}" r="3.5" fill="#e9ecef" stroke="${OUT}" stroke-width="0.8"/><circle cx="${f(x + 3)}" cy="${f(y - 5)}" r="2.5" fill="#e9ecef" stroke="${OUT}" stroke-width="0.8"/>`);
  },
  storage(s, c) {
    // Disk array (NAS / SAN): drive bays in front, a drive pulled half out.
    const b = s.box(0, 0, 0, 58, 40, 34, shade(c));
    for (let r = 0; r < 2; r++)
      for (let k = 0; k < 4; k++) {
        s.rectOn(b.left, 4 + k * 13, 4 + r * 14, 11, 12, "#eef0f8", OUT, 0.8);
        s.faceLine(b.left, [[6.5 + k * 13, 7 + r * 14], [12.5 + k * 13, 7 + r * 14]], "#9aa1b9", 1.3);
        s.circleOn(b.left, 9.5 + k * 13, 12.5 + r * 14, 1.4, r * 4 + k === 6 ? "#ffd43b" : "#69db7c", OUT, 0.5, 8);
      }
    for (let i = 0; i < 4; i++) s.faceLine(b.right, [[7, 8 + i * 6], [33, 8 + i * 6]], mix(c, "#000000", 0.45), 1.6);
    // Platter on top.
    s.circleOn(b.top, 29, 20, 15, "#d5d9e8", OUT, 1, 28);
    s.circleOn(b.top, 29, 20, 4.5, c, OUT, 0.9, 16);
    s.faceLine(b.top, [[50, 33], [36, 24]], DARK, 2.2);
  },
  proxysql(s, c) {
    // Switch box: one way in, split to a writer (orange) and readers (blue).
    const b = s.box(0, 0, 0, 60, 52, 14, shade(c));
    for (let i = 0; i < 5; i++) s.rectOn(b.left, 6 + i * 10, 4, 7, 6, DARK, OUT, 0.7);
    for (let i = 0; i < 3; i++) s.circleOn(b.right, 14 + i * 12, 7, 2, i === 2 ? "#ffd43b" : "#69db7c", OUT, 0.6, 10);
    s.rectOn(b.top, 4, 4, 52, 44, mix(c, "#ffffff", 0.72), OUT, 0.8);
    const fl = (u: number, v: number): [number, number, number] => [u, v, 14];
    const W = "#e8590c",
      R = "#1c7ed6";
    s.faceLine(fl, [[30, 45], [30, 28], [14, 16]], W, 2.6);
    s.faceLine(fl, [[30, 28], [45, 14]], R, 2.6);
    s.faceLine(fl, [[30, 28], [47, 34]], R, 2.6);
    const cyl = (x: number, y: number, col: string) => {
      s.cylinder(x, y, 14, 6, 6, col, mix(col, "#ffffff", 0.4));
      s.cylinder(x, y, 20, 6, 6, col, mix(col, "#ffffff", 0.4));
    };
    cyl(13, 14, W);
    cyl(46, 12, R);
    cyl(48, 36, R);
    s.face(fl, [[30, 22], [36, 28], [30, 34], [24, 28]], "#ffffff", OUT, 1.1);
  },
  objstore(s, c) {
    // Bucket with a cube, a ball and a file sticking out.
    const P = 24; // centre of the bucket on the floor
    const [bx, by] = s.pt(P, P, 0),
      [tx, ty] = s.pt(P, P, 32);
    const r0 = 18,
      r1 = 28;
    const ell = (r: number) => `${f(r)} ${f(r / 2)}`;
    s.grow(tx - r1, ty - r1 / 2);
    s.grow(tx + r1, by + r0 / 2);
    // Inside of the rim.
    s.raw(`<ellipse cx="${f(tx)}" cy="${f(ty)}" rx="${r1}" ry="${r1 / 2}" fill="${mix(c, "#000000", 0.45)}" stroke="${OUT}" stroke-width="1.3"/>`);
    s.box(P - 13, P - 10, 27, 14, 14, 16, shade("#ffa94d"));
    s.sphere(P + 9, P - 7, 38, 8, "#4dabf7");
    const pg = (u: number, v: number): [number, number, number] => [P - 7 + u, P + 7, 52 - v];
    s.face(pg, [[0, 0], [10, 0], [15, 5], [15, 24], [0, 24]], "#ffffff", OUT, 1);
    for (let i = 0; i < 3; i++) s.faceLine(pg, [[3, 7 + i * 4], [12, 7 + i * 4]], "#9aa1b9", 1.2);
    // Front of the bucket, over what it holds.
    const g = "bk";
    s.defs.push(
      `<linearGradient id="${g}" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="${mix(c, "#ffffff", 0.25)}"/><stop offset="0.55" stop-color="${c}"/><stop offset="1" stop-color="${mix(c, "#000000", 0.28)}"/></linearGradient>`,
    );
    s.raw(
      `<path d="M ${f(tx - r1)} ${f(ty)} L ${f(bx - r0)} ${f(by)} A ${ell(r0)} 0 0 0 ${f(bx + r0)} ${f(by)} L ${f(tx + r1)} ${f(ty)} A ${ell(r1)} 0 0 1 ${f(tx - r1)} ${f(ty)} Z" fill="url(#${g})" stroke="${OUT}" stroke-width="1.3" stroke-linejoin="round"/>`,
      );
    s.raw(`<path d="M ${f(tx - 24.5)} ${f(ty + 11)} A 24.5 12.2 0 0 0 ${f(tx + 24.5)} ${f(ty + 11)}" fill="none" stroke="#ffffff" stroke-width="2.4" opacity="0.75"/>`);
  },
  gateway(s, c) {
    const sh = shade(c);
    s.box(0, 0, 0, 12, 30, 40, sh);
    s.box(44, 0, 0, 12, 30, 40, sh);
    const t = s.box(-2, -2, 40, 60, 34, 10, shade(mix(c, "#ffffff", 0.15)));
    for (let i = 0; i < 5; i++) s.circleOn(t.left, 14 + i * 8, 5, 1.6, i % 2 ? "#ffd43b" : "#69db7c", OUT, 0.6, 10);
  },
  firewall(s, c) {
    const b = s.box(0, 0, 0, 64, 14, 30, shade(c));
    const mortar = mix(c, "#ffffff", 0.55);
    for (let r = 1; r < 4; r++) s.faceLine(b.left, [[0, r * 7.5], [64, r * 7.5]], mortar, 1);
    for (let r = 0; r < 4; r++) for (let u = r % 2 ? 8 : 0; u < 64; u += 16) if (u > 0) s.faceLine(b.left, [[u, r * 7.5], [u, r * 7.5 + 7.5]], mortar, 1);
    for (let r = 1; r < 4; r++) s.faceLine(b.right, [[0, r * 7.5], [14, r * 7.5]], mortar, 1);
    const [x, y] = s.pt(32, 7, 30);
    s.raw(
      `<path d="M ${f(x)} ${f(y - 22)} C ${f(x + 10)} ${f(y - 12)} ${f(x + 9)} ${f(y - 2)} ${f(x)} ${f(y)} C ${f(x - 9)} ${f(y - 2)} ${f(x - 9)} ${f(y - 11)} ${f(x - 3)} ${f(y - 15)} C ${f(x - 2)} ${f(y - 10)} ${f(x + 2)} ${f(y - 12)} ${f(x)} ${f(y - 22)} Z" fill="#ffa94d" stroke="${OUT}" stroke-width="1.1"/>`,
    );
    s.grow(x - 10, y - 23);
  },
  cloud(s, c) {
    s.sphere(10, 26, 10, 12, c);
    s.sphere(26, 12, 16, 15, c);
    s.sphere(30, 30, 10, 13, c);
    s.sphere(16, 34, 6, 10, c);
  },
  globe(s, c) {
    s.cylinder(20, 20, 0, 12, 4, "#9aa1b9", "#c2c7da");
    s.cylinder(20, 20, 4, 2.5, 8, "#9aa1b9", "#c2c7da");
    const [x, y] = s.sphere(20, 20, 32, 20, c);
    globeLines(s, x, y, 20);
  },
  api(s, c) {
    const b = s.box(0, 0, 0, 44, 44, 26, shade(c));
    s.rectOn(b.left, 5, 5, 34, 16, DARK, OUT, 0.8);
    s.faceLine(b.left, [[15, 9], [11, 13], [15, 17]], "#ffffff", 1.6);
    s.faceLine(b.left, [[29, 9], [33, 13], [29, 17]], "#ffffff", 1.6);
    s.faceLine(b.left, [[24, 8], [20, 18]], "#ffffff", 1.6);
    for (let i = 0; i < 3; i++) s.circleOn(b.right, 10 + i * 8, 13, 2, i ? "#ffd43b" : "#69db7c", OUT, 0.6, 10);
  },
} as Record<IsoKind, (s: Iso, c: string) => void>;

Object.assign(DRAW, {
  docker(s: Iso, c: string) {
    // Hull with a waterline, carrying a stack of containers.
    const hull = s.box(0, 0, 0, 66, 40, 10, shade(DARK));
    s.faceLine(hull.left, [[0, 6], [66, 6]], c, 1.6);
    s.faceLine(hull.right, [[0, 6], [40, 6]], c, 1.6);
    const tints = [c, mix(c, "#ffffff", 0.35), "#ffa94d", mix(c, "#000000", 0.15), "#69db7c", mix(c, "#ffffff", 0.35)];
    const spots: [number, number][] = [[4, 4], [24, 4], [44, 4], [4, 21], [24, 21], [44, 21]];
    spots.forEach(([x, y], i) => shipBox(s, x, y, 10, 18, 15, 12, tints[i]));
    shipBox(s, 24, 4, 22, 18, 15, 12, c);
  },
  container(s: Iso, c: string) {
    shipBox(s, 0, 0, 0, 58, 24, 24, c);
  },
  registry(s: Iso, c: string) {
    // Shelving with three rows of stored images.
    const sh = shade(mix(c, "#000000", 0.15));
    const frame = s.box(0, 0, 0, 52, 30, 48, shade("#eef0f8"));
    const tints = [c, mix(c, "#ffffff", 0.35), "#ffa94d", "#69db7c"];
    for (let r = 0; r < 3; r++) {
      s.rectOn(frame.left, 3, 3 + r * 15, 46, 13, mix(c, "#000000", 0.45), OUT, 0.8);
      for (let k = 0; k < 3; k++) s.rectOn(frame.left, 6 + k * 14.5, 6 + r * 15, 12, 9, tints[(r + k) % 4], OUT, 0.7);
    }
    s.rectOn(frame.right, 3, 3, 24, 42, sh.right, OUT, 0.8);
    for (let r = 0; r < 3; r++) s.faceLine(frame.right, [[6, 10 + r * 14], [24, 10 + r * 14]], mix(c, "#ffffff", 0.4), 1.1);
  },
  k8s(s: Iso, c: string) {
    // Control plane: a slab with the wheel on top and status lights in front.
    const b = s.box(0, 0, 0, 52, 52, 14, shade(c));
    for (let i = 0; i < 4; i++) s.circleOn(b.left, 10 + i * 9, 7, 1.7, i === 3 ? "#ffd43b" : "#69db7c", OUT, 0.6, 10);
    s.rectOn(b.right, 8, 4, 36, 6, mix(c, "#000000", 0.35), OUT, 0.8);
    helm(s, b.top, 26, 26, 19, "#ffffff", c);
  },
  k8snode(s: Iso, c: string) {
    // Worker node: a machine carrying pods.
    const b = s.box(0, 0, 0, 62, 46, 12, shade(GRAY));
    for (let i = 0; i < 3; i++) s.rectOn(b.left, 6 + i * 18, 3, 14, 6, mix(GRAY, "#000000", 0.25), OUT, 0.7);
    s.circleOn(b.right, 38, 6, 1.7, "#69db7c", OUT, 0.6, 10);
    const spots: [number, number][] = [[6, 6], [26, 6], [44, 6], [6, 26], [26, 26]];
    for (const [x, y] of spots.sort((a, b2) => a[0] + a[1] - (b2[0] + b2[1]))) {
      const p = s.box(x, y, 12, 13, 13, 13, shade(c));
      helm(s, p.top, 6.5, 6.5, 4.6, "#ffffff", c);
    }
  },
  pod(s: Iso, c: string) {
    // A pod: shared base with two containers.
    s.box(0, 0, 0, 40, 40, 5, shade(mix(c, "#ffffff", 0.55)));
    shipBox(s, 5, 5, 5, 14, 30, 17, mix(c, "#ffffff", 0.25), false);
    const b = shipBox(s, 22, 5, 5, 14, 30, 22, c, false);
    helm(s, b.top, 7, 15, 6, "#ffffff", c);
  },
  svc(s: Iso, c: string) {
    // Service: a round hub that fans traffic out to three pods.
    s.box(0, 0, 0, 56, 56, 6, shade(mix(c, "#ffffff", 0.55)));
    const fl = (u: number, v: number): [number, number, number] => [u, v, 6];
    for (const [u, v] of [[10, 10], [46, 14], [16, 46]] as [number, number][]) s.faceLine(fl, [[30, 30], [u, v]], c, 2.2);
    for (const [u, v] of [[10, 10], [46, 14], [16, 46]] as [number, number][]) {
      const p = s.box(u - 5, v - 5, 6, 10, 10, 9, shade(mix(c, "#ffffff", 0.2)));
      s.rectOn(p.left, 2, 2, 6, 3, mix(c, "#000000", 0.3), "none");
    }
    s.cylinder(30, 30, 6, 11, 12, c, mix(c, "#ffffff", 0.25));
    helm(s, (u, v) => [u, v, 18], 30, 30, 7.5, "#ffffff", c);
  },
  ingress(s: Iso, c: string) {
    // Entry arch with an arrow pointing into the cluster.
    const sh = shade(c);
    s.box(0, 0, 0, 84, 34, 6, shade(GRAY));
    s.box(4, 10, 6, 8, 14, 34, sh);
    const fl = (u: number, v: number): [number, number, number] => [u, v, 6];
    s.face(fl, [[34, 1], [50, 1], [50, 18], [58, 18], [42, 33], [26, 18], [34, 18]], c, OUT, 1.2);
    s.faceLine(fl, [[42, 5], [42, 22]], mix(c, "#ffffff", 0.5), 1.4);
    const r = s.box(72, 10, 6, 8, 14, 34, sh);
    s.circleOn(r.left, 4, 6, 1.6, "#69db7c", OUT, 0.6, 10);
    const beam = s.box(2, 9, 40, 80, 16, 6, shade(mix(c, "#ffffff", 0.2)));
    s.rectOn(beam.left, 26, 1.5, 28, 3, mix(c, "#000000", 0.3), "none");
  },
  search(s: Iso, c: string) {
    // Index cards in a tray, with a magnifier in front.
    const b = s.box(0, 0, 0, 52, 44, 12, shade(c));
    s.rectOn(b.left, 18, 4, 16, 4, "#ffffff", OUT, 0.8);
    for (let i = 0; i < 4; i++) {
      const pl = (u: number, v: number): [number, number, number] => [6 + u, 7 + i * 8, 34 - v];
      s.face(pl, [[0, 0], [40, 0], [40, 22], [0, 22]], i % 2 ? "#ffffff" : mix(c, "#ffffff", 0.7), OUT, 1);
      s.face(pl, [[4 + i * 8, -4], [13 + i * 8, -4], [13 + i * 8, 0], [4 + i * 8, 0]], c, OUT, 0.8);
      if (i === 3) for (let k = 0; k < 3; k++) s.faceLine(pl, [[4, 5 + k * 5], [18 + (k % 2) * 6, 5 + k * 5]], "#9aa1b9", 1.4);
    }
    const [x, y] = s.pt(38, 44, 20);
    s.grow(x + 24, y + 24);
    s.raw(
      `<line x1="${f(x + 8)}" y1="${f(y + 8)}" x2="${f(x + 20)}" y2="${f(y + 20)}" stroke="${OUT}" stroke-width="7" stroke-linecap="round"/><line x1="${f(x + 9)}" y1="${f(y + 9)}" x2="${f(x + 20)}" y2="${f(y + 20)}" stroke="#ffd43b" stroke-width="4" stroke-linecap="round"/><circle cx="${f(x)}" cy="${f(y)}" r="11.5" fill="#d0ebff" fill-opacity="0.85" stroke="${OUT}" stroke-width="4.6"/><circle cx="${f(x)}" cy="${f(y)}" r="11.5" fill="none" stroke="#ffffff" stroke-width="2"/>`,
    );
  },
  websocket(s: Iso, c: string) {
    // A hub with an antenna, sending waves both ways.
    const b = s.box(0, 0, 0, 44, 44, 16, shade(c));
    for (let i = 0; i < 3; i++) s.circleOn(b.right, 12 + i * 10, 8, 2, i ? "#69db7c" : "#ffd43b", OUT, 0.6, 10);
    s.faceLine(b.left, [[8, 6], [36, 6], [31, 2.5]], "#ffffff", 1.8);
    s.faceLine(b.left, [[36, 11], [8, 11], [13, 14.5]], "#ffffff", 1.8);
    s.cylinder(22, 22, 16, 9, 4, mix(c, "#ffffff", 0.2), mix(c, "#ffffff", 0.5));
    s.cylinder(22, 22, 20, 2, 18, "#9aa1b9", "#c2c7da");
    const [x, y] = s.sphere(22, 22, 43, 5.5, "#ffd43b");
    s.grow(x - 25, y - 16);
    s.grow(x + 25, y + 16);
    const arc = (r: number, k: number) => `M ${f(x + k * r * 0.72)} ${f(y - r * 0.7)} A ${f(r)} ${f(r)} 0 0 ${k > 0 ? 1 : 0} ${f(x + k * r * 0.72)} ${f(y + r * 0.7)}`;
    s.raw(`<path d="${[12, 18, 24].flatMap((r) => [arc(r, 1), arc(r, -1)]).join(" ")}" fill="none" stroke="${c}" stroke-width="2.6" stroke-linecap="round"/>`);
  },
  broker(s: Iso, c: string) {
    // Three topic lanes of messages leaving one hub.
    s.box(0, 0, 0, 72, 48, 6, shade(DARK));
    for (let r = 0; r < 3; r++) {
      s.box(20, 3 + r * 15, 6, 49, 12, 3, shade(mix(c, "#ffffff", 0.6)));
      for (let k = 0; k < 3; k++) if (r !== 1 || k !== 1) {
        const m = s.box(27 + k * 14, 5 + r * 15, 9, 9, 8, 7, shade([c, "#4dabf7", "#69db7c"][r]));
        s.faceLine(m.top, [[0, 0], [4.5, 4], [9, 0]], OUT, 0.9);
      }
    }
    const h = s.box(3, 3, 6, 15, 42, 24, shade(c));
    for (let r = 0; r < 3; r++) s.circleOn(h.right, 6 + r * 15, 10, 3.4, "#ffffff", OUT, 1, 14);
    for (let i = 0; i < 3; i++) s.faceLine(h.left, [[3, 6 + i * 5], [12, 6 + i * 5]], mix(c, "#000000", 0.4), 1.4);
  },
  scheduler(s: Iso, c: string) {
    // A clock standing on a base.
    const b = s.box(0, 0, 0, 48, 28, 7, shade(mix(c, "#000000", 0.15)));
    for (let i = 0; i < 4; i++) s.rectOn(b.left, 6 + i * 10, 2, 6, 3, i ? mix(c, "#ffffff", 0.5) : "#ffd43b", OUT, 0.6);
    const k = s.box(3, 7, 7, 42, 14, 42, shade(c));
    s.circleOn(k.left, 21, 21, 18, "#ffffff", OUT, 1.4, 32);
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      s.faceLine(k.left, [[21 + 14 * Math.cos(a), 21 + 14 * Math.sin(a)], [21 + 16 * Math.cos(a), 21 + 16 * Math.sin(a)]], i % 3 ? "#9aa1b9" : OUT, 1.3);
    }
    s.faceLine(k.left, [[21, 9], [21, 21], [29, 26]], OUT, 2.4);
    s.circleOn(k.left, 21, 21, 1.8, "#fa5252", "none", 0, 10);
  },
  auth(s: Iso, c: string) {
    // A padlock with a keyhole.
    s.box(0, 0, 0, 48, 32, 5, shade(GRAY));
    const arch = (r: number): string => {
      const z = 45;
      const [ax, ay] = s.pt(24 - r, 16, 30),
        [bx, by] = s.pt(24 - r, 16, z),
        [cx, cy] = s.pt(24 + r, 16, z),
        [dx, dy] = s.pt(24 + r, 16, 30);
      s.grow(bx, by - r);
      return `M ${f(ax)} ${f(ay)} L ${f(bx)} ${f(by)} C ${f(bx)} ${f(by - r * 1.35)} ${f(cx)} ${f(cy - r * 1.35)} ${f(cx)} ${f(cy)} L ${f(dx)} ${f(dy)}`;
    };
    const d = arch(11);
    s.raw(`<path d="${d}" fill="none" stroke="${OUT}" stroke-width="8.6"/><path d="${d}" fill="none" stroke="#adb5bd" stroke-width="6"/><path d="${d}" fill="none" stroke="#e9ecef" stroke-width="1.6"/>`);
    const b = s.box(5, 7, 5, 38, 18, 29, shade(c));
    s.circleOn(b.left, 19, 12, 4.6, DARK, "none", 0, 18);
    s.face(b.left, [[17, 13], [21, 13], [23, 23], [15, 23]], DARK, "none");
    s.faceLine(b.right, [[9, 8], [9, 21]], mix(c, "#000000", 0.4), 1.6);
  },
  external(s: Iso, c: string) {
    // Somebody else's service: a building with a card and a plug-in port.
    const g = s.box(0, 0, 0, 60, 48, 5, shade(mix("#69db7c", "#ffffff", 0.35)));
    void g;
    const b = s.box(6, 5, 5, 28, 28, 42, shade(c));
    for (let r = 0; r < 4; r++) for (let k = 0; k < 3; k++) {
      s.rectOn(b.left, 4 + k * 8, 5 + r * 9, 5, 5, (r + k) % 3 ? "#d0ebff" : "#ffd43b", OUT, 0.6);
      s.rectOn(b.right, 4 + k * 8, 5 + r * 9, 5, 5, (r * 2 + k) % 3 ? "#d0ebff" : "#ffd43b", OUT, 0.6);
    }
    const card = (u: number, v: number): [number, number, number] => [24 + u, 43, 29 - v];
    s.face(card, [[0, 0], [31, 0], [31, 21], [0, 21]], "#ffffff", OUT, 1.3);
    s.rectOn(card, 0, 4, 31, 5, DARK, "none");
    s.rectOn(card, 4, 12, 7, 5, "#ffd43b", OUT, 0.7);
    s.faceLine(card, [[15, 15], [27, 15]], "#9aa1b9", 1.5);
  },
  monitoring(s: Iso, c: string) {
    // A screen with a pulse line and gauges.
    s.box(14, 0, 0, 34, 26, 4, shade(GRAY));
    s.box(27, 9, 4, 8, 6, 10, shade("#9aa1b9"));
    const b = s.box(0, 8, 13, 62, 6, 40, shade(DARK));
    s.rectOn(b.left, 3, 3, 56, 34, "#1b1d33", OUT, 0.8);
    s.faceLine(b.left, [[6, 14], [16, 14], [20, 7], [25, 21], [29, 11], [32, 14], [56, 14]], c, 2.2);
    for (let i = 0; i < 6; i++) {
      const h = [5, 8, 4, 9, 6, 10][i];
      s.rectOn(b.left, 7 + i * 5, 34 - h, 3.4, h, i === 5 ? "#ff6b6b" : "#69db7c", "none", 0);
    }
    s.circleOn(b.left, 48, 29, 5.5, "#4dabf7", OUT, 0.8, 18);
    s.face(b.left, [[48, 29], [48, 23.5], [53, 27]], "#ffd43b", OUT, 0.6);
  },
  bi(s: Iso, c: string) {
    // 3D bar chart with a rising line.
    s.box(0, 0, 0, 62, 30, 5, shade("#eef0f8"));
    const hs = [14, 24, 19, 36];
    hs.forEach((h, i) => {
      const b = s.box(5 + i * 14, 9, 5, 10, 13, h, shade([c, "#4dabf7", "#69db7c", mix(c, "#e8590c", 0.45)][i]));
      s.faceLine(b.left, [[3, 3], [3, h - 3]], "#ffffff", 1.1);
    });
    const pts: [number, number, number][] = [[10, 22, 27], [24, 22, 37], [38, 22, 33], [54, 22, 50]];
    s.line3(pts, OUT, 3.6);
    s.line3(pts, "#fa5252", 2);
    for (const p of pts) {
      const [x, y] = s.pt(...p);
      s.raw(`<circle cx="${f(x)}" cy="${f(y)}" r="2.6" fill="#ffffff" stroke="${OUT}" stroke-width="1.1"/>`);
    }
    s.grow(s.pt(54, 22, 50)[0] + 3, s.pt(54, 22, 50)[1] - 3);
  },
  ai(s: Iso, c: string) {
    // A chip with pins and a spark.
    for (let i = 0; i < 5; i++) {
      s.box(8 + i * 9, -5, 3, 4, 6, 3, shade("#ffd43b"));
      s.box(-5, 8 + i * 9, 3, 6, 4, 3, shade("#ffd43b"));
    }
    s.box(0, 0, 0, 52, 52, 10, shade(DARK));
    for (let i = 0; i < 5; i++) {
      s.box(8 + i * 9, 51, 3, 4, 6, 3, shade("#ffd43b"));
      s.box(51, 8 + i * 9, 3, 6, 4, 3, shade("#ffd43b"));
    }
    const t = s.box(8, 8, 10, 36, 36, 8, shade(c));
    const star = (u: number, v: number, r: number): UV[] => Array.from({ length: 8 }, (_, k) => {
      const a = (k / 8) * Math.PI * 2 - Math.PI / 4 - Math.PI / 2;
      const q = k % 2 ? r * 0.3 : r;
      return [u + q * Math.cos(a), v + q * Math.sin(a)] as UV;
    });
    s.face(t.top, star(17, 19, 14), "#ffffff", OUT, 1);
    s.face(t.top, star(29, 8, 6), "#ffd43b", OUT, 0.8);
  },
  vpn(s: Iso, c: string) {
    // A pipe between two ends, with a lock on it.
    const e = shade(c);
    s.box(0, 0, 0, 12, 34, 34, e);
    for (const [z, h, col] of [[8, 18, mix(c, "#ffffff", 0.45)]] as [number, number, string][]) {
      const p = s.box(12, 8, z, 54, 18, h, shade(col));
      for (let i = 0; i < 4; i++) s.faceLine(p.left, [[7 + i * 13, 0], [7 + i * 13, h]], mix(c, "#000000", 0.1), 1.6);
    }
    const r = s.box(66, 0, 0, 12, 34, 34, e);
    s.circleOn(r.right, 17, 17, 11, DARK, OUT, 1.2, 24);
    s.circleOn(r.right, 17, 17, 6.5, "#ffd43b", OUT, 0.9, 18);
    const [x, y] = s.pt(39, 26, 20);
    s.raw(
      `<path d="M ${f(x - 5)} ${f(y - 4)} V ${f(y - 9)} A 5 5 0 0 1 ${f(x + 5)} ${f(y - 9)} V ${f(y - 4)}" fill="none" stroke="${OUT}" stroke-width="5"/><path d="M ${f(x - 5)} ${f(y - 4)} V ${f(y - 9)} A 5 5 0 0 1 ${f(x + 5)} ${f(y - 9)} V ${f(y - 4)}" fill="none" stroke="#e9ecef" stroke-width="2.6"/><rect x="${f(x - 9)}" y="${f(y - 5)}" width="18" height="15" rx="3" fill="#ffd43b" stroke="${OUT}" stroke-width="1.3"/><circle cx="${f(x)}" cy="${f(y + 1.5)}" r="2" fill="${OUT}"/><path d="M ${f(x)} ${f(y + 2)} V ${f(y + 6)}" stroke="${OUT}" stroke-width="1.8" stroke-linecap="round"/>`,
    );
  },
  git(s: Iso, c: string) {
    // A slab with a branch and a merge.
    const b = s.box(0, 0, 0, 56, 56, 12, shade(c));
    for (let i = 0; i < 3; i++) s.faceLine(b.left, [[6, 4 + i * 2.5], [30 - i * 6, 4 + i * 2.5]], mix(c, "#ffffff", 0.5), 1);
    const fl = (u: number, v: number): [number, number, number] => [u, v, 12];
    s.rectOn(b.top, 4, 4, 48, 48, mix(c, "#ffffff", 0.82), OUT, 0.8);
    s.faceLine(fl, [[18, 46], [18, 10]], DARK, 3);
    s.faceLine(fl, [[18, 38], [38, 30], [38, 22], [18, 14]], c, 3);
    for (const [u, v, col] of [[18, 10, "#69db7c"], [38, 26, c], [18, 43, "#4dabf7"]] as [number, number, string][])
      s.cylinder(u, v, 12, 5, 6, col, mix(col, "#ffffff", 0.45));
  },
  cicd(s: Iso, c: string) {
    // Three stages on a line: build, test, ship.
    const base = s.box(0, 0, 0, 86, 32, 6, shade(DARK));
    for (let i = 0; i < 7; i++) s.circleOn(base.left, 7 + i * 12, 3, 1.6, "#9aa1b9", "none", 0, 8);
    const cols = ["#4dabf7", "#ffd43b", c];
    for (let i = 0; i < 3; i++) {
      const b = s.box(4 + i * 28, 6, 6, 20, 20, 20, shade(cols[i]));
      const m = b.left;
      if (i === 0) for (const p of [[[8, 6], [4, 10], [8, 14]], [[12, 6], [16, 10], [12, 14]]] as UV[][]) s.faceLine(m, p, OUT, 2);
      if (i === 1) s.faceLine(m, [[4, 10], [9, 15], [16, 5]], OUT, 2.4);
      if (i === 2) s.faceLine(m, [[10, 16], [10, 4], [5, 9], [10, 4], [15, 9]], "#ffffff", 2.4);
      if (i < 2) s.face((u, v) => [24 + i * 28 + u, 16 + v, 6.2], [[1, -2], [4, -2], [4, -5], [8, 0], [4, 5], [4, 2], [1, 2]], "#ffffff", OUT, 0.7);
    }
  },
});

/** Generated picture size on the canvas, per unit of the drawing. */
const SCALE = 1.35;

export function isoSvg(kind: IsoKind, color: string) {
  const s = new Iso(`${kind}${color.replace(/[^0-9a-z]/gi, "")}_`);
  DRAW[kind](s, color);
  return s.svg(3);
}

export function isoFile(kind: IsoKind, color: string): BinaryFile & { w: number; h: number } {
  const { svg, w, h } = isoSvg(kind, color);
  const id = `iso-${kind}-${color.replace("#", "").toLowerCase()}`;
  return { id, dataURL: `data:image/svg+xml;base64,${btoa(svg)}`, mimeType: "image/svg+xml", created: Date.now(), w: w * SCALE, h: h * SCALE };
}

/** Same picture in another colour (keeps the element's box). */
export function recolorIso(el: ImageElement, color: string): { el: ImageElement; file: BinaryFile } | null {
  const d = isoOf(el);
  if (!d) return null;
  const { w: _w, h: _h, ...file } = isoFile(d.kind, color);
  return { el: { ...el, fileId: file.id, customData: { ...(el.customData ?? {}), iso: { kind: d.kind, color } } }, file };
}

const PILL_FONT = 6;
const PILL_SIZE = 14;

/**
 * An isometric node: the 3D picture plus a pill label under it, grouped.
 * The picture comes first — it is the element arrows bind to.
 */
export function isoNode(
  kind: IsoKind,
  label: string,
  cx: number,
  top: number,
  style: ItemStyle,
  color?: string,
): { elements: DrawElement[]; files: BinaryFiles; node: ImageElement } {
  const info = isoInfo(kind);
  const col = color ?? info.color;
  const { w, h, ...file } = isoFile(kind, col);
  const files: BinaryFiles = { [file.id]: file };
  const gid = randomId();
  const base: ItemStyle = { ...style, roughness: 0, opacity: 100, strokeStyle: "solid", fillStyle: "solid" };
  const node: ImageElement = {
    ...newImage(cx - w / 2, top, w, h, file.id, base),
    groupIds: [gid],
    customData: { iso: { kind, color: col } },
  };
  const elements: DrawElement[] = [node];
  if (label.trim()) {
    const badge = iconFile(info.badge, "#1e1e1e");
    const t = newText(0, 0, label, { ...base, fontFamily: PILL_FONT, fontSize: PILL_SIZE, strokeColor: "#1e1e1e", textAlign: "left" });
    const ICON = 14;
    const pw = Math.ceil(t.width + 26 + (badge ? ICON + 6 : 0));
    const ph = Math.ceil(t.height + 10);
    const px = cx - pw / 2,
      py = top + h + 8;
    elements.push({
      ...newShape("rectangle", px, py, { ...base, strokeColor: "#1e1e1e", backgroundColor: "#ffffff", strokeWidth: 2, roundness: "round" }),
      width: pw,
      height: ph,
      roundness: { type: 3, value: ph / 2 },
      groupIds: [gid],
    });
    let tx = px + 13;
    if (badge) {
      files[badge.id] = badge;
      elements.push({ ...newImage(tx, py + (ph - ICON) / 2, ICON, ICON, badge.id, base), groupIds: [gid] });
      tx += ICON + 6;
    }
    elements.push({ ...t, x: tx, y: py + (ph - t.height) / 2, groupIds: [gid] });
  }
  return { elements, files, node };
}

// ---------------------------------------------------------------- dark canvas

/**
 * The dark canvas is the light one under `invert(93%) hue-rotate(180deg)`.
 * Icons are pictures, so they get the exact opposite colour matrix first and
 * come out looking as designed. Matrix: v = (0.93 − H⁻¹·c) / 0.86.
 */
const DARK_ROWS = (() => {
  const H = [
    [-0.574, 1.43, 0.144],
    [0.426, 0.43, 0.144],
    [0.426, 1.43, -0.856],
  ];
  const [a, b, c] = H[0],
    [d, e, g] = H[1],
    [h, i, k] = H[2];
  const det = a * (e * k - g * i) - b * (d * k - g * h) + c * (d * i - e * h);
  const inv = [
    [(e * k - g * i) / det, (c * i - b * k) / det, (b * g - c * e) / det],
    [(g * h - d * k) / det, (a * k - c * h) / det, (c * d - a * g) / det],
    [(d * i - e * h) / det, (b * h - a * i) / det, (a * e - b * d) / det],
  ];
  const off = 0.93 / 0.86;
  return inv.map((r) => [...r.map((v) => -v / 0.86), off]);
})();
const DARK_MATRIX =
  DARK_ROWS.map(([r, g, b, off]) => [r, g, b, 0, off].map((v) => v.toFixed(4)).join(" ")).join(" ") + " 0 0 0 1 0";

/** A colour that shows as `hex` once the dark canvas filter is applied. */
export function darkCompensate(hex: string): string {
  const c = rgb(hex).map((v) => v / 255);
  return `#${DARK_ROWS.map(([r, g, b, off]) =>
    Math.round(Math.min(1, Math.max(0, r * c[0] + g * c[1] + b * c[2] + off)) * 255)
      .toString(16)
      .padStart(2, "0"),
  ).join("")}`;
}

const darkCache = new Map<string, string>();
/** Data URL of an icon SVG pre-compensated for the dark canvas filter. */
export function darkIsoDataURL(dataURL: string): string {
  const hit = darkCache.get(dataURL);
  if (hit) return hit;
  const m = /^data:image\/svg\+xml;base64,(.*)$/.exec(dataURL);
  if (!m) return dataURL;
  const svg = atob(m[1]);
  const out = svg
    .replace(
      "<defs>",
      `<defs><filter id="bdk" x="-5%" y="-5%" width="110%" height="110%" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="${DARK_MATRIX}"/></filter>`,
    )
    .replace(/<\/defs>/, '</defs><g filter="url(#bdk)">')
    .replace(/<\/svg>$/, "</g></svg>");
  const url = `data:image/svg+xml;base64,${btoa(out)}`;
  darkCache.set(dataURL, url);
  return url;
}
