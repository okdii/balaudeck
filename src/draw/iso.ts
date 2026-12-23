// Isometric 3D icons (server racks, databases, laptops, …) drawn in code as
// SVG. On the canvas each icon is a plain image element whose file is the
// generated SVG, tagged with customData.iso = { kind, color } so it can be
// recoloured (the SVG is regenerated). Exported .excalidraw files keep the
// picture, so excalidraw.com shows the same icon.

import type { BinaryFile, BinaryFiles, DrawElement, ImageElement, ItemStyle } from "./types";
import { mutate, newImage, newShape, newText } from "./scene";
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
  | "cicd"
  | "vm"
  | "helmchart"
  | "pvc"
  | "mesh"
  | "artifact"
  | "tests"
  | "scanner"
  | "release"
  | "gitops"
  | "issues"
  | "iac"
  | "config"
  | "secrets"
  | "cert"
  | "terminal"
  | "backup"
  | "logs"
  | "metrics"
  | "tracing"
  | "alert"
  | "switch"
  | "router"
  | "datacenter"
  | "rdp"
  | "sftp"
  | "sshkey"
  | "mail"
  | "iot"
  | "ide"
  | "serverless"
  | "microservices"
  | "bug"
  | "docs"
  | "webhook"
  | "library"
  | "desktop"
  | "featureflag"
  | "team"
  | "review"
  | "environments"
  | "dbtable"
  | "warehouse"
  | "etl"
  | "vectordb"
  | "chat"
  | "cost";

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
  { kind: "vm", label: "Virtual machine", color: "#4dabf7", badge: "cpu" },
  { kind: "helmchart", label: "Helm chart", color: "#1864ab", badge: "helm" },
  { kind: "pvc", label: "Persistent volume", color: "#326ce5", badge: "storage" },
  { kind: "mesh", label: "Service mesh", color: "#7950f2", badge: "network" },
  { kind: "artifact", label: "Artifact repository", color: "#e67700", badge: "box" },
  { kind: "tests", label: "Automated tests", color: "#4c6ef5", badge: "check" },
  { kind: "scanner", label: "Security scan", color: "#12b886", badge: "shield" },
  { kind: "release", label: "Release / deploy", color: "#fa5252", badge: "bolt" },
  { kind: "gitops", label: "GitOps", color: "#ef7b4d", badge: "code" },
  { kind: "issues", label: "Issue board", color: "#4263eb", badge: "calendar" },
  { kind: "iac", label: "Infrastructure as code", color: "#7b42bc", badge: "code" },
  { kind: "config", label: "Config management", color: "#495057", badge: "settings" },
  { kind: "secrets", label: "Secrets vault", color: "#fab005", badge: "key" },
  { kind: "cert", label: "TLS certificate", color: "#20c997", badge: "lock" },
  { kind: "terminal", label: "Terminal", color: "#5c7cfa", badge: "terminal" },
  { kind: "backup", label: "Backup", color: "#15aabf", badge: "storage" },
  { kind: "logs", label: "Logs", color: "#339af0", badge: "logs" },
  { kind: "metrics", label: "Metrics", color: "#e6522c", badge: "chart" },
  { kind: "tracing", label: "Tracing", color: "#845ef7", badge: "chart" },
  { kind: "alert", label: "Alerting / on-call", color: "#fa5252", badge: "bell" },
  { kind: "switch", label: "Network switch", color: "#228be6", badge: "network" },
  { kind: "router", label: "Router", color: "#7048e8", badge: "network" },
  { kind: "datacenter", label: "Data center", color: "#4263eb", badge: "server" },
  { kind: "rdp", label: "Remote desktop", color: "#1c7ed6", badge: "browser" },
  { kind: "sftp", label: "File transfer", color: "#fab005", badge: "folder" },
  { kind: "sshkey", label: "SSH key", color: "#fcc419", badge: "key" },
  { kind: "mail", label: "Mail server", color: "#e64980", badge: "mail" },
  { kind: "iot", label: "IoT device", color: "#37b24d", badge: "cpu" },
  { kind: "ide", label: "Code editor", color: "#7950f2", badge: "code" },
  { kind: "serverless", label: "Serverless function", color: "#f76707", badge: "bolt" },
  { kind: "microservices", label: "Microservices", color: "#ae3ec9", badge: "box" },
  { kind: "bug", label: "Bug", color: "#e03131", badge: "search" },
  { kind: "docs", label: "Documentation", color: "#0ca678", badge: "document" },
  { kind: "webhook", label: "Webhook", color: "#d6336c", badge: "bolt" },
  { kind: "library", label: "Library / SDK", color: "#e8590c", badge: "box" },
  { kind: "desktop", label: "Desktop app", color: "#4c6ef5", badge: "browser" },
  { kind: "featureflag", label: "Feature flag", color: "#40c057", badge: "settings" },
  { kind: "team", label: "Team", color: "#3ec7a9", badge: "users" },
  { kind: "review", label: "Code review", color: "#2f9e44", badge: "check" },
  { kind: "environments", label: "Environments", color: "#fa5252", badge: "server" },
  { kind: "dbtable", label: "Table / schema", color: "#1098ad", badge: "database" },
  { kind: "warehouse", label: "Data warehouse", color: "#5f3dc4", badge: "database" },
  { kind: "etl", label: "ETL / data pipeline", color: "#f06595", badge: "settings" },
  { kind: "vectordb", label: "Vector database", color: "#7048e8", badge: "ai" },
  { kind: "chat", label: "Chat / ChatOps", color: "#4a154b", badge: "mail" },
  { kind: "cost", label: "Cloud cost", color: "#fab005", badge: "payment" },
];

/** How the picker sorts the icons; `find` = other names people search for. */
export const ISO_GROUPS: { label: string; kinds: IsoKind[] }[] = [
  { label: "Clients and network", kinds: ["user", "team", "laptop", "desktop", "mobile", "iot", "globe", "cloud", "dns", "cdn", "firewall", "vpn", "router", "switch", "lb", "gateway"] },
  { label: "Apps and services", kinds: ["server", "api", "microservices", "serverless", "worker", "scheduler", "websocket", "webhook", "auth", "mail", "external", "ai"] },
  { label: "Data and messages", kinds: ["database", "dbtable", "proxysql", "cache", "search", "vectordb", "storage", "objstore", "queue", "broker", "etl", "warehouse", "bi"] },
  { label: "Containers and Kubernetes", kinds: ["docker", "container", "vm", "registry", "k8s", "k8snode", "pod", "ingress", "svc", "helmchart", "pvc", "mesh"] },
  { label: "Software development", kinds: ["ide", "git", "review", "library", "docs", "bug", "tests", "issues", "chat"] },
  { label: "DevOps: code to release", kinds: ["cicd", "scanner", "artifact", "gitops", "environments", "featureflag", "release"] },
  { label: "DevOps: infrastructure", kinds: ["datacenter", "iac", "config", "secrets", "cert", "backup", "cost"] },
  { label: "Server access", kinds: ["terminal", "sshkey", "sftp", "rdp"] },
  { label: "DevOps: monitoring", kinds: ["monitoring", "metrics", "logs", "tracing", "alert"] },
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
  vm: "vmware proxmox ec2 hyper-v kvm hypervisor droplet vps",
  helmchart: "kustomize package chart values",
  pvc: "pvc pv volume storageclass disk longhorn ceph rook",
  mesh: "istio linkerd consul envoy sidecar mtls",
  artifact: "nexus artifactory npm maven composer package pakej",
  tests: "unit e2e cypress playwright junit phpunit selenium k6 load test ujian qa",
  scanner: "trivy snyk sonarqube sast dast vulnerability cve owasp devsecops",
  release: "rocket canary blue green rollout launch feature flag deployment",
  gitops: "argocd argo cd flux sync reconcile",
  issues: "jira trello kanban ticket backlog linear sprint tugasan",
  iac: "terraform opentofu pulumi cloudformation cdk bicep iac",
  config: "ansible puppet chef salt configmap env playbook",
  secrets: "hashicorp vault kms secret manager password sops",
  cert: "ssl https letsencrypt let's encrypt cert-manager acme sijil",
  terminal: "shell bash cli kubectl ssh console jump host",
  backup: "velero restic borg snapshot restore disaster recovery dr sandaran",
  logs: "loki elk fluentd fluent bit logstash kibana graylog splunk",
  metrics: "prometheus victoriametrics influxdb statsd telegraf slo gauge",
  tracing: "opentelemetry otel jaeger tempo zipkin apm span",
  alert: "alertmanager pagerduty opsgenie incident siren amaran on call",
  switch: "lan vlan ethernet port cisco mikrotik suis rangkaian",
  router: "wifi gateway mikrotik cisco bgp nat rangkaian",
  datacenter: "rack colocation idc server room on-premise pusat data",
  rdp: "rdp vnc teamviewer anydesk windows",
  sftp: "sftp ftp scp rsync upload download fail",
  sshkey: "ssh key private public ed25519 rsa pem kunci",
  mail: "smtp imap postfix email mailpit ses e-mel",
  iot: "sensor raspberry arduino mqtt esp32",
  ide: "ide vscode source code programming developer kod",
  serverless: "lambda cloud function edge workers faas",
  microservices: "services architecture hexagon",
  bug: "error defect issue pepijat debug exception",
  docs: "docs readme wiki confluence notion manual dokumentasi",
  webhook: "callback event hook http",
  library: "sdk framework dependency module plugin component",
  desktop: "pc computer electron tauri windows macos linux komputer",
  featureflag: "toggle launchdarkly unleash switch rollout",
  team: "developers people group organisation pasukan",
  review: "pull request merge request pr mr diff approve",
  environments: "dev staging production uat env persekitaran",
  dbtable: "sql table erd schema migration jadual",
  warehouse: "bigquery snowflake redshift clickhouse data lake olap",
  etl: "airflow dbt nifi airbyte kafka connect transform",
  vectordb: "pgvector pinecone qdrant weaviate milvus embedding rag",
  chat: "slack teams discord telegram whatsapp notification mattermost",
  cost: "finops billing budget price kos bil",
};
export function isoMatches(kind: IsoKind, query: string) {
  const hay = `${kind} ${isoInfo(kind).label} ${ISO_GROUPS.find((g) => g.kinds.includes(kind))?.label ?? ""} ${ISO_FIND[kind] ?? ""}`.toLowerCase();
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
  /** Everything drawn, as points: what the outline is made from. */
  marks: UV[] = [];
  private gid = 0;
  constructor(private ns = "i") {}

  grow(x: number, y: number) {
    this.x0 = Math.min(this.x0, x);
    this.y0 = Math.min(this.y0, y);
    this.x1 = Math.max(this.x1, x);
    this.y1 = Math.max(this.y1, y);
    this.marks.push([x, y]);
  }
  private growRing(x: number, y: number, rx: number, ry: number) {
    for (let i = 0; i < 16; i++) this.grow(x + rx * Math.cos((i * Math.PI) / 8), y + ry * Math.sin((i * Math.PI) / 8));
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
    this.growRing(tx, ty, rx, ry);
    this.growRing(bx, by, rx, ry);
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
    this.growRing(x, y, r, r);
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
  iac(s: Iso, c: string) {
    // A blueprint with blocks rising from it, the last one still an outline.
    const b = s.box(0, 0, 0, 62, 62, 4, shade(c));
    for (let i = 1; i < 6; i++) {
      s.faceLine(b.top, [[i * 10.3, 2], [i * 10.3, 60]], mix(c, "#ffffff", 0.6), 0.7);
      s.faceLine(b.top, [[2, i * 10.3], [60, i * 10.3]], mix(c, "#ffffff", 0.6), 0.7);
    }
    s.box(7, 7, 4, 20, 20, 24, shade(c));
    s.box(35, 7, 4, 20, 20, 14, shade(mix(c, "#ffffff", 0.35)));
    s.box(7, 35, 4, 20, 20, 14, shade(mix(c, "#ffffff", 0.35)));
    const q = (x: number, y: number, z: number): [number, number, number] => [35 + x, 35 + y, 4 + z];
    for (const l of [[q(0, 20, 0), q(20, 20, 0), q(20, 0, 0), q(20, 0, 14), q(0, 0, 14), q(0, 20, 14), q(0, 20, 0)], [q(0, 20, 14), q(20, 20, 14), q(20, 0, 14)], [q(20, 20, 0), q(20, 20, 14)]]) {
      s.line3(l, OUT, 3);
      s.line3(l, "#ffffff", 1.5);
    }
  },
  config(s: Iso, c: string) {
    // A mixing desk: every knob set to its place.
    const b = s.box(0, 0, 0, 64, 44, 12, shade(c));
    s.rectOn(b.left, 6, 4, 26, 4, DARK, OUT, 0.7);
    for (let i = 0; i < 3; i++) s.circleOn(b.left, 42 + i * 7, 6, 1.8, ["#69db7c", "#ffd43b", "#ff8787"][i], OUT, 0.6, 10);
    s.rectOn(b.top, 4, 4, 56, 36, mix(c, "#ffffff", 0.8), OUT, 0.8);
    [22, 10, 27, 16].forEach((v, i) => {
      const u = 11 + i * 14;
      s.faceLine(b.top, [[u, 8], [u, 36]], DARK, 2.4);
      s.box(u - 4, v - 3, 12, 8, 6, 6, shade(["#4dabf7", "#69db7c", "#ffd43b", "#f783ac"][i]));
    });
  },
  secrets(s: Iso, c: string) {
    // A safe with a dial.
    for (const [x, y] of [[4, 4], [38, 4], [4, 30], [38, 30]] as [number, number][]) s.box(x, y, 0, 6, 6, 4, shade(DARK));
    const b = s.box(0, 0, 4, 48, 40, 44, shade(c));
    s.rectOn(b.left, 5, 5, 38, 34, mix(c, "#ffffff", 0.3), OUT, 1.2);
    s.rectOn(b.left, 3, 10, 4, 7, "#adb5bd", OUT, 0.7);
    s.rectOn(b.left, 3, 27, 4, 7, "#adb5bd", OUT, 0.7);
    s.circleOn(b.left, 25, 22, 11, "#e9ecef", OUT, 1.2, 28);
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      s.faceLine(b.left, [[25 + 8.5 * Math.cos(a), 22 + 8.5 * Math.sin(a)], [25 + 10 * Math.cos(a), 22 + 10 * Math.sin(a)]], OUT, 0.9);
    }
    s.circleOn(b.left, 25, 22, 5, DARK, OUT, 0.8, 18);
    s.faceLine(b.left, [[25, 22], [28, 15]], "#ffd43b", 2);
    for (let i = 0; i < 3; i++) s.faceLine(b.right, [[8, 14 + i * 8], [32, 14 + i * 8]], mix(c, "#000000", 0.4), 1.2);
  },
  cert(s: Iso, c: string) {
    // A signed certificate with its seal.
    s.box(0, 0, 0, 60, 22, 5, shade(GRAY));
    const b = s.box(4, 8, 5, 52, 5, 42, shade("#f8f9fa"));
    s.rectOn(b.left, 3, 3, 46, 36, "#ffffff", c, 1.6);
    s.rectOn(b.left, 14, 7, 24, 4, c, "none", 0);
    for (let i = 0; i < 3; i++) s.faceLine(b.left, [[9, 17 + i * 5], [i === 2 ? 24 : 42, 17 + i * 5]], "#9aa1b9", 1.5);
    s.face(b.left, [[34, 29], [31, 42], [35.5, 39], [38, 42.5], [39, 31]], "#fa5252", OUT, 0.9);
    s.face(b.left, [[39, 31], [40, 42.5], [42.5, 39], [47, 42], [44, 29]], "#fa5252", OUT, 0.9);
    const star: UV[] = Array.from({ length: 24 }, (_, k) => {
      const a = (k / 24) * Math.PI * 2,
        r = k % 2 ? 7 : 8.6;
      return [39 + r * Math.cos(a), 27 + r * Math.sin(a)];
    });
    s.face(b.left, star, "#ffd43b", OUT, 1);
    s.faceLine(b.left, [[35.5, 27], [38, 30], [42.5, 24]], OUT, 1.8);
  },
  logs(s: Iso, c: string) {
    // Pages of log lines, each with its level.
    s.box(0, 0, 0, 58, 38, 5, shade(c));
    for (let p = 0; p < 3; p++) {
      const b = s.box(5 + p * 2, 6 + p * 9, 5, 44, 3, 40 - p * 2, shade(p === 2 ? "#ffffff" : mix(c, "#ffffff", 0.7)));
      if (p < 2) s.rectOn(b.left, 30, 2.5, 11, 3, c, "none", 0);
      else
        for (let i = 0; i < 6; i++) {
          s.rectOn(b.left, 4, 4 + i * 5.5, 7, 3.2, ["#69db7c", "#69db7c", "#ffd43b", "#69db7c", "#fa5252", "#69db7c"][i], OUT, 0.5);
          s.faceLine(b.left, [[14, 5.6 + i * 5.5], [[38, 30, 34, 26, 39, 32][i], 5.6 + i * 5.5]], "#868e96", 1.4);
        }
    }
  },
  metrics(s: Iso, c: string) {
    // A gauge with its needle in the green.
    const base = s.box(0, 0, 0, 60, 26, 7, shade(c));
    for (let i = 0; i < 5; i++) s.rectOn(base.left, 6 + i * 10, 2, 7, 3, i < 3 ? "#69db7c" : DARK, OUT, 0.6);
    const b = s.box(3, 8, 7, 54, 8, 38, shade(mix(c, "#ffffff", 0.15)));
    const at = (t: number, r: number): UV => [27 - r * Math.cos(t * Math.PI), 30 - r * Math.sin(t * Math.PI)];
    const ring = (a: number, z: number, r1: number, r0: number): UV[] => [
      ...Array.from({ length: 13 }, (_, k) => at(a + ((z - a) * k) / 12, r1)),
      ...Array.from({ length: 13 }, (_, k) => at(z - ((z - a) * k) / 12, r0)),
    ];
    s.face(b.left, [...Array.from({ length: 25 }, (_, k) => at(k / 24, 24)), [51, 34], [3, 34]], "#ffffff", OUT, 1.1);
    s.face(b.left, ring(0.03, 0.55, 21, 14), "#69db7c", OUT, 0.7);
    s.face(b.left, ring(0.55, 0.8, 21, 14), "#ffd43b", OUT, 0.7);
    s.face(b.left, ring(0.8, 0.97, 21, 14), "#fa5252", OUT, 0.7);
    s.faceLine(b.left, [[27, 30], at(0.4, 17)], OUT, 2.4);
    s.circleOn(b.left, 27, 30, 3, OUT, "none", 0, 14);
  },
  alert(s: Iso, c: string) {
    // A warning light that is going off.
    const b = s.box(0, 0, 0, 44, 44, 8, shade(DARK));
    for (let i = 0; i < 4; i++) s.face(b.left, [[3 + i * 11, 7], [8 + i * 11, 1], [13 + i * 11, 1], [8 + i * 11, 7]].map(([u, v]) => [Math.min(u, 43), v] as UV), "#ffd43b", "none", 0);
    s.cylinder(22, 22, 8, 14, 5, "#9aa1b9", "#ced4da");
    const top = s.cylinder(22, 22, 13, 11, 13, c, mix(c, "#ffffff", 0.3));
    s.grow(top.tx, top.ty - 12);
    s.raw(`<path d="M ${f(top.tx - top.rx)} ${f(top.ty)} A ${f(top.rx)} 12 0 0 1 ${f(top.tx + top.rx)} ${f(top.ty)} A ${f(top.rx)} ${f(top.ry)} 0 0 1 ${f(top.tx - top.rx)} ${f(top.ty)} Z" fill="${mix(c, "#ffffff", 0.22)}" stroke="${OUT}" stroke-width="1.3"/><path d="M ${f(top.tx - 7)} ${f(top.ty - 3)} Q ${f(top.tx - 5)} ${f(top.ty - 8)} ${f(top.tx)} ${f(top.ty - 9)}" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>`);
    const rays = [-150, -120, -90, -60, -30].map((d) => {
      const a = (d * Math.PI) / 180;
      const p = (r: number): UV => [top.tx + r * 1.1 * Math.cos(a), top.ty - 1 + r * Math.sin(a)];
      s.grow(...p(28));
      return `M ${p(19).map(f).join(" ")} L ${p(26).map(f).join(" ")}`;
    });
    s.raw(`<path d="${rays.join(" ")}" fill="none" stroke="${OUT}" stroke-width="5" stroke-linecap="round"/><path d="${rays.join(" ")}" fill="none" stroke="#ffd43b" stroke-width="2.8" stroke-linecap="round"/>`);
  },
  tracing(s: Iso, c: string) {
    // One request as a waterfall of spans.
    s.box(12, 0, 0, 40, 24, 4, shade(GRAY));
    const b = s.box(0, 9, 4, 64, 6, 44, shade(DARK));
    s.rectOn(b.left, 3, 3, 58, 38, "#ffffff", OUT, 0.8);
    for (let i = 1; i < 5; i++) s.faceLine(b.left, [[3 + i * 11.6, 5], [3 + i * 11.6, 39]], "#dee2e6", 0.8);
    const spans: [number, number, string][] = [[6, 52, c], [10, 20, "#4dabf7"], [14, 13, "#69db7c"], [32, 24, "#ffd43b"], [38, 14, "#ff8787"]];
    spans.forEach(([u, w, col], i) => {
      s.rectOn(b.left, u, 6 + i * 6.8, w, 4.8, col, OUT, 0.7);
      if (i) s.faceLine(b.left, [[u - 2, 3 + i * 6.8], [u - 2, 8.4 + i * 6.8], [u, 8.4 + i * 6.8]], "#868e96", 0.9);
    });
  },
  artifact(s: Iso, c: string) {
    // Packages ready to ship.
    s.box(0, 0, 0, 64, 48, 5, shade("#c69c6d"));
    const parcel = (x: number, y: number, z: number, w: number, d: number, h: number, col: string) => {
      const b = s.box(x, y, z, w, d, h, shade(col));
      const tape = mix(col, "#ffffff", 0.65);
      s.rectOn(b.top, w / 2 - 3, 0, 6, d, tape, OUT, 0.6);
      s.rectOn(b.left, w / 2 - 3, 0, 6, h * 0.45, tape, OUT, 0.6);
      s.rectOn(b.right, d - 13, h - 9, 9, 6, "#ffffff", OUT, 0.6);
      return b;
    };
    parcel(4, 4, 5, 28, 38, 22, c);
    parcel(35, 6, 5, 25, 36, 15, mix(c, "#4dabf7", 0.7));
    parcel(8, 9, 27, 20, 26, 14, mix(c, "#ffffff", 0.3));
  },
  helmchart(s: Iso, c: string) {
    // A chart book with the wheel on its cover.
    s.box(0, 0, 0, 46, 58, 3, shade(c));
    const pages = s.box(2, 0, 3, 42, 56, 9, shade("#f8f9fa"));
    for (let i = 1; i < 4; i++) {
      s.faceLine(pages.left, [[1, i * 2.3], [41, i * 2.3]], "#adb5bd", 0.8);
      s.faceLine(pages.right, [[1, i * 2.3], [55, i * 2.3]], "#adb5bd", 0.8);
    }
    const b = s.box(0, 0, 12, 46, 58, 3, shade(c));
    s.rectOn(b.top, 0, 0, 7, 58, mix(c, "#000000", 0.2), OUT, 0.8);
    helm(s, b.top, 26, 25, 16, "#ffffff", c);
    s.rectOn(b.top, 14, 46, 24, 5, "#ffffff", OUT, 0.7);
  },
  gitops(s: Iso, c: string) {
    // The cluster kept in step with git: two arrows going round it.
    const b = s.box(0, 0, 0, 66, 66, 6, shade(GRAY));
    const arc = (a0: number, a1: number, col: string) => {
      const at = (a: number, r: number): UV => [33 + r * Math.cos(a), 33 + r * Math.sin(a)];
      const p = Array.from({ length: 19 }, (_, k) => at(a0 + ((a1 - a0) * k) / 18, 25));
      s.faceLine(b.top, p, OUT, 7.4);
      s.faceLine(b.top, p, col, 5);
      s.face(b.top, [at(a1 - 0.05, 18), at(a1 - 0.05, 32), at(a1 + 0.42, 25)], col, OUT, 1.2);
    };
    arc(Math.PI * 1.08, Math.PI * 1.82, c);
    arc(Math.PI * 0.08, Math.PI * 0.82, mix(c, "#4dabf7", 0.75));
    const p = s.box(22, 22, 6, 22, 22, 20, shade(c));
    s.faceLine(p.top, [[7, 18], [7, 4]], "#ffffff", 1.8);
    s.faceLine(p.top, [[7, 14], [15, 10], [15, 6]], "#ffffff", 1.8);
    for (const [u, v] of [[7, 4], [7, 18], [15, 6]] as [number, number][]) s.circleOn(p.top, u, v, 2.2, "#ffd43b", OUT, 0.8, 12);
  },
  scanner(s: Iso, c: string) {
    // A package going through a scan gate.
    const base = s.box(0, 0, 0, 76, 40, 6, shade(DARK));
    for (let i = 0; i < 6; i++) s.circleOn(base.left, 8 + i * 12, 3, 1.6, "#9aa1b9", "none", 0, 8);
    s.box(26, 2, 6, 10, 5, 40, shade(c));
    const k = s.box(16, 11, 6, 40, 20, 20, shade("#ffa94d"));
    s.rectOn(k.top, 17, 0, 6, 20, "#ffe8cc", OUT, 0.6);
    s.poly3([[31, 7, 46], [31, 33, 46], [31, 33, 6], [31, 7, 6]].map(([x, y, z]) => [x + 5, y, z] as [number, number, number]), "rgba(105,219,124,0.35)", "#2b8a3e", 0.8);
    s.line3([[36, 11, 26], [36, 31, 26], [36, 31, 6]], "#fa5252", 2.2);
    s.box(26, 33, 6, 10, 5, 40, shade(c));
    const t = s.box(26, 2, 46, 10, 36, 7, shade(mix(c, "#ffffff", 0.15)));
    s.circleOn(t.right, 18, 3.5, 2, "#69db7c", OUT, 0.7, 12);
    const [x, y] = s.pt(58, 38, 21);
    s.grow(x + 13, y + 15);
    s.raw(`<path d="M ${f(x)} ${f(y - 14)} L ${f(x + 11)} ${f(y - 10)} V ${f(y)} C ${f(x + 11)} ${f(y + 7)} ${f(x + 5)} ${f(y + 12)} ${f(x)} ${f(y + 14)} C ${f(x - 5)} ${f(y + 12)} ${f(x - 11)} ${f(y + 7)} ${f(x - 11)} ${f(y)} V ${f(y - 10)} Z" fill="#40c057" stroke="${OUT}" stroke-width="1.5" stroke-linejoin="round"/><path d="M ${f(x - 5)} ${f(y)} L ${f(x - 1)} ${f(y + 4.5)} L ${f(x + 6)} ${f(y - 5)}" fill="none" stroke="#ffffff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>`);
  },
  tests(s: Iso, c: string) {
    // A checklist: passed, passed, failed, passed.
    s.box(0, 0, 0, 50, 24, 5, shade(GRAY));
    const b = s.box(3, 8, 5, 44, 5, 52, shade(c));
    s.rectOn(b.left, 4, 6, 36, 42, "#ffffff", OUT, 0.9);
    const k = s.box(16, 13, 50, 18, 3, 9, shade("#adb5bd"));
    s.circleOn(k.left, 9, 4, 1.8, DARK, "none", 0, 10);
    for (let i = 0; i < 4; i++) {
      const v = 14 + i * 9,
        bad = i === 2;
      s.rectOn(b.left, 7.5, v, 7, 7, bad ? "#fa5252" : "#69db7c", OUT, 0.8);
      if (bad) {
        s.faceLine(b.left, [[9.3, v + 1.8], [12.7, v + 5.2]], "#ffffff", 1.5);
        s.faceLine(b.left, [[12.7, v + 1.8], [9.3, v + 5.2]], "#ffffff", 1.5);
      } else s.faceLine(b.left, [[9, v + 3.8], [10.6, v + 5.4], [13.2, v + 1.8]], OUT, 1.5);
      s.faceLine(b.left, [[18, v + 3.5], [[35, 31, 34, 28][i], v + 3.5]], "#868e96", 1.6);
    }
  },
  backup(s: Iso, c: string) {
    // Tape cartridges, the newest in front.
    s.box(0, 0, 0, 66, 44, 5, shade(DARK));
    for (let p = 0; p < 3; p++) {
      const b = s.box(5, 5 + p * 12, 5, 56, 9, 34, shade(p === 2 ? c : mix(c, "#ffffff", 0.45 - p * 0.15)));
      if (p < 2) continue;
      s.rectOn(b.left, 5, 4, 46, 7, "#ffffff", OUT, 0.8);
      s.faceLine(b.left, [[9, 7.5], [34, 7.5]], "#868e96", 1.4);
      s.rectOn(b.left, 8, 14, 40, 15, DARK, OUT, 1);
      for (const u of [18, 38]) {
        s.circleOn(b.left, u, 21.5, 5.6, "#f1f3f5", OUT, 0.8, 20);
        s.circleOn(b.left, u, 21.5, 2, DARK, "none", 0, 12);
      }
      s.faceLine(b.left, [[18, 27.5], [38, 27.5]], "#c69c6d", 1.6);
    }
  },
  terminal(s: Iso, c: string) {
    // A shell window with a prompt.
    s.box(10, 0, 0, 44, 26, 4, shade(GRAY));
    const b = s.box(0, 9, 4, 64, 7, 46, shade(c));
    s.rectOn(b.left, 3, 10, 58, 33, "#1b1d33", OUT, 0.9);
    for (let i = 0; i < 3; i++) s.circleOn(b.left, 7 + i * 6, 5.4, 1.9, ["#ff6b6b", "#ffd43b", "#69db7c"][i], OUT, 0.6, 12);
    s.faceLine(b.left, [[8, 16], [13, 20.5], [8, 25]], "#69db7c", 2.6);
    s.faceLine(b.left, [[17, 25], [27, 25]], "#ffffff", 2.6);
    s.faceLine(b.left, [[8, 32], [38, 32]], "#868e96", 1.6);
    s.faceLine(b.left, [[8, 37], [28, 37]], "#868e96", 1.6);
  },
  vm(s: Iso, c: string) {
    // One host with two machines living on it, each with its own screen.
    const b = s.box(0, 0, 0, 72, 42, 13, shade(GRAY));
    for (let i = 0; i < 3; i++) s.rectOn(b.left, 5 + i * 17, 4, 13, 5, DARK, OUT, 0.7);
    s.circleOn(b.left, 62, 6.5, 2, "#69db7c", OUT, 0.6, 12);
    s.rectOn(b.right, 7, 4, 28, 5, mix(GRAY, "#000000", 0.3), OUT, 0.7);
    [c, mix(c, "#69db7c", 0.7)].forEach((col, i) => {
      const m = s.box(5 + i * 33, 7, 13, 29, 28, 26, shade(col));
      s.rectOn(m.left, 4, 4, 21, 15, "#1b1d33", OUT, 0.8);
      s.rectOn(m.left, 4, 4, 21, 3.6, "#ffffff", OUT, 0.6);
      s.faceLine(m.left, [[7, 11], [i ? 20 : 16, 11]], "#69db7c", 1.4);
      s.faceLine(m.left, [[7, 15], [i ? 14 : 20, 15]], "#ffd43b", 1.4);
      s.faceLine(m.left, [[9, 22.5], [20, 22.5]], mix(col, "#000000", 0.4), 1.6);
    });
  },
  pvc(s: Iso, c: string) {
    // A disk that outlives the pods: platter and arm.
    const b = s.box(0, 0, 0, 48, 62, 12, shade(c));
    s.rectOn(b.right, 8, 4, 30, 4, DARK, OUT, 0.7);
    s.circleOn(b.right, 50, 6, 2, "#69db7c", OUT, 0.6, 12);
    s.rectOn(b.top, 3, 3, 42, 56, mix(c, "#ffffff", 0.75), OUT, 0.9);
    s.circleOn(b.top, 24, 23, 17.5, "#dee2e6", OUT, 1.2, 36);
    s.circleOn(b.top, 24, 23, 12, "#f1f3f5", "#adb5bd", 0.8, 30);
    s.circleOn(b.top, 24, 23, 4.5, c, OUT, 1, 18);
    s.faceLine(b.top, [[38, 52], [31, 31]], OUT, 5.6);
    s.faceLine(b.top, [[38, 52], [31, 31]], "#ffd43b", 3.2);
    s.circleOn(b.top, 38, 52, 4, "#868e96", OUT, 1, 16);
    s.faceLine(b.top, [[8, 48], [22, 48]], c, 2);
    s.faceLine(b.top, [[8, 53], [18, 53]], c, 2);
  },
  mesh(s: Iso, c: string) {
    // Services wired to each other, every one with its own proxy beside it.
    const b = s.box(0, 0, 0, 68, 68, 5, shade(mix(c, "#ffffff", 0.7)));
    const at: UV[] = [[14, 14], [54, 14], [14, 54], [54, 54]];
    for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) s.faceLine(b.top, [at[i], at[j]], c, 2);
    s.cylinder(34, 34, 5, 6, 5, DARK, mix(c, "#ffffff", 0.2));
    at.forEach(([u, v], i) => {
      s.box(u - 9, v - 8, 5, 12, 16, 16, shade(["#4dabf7", "#ffa94d", "#69db7c", "#f783ac"][i]));
      s.box(u + 4, v - 4, 5, 6, 10, 9, shade(c));
    });
  },
  release(s: Iso, c: string) {
    // A rocket leaving the pad.
    const b = s.box(0, 0, 0, 46, 46, 6, shade(DARK));
    s.circleOn(b.top, 23, 23, 17, "#ffd43b", OUT, 1, 30);
    s.circleOn(b.top, 23, 23, 12.5, DARK, "none", 0, 26);
    const [x, y] = s.pt(23, 23, 22);
    s.grow(x - 17, y - 54);
    s.grow(x + 17, y);
    const p = (d: string, fill: string, w = 1.4) => `<path d="${d}" fill="${fill}" stroke="${OUT}" stroke-width="${w}" stroke-linejoin="round"/>`;
    const X = (n: number) => f(x + n),
      Y = (n: number) => f(y + n);
    s.raw(
      p(`M ${X(-6)} ${Y(-4)} Q ${X(-8)} ${Y(8)} ${X(0)} ${Y(17)} Q ${X(8)} ${Y(8)} ${X(6)} ${Y(-4)} Z`, "#ff922b") +
        `<path d="M ${X(-3)} ${Y(-3)} Q ${X(-4)} ${Y(4)} ${X(0)} ${Y(9)} Q ${X(4)} ${Y(4)} ${X(3)} ${Y(-3)} Z" fill="#ffe066"/>` +
        p(`M ${X(-8)} ${Y(-22)} L ${X(-16)} ${Y(-9)} V ${Y(0)} L ${X(-7)} ${Y(-6)} Z`, mix(c, "#000000", 0.1)) +
        p(`M ${X(8)} ${Y(-22)} L ${X(16)} ${Y(-9)} V ${Y(0)} L ${X(7)} ${Y(-6)} Z`, mix(c, "#000000", 0.3)) +
        p(`M ${X(0)} ${Y(-53)} C ${X(10)} ${Y(-43)} ${X(11)} ${Y(-22)} ${X(7)} ${Y(-4)} H ${X(-7)} C ${X(-11)} ${Y(-22)} ${X(-10)} ${Y(-43)} ${X(0)} ${Y(-53)} Z`, "#f8f9fa") +
        p(`M ${X(0)} ${Y(-53)} C ${X(4.6)} ${Y(-48.4)} ${X(7.4)} ${Y(-42)} ${X(8.6)} ${Y(-36)} H ${X(-8.6)} C ${X(-7.4)} ${Y(-42)} ${X(-4.6)} ${Y(-48.4)} ${X(0)} ${Y(-53)} Z`, c) +
        `<circle cx="${X(0)}" cy="${Y(-26)}" r="4.6" fill="#74c0fc" stroke="${OUT}" stroke-width="1.6"/>` +
        p(`M ${X(-1.6)} ${Y(-14)} H ${X(1.6)} V ${Y(1)} H ${X(-1.6)} Z`, c, 1),
    );
  },
  issues(s: Iso, c: string) {
    // A board with cards moving from to do, to doing, to done.
    s.box(8, 0, 0, 52, 24, 4, shade(GRAY));
    const b = s.box(0, 8, 4, 68, 6, 48, shade(c));
    const cols: [string, number][] = [["#ff8787", 3], ["#ffd43b", 2], ["#69db7c", 3]];
    cols.forEach(([col, n], i) => {
      const u = 4 + i * 20.5;
      s.rectOn(b.left, u, 4, 19, 40, mix(c, "#ffffff", 0.82), OUT, 0.8);
      s.rectOn(b.left, u, 4, 19, 5, col, OUT, 0.8);
      for (let k = 0; k < n; k++) {
        s.rectOn(b.left, u + 2.5, 12 + k * 10.5, 14, 8.5, "#ffffff", OUT, 0.7);
        s.faceLine(b.left, [[u + 5, 15 + k * 10.5], [u + 14, 15 + k * 10.5]], "#868e96", 1.2);
        s.circleOn(b.left, u + 13.3, 18.2 + k * 10.5, 1.4, col, "none", 0, 8);
      }
    });
  },
  switch(s: Iso, c: string) {
    // Two rows of ports with their lights, and cables plugged in.
    const b = s.box(0, 0, 0, 78, 40, 18, shade(c));
    for (let r = 0; r < 2; r++)
      for (let i = 0; i < 7; i++) {
        s.rectOn(b.left, 5 + i * 9, 3 + r * 7.5, 7, 5.5, DARK, OUT, 0.7);
        s.rectOn(b.left, 6.5 + i * 9, 6.6 + r * 7.5, 4, 1.4, (i + r) % 3 ? "#69db7c" : "#ffd43b", "none", 0);
      }
    s.circleOn(b.left, 72, 6, 2, "#69db7c", OUT, 0.6, 12);
    [["#4dabf7", 1], ["#ffd43b", 3], ["#ff8787", 5]].forEach(([col, i]) => {
      const u = 8.5 + (i as number) * 9;
      for (const [w, k] of [[4.4, OUT], [2.4, col as string]] as [number, string][]) s.line3([[u, 40, 5], [u, 48, 4], [u, 56, 0]], k, w);
    });
    s.faceLine(b.top, [[26, 14], [52, 14], [47, 10]], "#ffffff", 2.4);
    s.faceLine(b.top, [[52, 26], [26, 26], [31, 30]], "#ffffff", 2.4);
  },
  router(s: Iso, c: string) {
    // A flat box with antennas.
    for (const x of [8, 50]) {
      s.cylinder(x, 6, 12, 2, 34, DARK, "#868e96");
      s.sphere(x, 6, 47, 3, c);
    }
    const b = s.box(0, 0, 0, 58, 42, 12, shade(c));
    for (let i = 0; i < 5; i++) s.circleOn(b.left, 8 + i * 8, 6, 2, i === 4 ? "#ffd43b" : "#69db7c", OUT, 0.6, 12);
    s.circleOn(b.top, 29, 22, 15, mix(c, "#ffffff", 0.75), OUT, 1, 30);
    for (const [du, dv] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      s.faceLine(b.top, [[29 + du * 3, 22 + dv * 3], [29 + du * 11, 22 + dv * 11]], DARK, 2);
      s.faceLine(b.top, [[29 + du * 8 + dv * 3, 22 + dv * 8 + du * 3], [29 + du * 11.5, 22 + dv * 11.5], [29 + du * 8 - dv * 3, 22 + dv * 8 - du * 3]], DARK, 2);
    }
  },
  datacenter(s: Iso, c: string) {
    // Rows of racks on a raised floor.
    const b = s.box(0, 0, 0, 84, 62, 4, shade(GRAY));
    for (let i = 1; i < 6; i++) s.faceLine(b.top, [[i * 14, 0], [i * 14, 62]], "#adb5bd", 0.7);
    for (let i = 1; i < 4; i++) s.faceLine(b.top, [[0, i * 15.5], [84, i * 15.5]], "#adb5bd", 0.7);
    for (let r = 0; r < 2; r++)
      for (let i = 0; i < 4; i++) {
        const k = s.box(6 + i * 18, 5 + r * 30, 4, 18, 18, 40, shade(r ? c : mix(c, "#000000", 0.12)));
        rackSlots(s, k.left, 18, 40, c);
      }
  },
  rdp(s: Iso, c: string) {
    // A desktop shown inside another screen, with its pointer.
    s.box(18, 2, 0, 32, 24, 4, shade(GRAY));
    s.box(30, 10, 4, 8, 5, 8, shade("#9aa1b9"));
    const b = s.box(0, 9, 11, 68, 6, 46, shade(DARK));
    s.rectOn(b.left, 3, 3, 62, 40, c, OUT, 0.8);
    s.rectOn(b.left, 3, 38, 62, 5, mix(c, "#000000", 0.45), OUT, 0.7);
    s.rectOn(b.left, 11, 8, 36, 24, "#ffffff", OUT, 0.9);
    s.rectOn(b.left, 11, 8, 36, 5, mix(c, "#000000", 0.25), OUT, 0.7);
    for (let i = 0; i < 3; i++) s.faceLine(b.left, [[15, 18 + i * 4.5], [[38, 32, 27][i], 18 + i * 4.5]], "#adb5bd", 1.5);
    s.face(b.left, [[42, 18], [42, 35], [46.5, 31], [49.5, 37.5], [53, 36], [50, 29.6], [55.5, 29]], "#ffffff", OUT, 1.4);
  },
  sftp(s: Iso, c: string) {
    // Files going from one folder to the other.
    s.box(0, 0, 0, 86, 34, 4, shade(DARK));
    const folder = (x: number, col: string) => {
      const back = s.box(x, 9, 4, 32, 4, 28, shade(mix(col, "#000000", 0.12)));
      s.face(back.left, [[2, 0], [4, -4], [13, -4], [15, 0]], mix(col, "#000000", 0.12), OUT, 1);
      const paper = (u: number, v: number): [number, number, number] => [x + 4 + u, 17, 36 - v];
      s.face(paper, [[0, 0], [24, 0], [24, 20], [0, 20]], "#ffffff", OUT, 0.9);
      s.faceLine(paper, [[3, 4], [17, 4]], "#adb5bd", 1.3);
      s.box(x, 19, 4, 32, 4, 23, shade(col));
    };
    folder(3, c);
    folder(50, mix(c, "#4dabf7", 0.8));
    const ar = (u: number, v: number): [number, number, number] => [33 + u, 28, 34 - v];
    s.face(ar, [[0, 3], [11, 3], [11, 0], [19, 5.5], [11, 11], [11, 8], [0, 8]], "#69db7c", OUT, 1.1);
    s.face(ar, [[19, 16], [8, 16], [8, 13], [0, 18.5], [8, 24], [8, 21], [19, 21]], "#ffd43b", OUT, 1.1);
  },
  sshkey(s: Iso, c: string) {
    // A key lying on its card.
    const b = s.box(0, 0, 0, 72, 40, 6, shade(DARK));
    s.rectOn(b.top, 3, 3, 66, 34, "#3d4066", OUT, 0.8);
    s.faceLine(b.top, [[8, 31], [30, 31]], "#69db7c", 1.6);
    s.faceLine(b.top, [[34, 31], [46, 31]], "#868e96", 1.6);
    const up = (z: number) => (u: number, v: number): [number, number, number] => [u, v, z];
    const shape: UV[] = [[27, 13], [62, 13], [62, 24], [57, 24], [57, 19], [53, 19], [53, 25], [48, 25], [48, 19], [27, 19]];
    for (const [z, col] of [[6, mix(c, "#000000", 0.35)], [8, mix(c, "#000000", 0.35)], [11, c]] as [number, string][]) {
      s.face(up(z), shape, col, OUT, 1.1);
      s.circleOn(up(z), 19, 16, 11, col, OUT, 1.1, 28);
    }
    s.circleOn(up(11), 17, 16, 4.4, "#3d4066", OUT, 1, 18);
    s.faceLine(up(11), [[30, 15], [58, 15]], mix(c, "#ffffff", 0.6), 1.3);
  },
  mail(s: Iso, c: string) {
    // An envelope standing on a server.
    const b = s.box(0, 0, 0, 62, 36, 14, shade(GRAY));
    for (let i = 0; i < 3; i++) s.rectOn(b.left, 5 + i * 14, 4, 11, 6, DARK, OUT, 0.7);
    s.circleOn(b.left, 54, 7, 2, "#69db7c", OUT, 0.6, 12);
    const e = s.box(5, 14, 14, 52, 7, 34, shade(c));
    s.rectOn(e.left, 0, 0, 52, 34, mix(c, "#ffffff", 0.8), OUT, 1.1);
    s.faceLine(e.left, [[0, 34], [20, 15]], OUT, 1.1);
    s.faceLine(e.left, [[52, 34], [32, 15]], OUT, 1.1);
    s.face(e.left, [[0, 0], [52, 0], [26, 21]], c, OUT, 1.2);
    s.circleOn(e.left, 26, 17, 5, "#fa5252", OUT, 1, 18);
  },
  iot(s: Iso, c: string) {
    // A small board with a sensor and a signal.
    const b = s.box(0, 0, 0, 58, 44, 5, shade(c));
    for (let i = 0; i < 9; i++) s.circleOn(b.top, 6 + i * 5.7, 4, 1.4, "#ffd43b", OUT, 0.5, 8);
    s.faceLine(b.top, [[18, 28], [10, 36], [10, 40]], mix(c, "#ffffff", 0.6), 1.2);
    s.faceLine(b.top, [[24, 32], [24, 40]], mix(c, "#ffffff", 0.6), 1.2);
    s.box(12, 13, 5, 18, 18, 5, shade(DARK));
    s.box(46, 28, 5, 13, 10, 6, shade("#ced4da"));
    const t = s.cylinder(43, 15, 5, 6, 10, "#f1f3f5", "#ffffff");
    const x = t.tx,
      y = t.ty - 4;
    s.grow(x - 18, y - 22);
    s.grow(x + 18, y);
    s.raw(`<path d="${[8, 15, 22].map((r) => `M ${f(x - r * 0.72)} ${f(y - r * 0.55)} A ${r} ${r} 0 0 1 ${f(x + r * 0.72)} ${f(y - r * 0.55)}`).join(" ")}" fill="none" stroke="#fa5252" stroke-width="2.8" stroke-linecap="round"/>`);
  },
  ide(s: Iso, c: string) {
    // An editor: file tree and coloured code.
    s.box(14, 0, 0, 44, 26, 4, shade(GRAY));
    const b = s.box(0, 9, 4, 72, 7, 50, shade(c));
    s.rectOn(b.left, 3, 3, 66, 44, "#1e1e2e", OUT, 0.9);
    s.rectOn(b.left, 3, 3, 16, 44, "#313244", OUT, 0.7);
    for (let i = 0; i < 6; i++) s.faceLine(b.left, [[i % 3 ? 8 : 6, 9 + i * 6], [i % 3 ? 15 : 13, 9 + i * 6]], i === 2 ? "#ffd43b" : "#868e96", 1.4);
    const rows: [number, number, string][][] = [
      [[23, 31, "#f783ac"], [34, 48, "#74c0fc"]],
      [[27, 38, "#69db7c"], [41, 58, "#ffd43b"]],
      [[31, 46, "#ced4da"]],
      [[31, 39, "#f783ac"], [42, 62, "#69db7c"]],
      [[27, 35, "#74c0fc"]],
      [[23, 27, "#f783ac"]],
    ];
    rows.forEach((r, i) => r.forEach(([a, z, col]) => s.faceLine(b.left, [[a, 9 + i * 6.6], [z, 9 + i * 6.6]], col, 2.2)));
  },
  serverless(s: Iso, c: string) {
    // A function tile: runs on a spark, no machine under it.
    s.box(5, 5, 0, 42, 42, 4, shade(mix(c, "#ffffff", 0.65)));
    const b = s.box(0, 0, 12, 52, 52, 14, shade(c));
    s.rectOn(b.top, 5, 5, 42, 42, mix(c, "#ffffff", 0.15), OUT, 0.9);
    s.face(b.top, [[31, 8], [13, 29], [24, 29], [20, 45], [39, 23], [28, 23]], "#ffffff", OUT, 1.3);
    for (let i = 0; i < 3; i++) s.faceLine(b.left, [[8 + i * 13, 7], [16 + i * 13, 7]], mix(c, "#ffffff", 0.6), 2);
  },
  microservices(s: Iso, c: string) {
    // Small six-sided services side by side.
    s.box(0, 0, 0, 74, 74, 4, shade(GRAY));
    const hex = (cx: number, cy: number, h: number, col: string) => {
      const r = 14;
      const p = Array.from({ length: 6 }, (_, k): UV => [cx + r * Math.cos((k * Math.PI) / 3), cy + r * Math.sin((k * Math.PI) / 3)]);
      const sh = shade(col);
      const side = (a: UV, b: UV, fill: string) => s.poly3([[a[0], a[1], 4 + h], [b[0], b[1], 4 + h], [b[0], b[1], 4], [a[0], a[1], 4]], fill);
      side(p[5], p[0], sh.right);
      side(p[0], p[1], sh.right);
      side(p[1], p[2], mix(col, "#000000", 0.08));
      side(p[2], p[3], sh.left);
      s.poly3(p.map(([x, y]) => [x, y, 4 + h] as [number, number, number]), sh.top);
      s.circleOn((u, v) => [u, v, 4 + h], cx, cy, 5, "#ffffff", OUT, 1, 16);
    };
    hex(20, 20, 20, c);
    hex(53, 20, 13, "#4dabf7");
    hex(20, 53, 13, "#69db7c");
    hex(53, 53, 20, "#ffa94d");
  },
  bug(s: Iso, c: string) {
    // A bug sitting on the code.
    const b = s.box(0, 0, 0, 60, 60, 6, shade(DARK));
    [[6, 24], [6, 16], [40, 54], [44, 54], [6, 20]].forEach(([a, z], i) => s.faceLine(b.top, [[a, 8 + i * 11], [z, 8 + i * 11]], ["#74c0fc", "#69db7c", "#ffd43b", "#f783ac", "#74c0fc"][i], 2));
    const [x, y] = s.pt(30, 30, 14);
    s.grow(x - 27, y - 24);
    s.grow(x + 27, y + 17);
    const leg = `M ${f(x - 13)} ${f(y - 8)} L ${f(x - 23)} ${f(y - 15)} M ${f(x - 16)} ${f(y)} H ${f(x - 27)} M ${f(x - 13)} ${f(y + 8)} L ${f(x - 22)} ${f(y + 15)} M ${f(x + 13)} ${f(y - 8)} L ${f(x + 23)} ${f(y - 15)} M ${f(x + 16)} ${f(y)} H ${f(x + 27)} M ${f(x + 13)} ${f(y + 8)} L ${f(x + 22)} ${f(y + 15)} M ${f(x - 4)} ${f(y - 17)} L ${f(x - 9)} ${f(y - 24)} M ${f(x + 4)} ${f(y - 17)} L ${f(x + 9)} ${f(y - 24)}`;
    s.raw(
      `<path d="${leg}" fill="none" stroke="${OUT}" stroke-width="3.6" stroke-linecap="round"/><path d="${leg}" fill="none" stroke="#adb5bd" stroke-width="1.4" stroke-linecap="round"/>` +
        `<ellipse cx="${f(x)}" cy="${f(y - 13)}" rx="8" ry="6.5" fill="${DARK}" stroke="${OUT}" stroke-width="1.4"/><circle cx="${f(x - 3)}" cy="${f(y - 15)}" r="1.5" fill="#ffffff"/><circle cx="${f(x + 3)}" cy="${f(y - 15)}" r="1.5" fill="#ffffff"/>` +
        `<ellipse cx="${f(x)}" cy="${f(y + 1)}" rx="17" ry="14" fill="${c}" stroke="${OUT}" stroke-width="1.5"/><path d="M ${f(x)} ${f(y - 13)} V ${f(y + 15)}" stroke="${OUT}" stroke-width="1.6"/>` +
        [[-8, -4], [-7, 6], [8, -4], [7, 6]].map(([a, b2]) => `<circle cx="${f(x + a)}" cy="${f(y + b2)}" r="2.6" fill="${OUT}"/>`).join(""),
    );
  },
  docs(s: Iso, c: string) {
    // An open book.
    s.box(0, 0, 0, 74, 50, 3, shade(c));
    for (const x of [3, 38]) {
      const p = s.box(x, 3, 3, 33, 44, 5, shade("#f8f9fa"));
      s.faceLine(p.left, [[1, 2.5], [32, 2.5]], "#ced4da", 0.8);
      if (x === 3) {
        s.rectOn(p.top, 5, 6, 18, 4, c, "none", 0);
        for (let i = 0; i < 5; i++) s.faceLine(p.top, [[5, 16 + i * 5], [i % 2 ? 24 : 28, 16 + i * 5]], "#adb5bd", 1.4);
      } else {
        s.rectOn(p.top, 5, 6, 23, 15, mix(c, "#ffffff", 0.6), OUT, 0.8);
        s.face(p.top, [[7, 19], [13, 11], [17, 15], [21, 9], [26, 19]], c, OUT, 0.7);
        for (let i = 0; i < 3; i++) s.faceLine(p.top, [[5, 27 + i * 5], [i === 2 ? 18 : 28, 27 + i * 5]], "#adb5bd", 1.4);
      }
    }
    s.face((u, v) => [52 + u, 47, 9 - v], [[0, 0], [7, 0], [7, 14], [3.5, 10], [0, 14]], "#fa5252", OUT, 1);
  },
  webhook(s: Iso, c: string) {
    // Three ends hooked together: when this happens, call that.
    const b = s.box(0, 0, 0, 62, 62, 8, shade(DARK));
    s.rectOn(b.top, 4, 4, 54, 54, mix(c, "#ffffff", 0.82), OUT, 0.8);
    const p: UV[] = [[18, 18], [46, 24], [24, 46]];
    const cols = [c, "#4dabf7", "#69db7c"];
    const mid: UV = [30, 30];
    p.forEach((a, i) => {
      s.faceLine(b.top, [a, mid, p[(i + 1) % 3]], OUT, 5.4);
    });
    p.forEach((a, i) => s.faceLine(b.top, [a, mid], cols[i], 3.2));
    s.cylinder(30, 30, 8, 4, 3, DARK, "#868e96");
    p.forEach(([u, v], i) => s.cylinder(u, v, 8, 7, 9, cols[i], mix(cols[i], "#ffffff", 0.45)));
    s.faceLine((u, v) => [u, v, 17], [[20, 13], [15, 19], [19, 19], [16, 24]], "#ffffff", 1.8);
  },
  library(s: Iso, c: string) {
    // Building bricks other code is made with.
    const brick = (x: number, y: number, z: number, w: number, d: number, col: string) => {
      s.box(x, y, z, w, d, 13, shade(col));
      for (let u = 7; u < w; u += 14) for (let v = 7; v < d; v += 14) s.cylinder(x + u, y + v, z + 13, 3.6, 3, col, mix(col, "#ffffff", 0.45));
    };
    brick(0, 0, 0, 56, 28, c);
    brick(0, 28, 0, 28, 28, "#ffd43b");
    brick(28, 28, 0, 28, 28, "#4dabf7");
    brick(0, 0, 16, 28, 28, "#69db7c");
  },
  desktop(s: Iso, c: string) {
    // A screen and the machine beside it.
    const t = s.box(0, 0, 0, 16, 34, 44, shade(DARK));
    s.rectOn(t.left, 3, 4, 10, 4, "#868e96", OUT, 0.6);
    s.circleOn(t.left, 8, 14, 2.4, "#69db7c", OUT, 0.7, 12);
    for (let i = 0; i < 4; i++) s.faceLine(t.left, [[4, 26 + i * 4], [12, 26 + i * 4]], "#868e96", 1);
    s.box(34, 8, 0, 26, 20, 3, shade(GRAY));
    s.box(43, 15, 3, 8, 5, 10, shade("#9aa1b9"));
    const b = s.box(22, 14, 11, 52, 6, 38, shade(GRAY));
    s.rectOn(b.left, 3, 3, 46, 30, c, OUT, 0.9);
    s.rectOn(b.left, 8, 8, 24, 17, "#ffffff", OUT, 0.8);
    s.rectOn(b.left, 8, 8, 24, 4, mix(c, "#000000", 0.35), OUT, 0.6);
    s.faceLine(b.left, [[11, 16], [26, 16]], "#adb5bd", 1.4);
    s.faceLine(b.left, [[11, 20], [21, 20]], "#adb5bd", 1.4);
    s.rectOn(b.left, 36, 14, 10, 14, mix(c, "#ffffff", 0.6), OUT, 0.7);
  },
  featureflag(s: Iso, c: string) {
    // Two switches: one on, one still off.
    const b = s.box(0, 0, 0, 58, 58, 9, shade(DARK));
    s.rectOn(b.top, 4, 4, 50, 50, "#f1f3f5", OUT, 0.8);
    const toggle = (v: number, on: boolean) => {
      const col = on ? c : "#adb5bd";
      const pill = Array.from({ length: 26 }, (_, k): UV => {
        const a = (k / 26) * Math.PI * 2;
        return [29 + (Math.cos(a) > 0 ? 9 : -9) + 8 * Math.cos(a), v + 8 * Math.sin(a)];
      });
      s.face(b.top, pill, col, OUT, 1.2);
      s.cylinder(on ? 38 : 20, v, 9, 5.6, 8, "#dee2e6", "#ffffff");
    };
    toggle(18, true);
    toggle(41, false);
  },
  team(s: Iso, c: string) {
    // Three people on one platform.
    s.box(0, 0, 0, 62, 62, 5, shade(mix(c, "#ffffff", 0.35)));
    const one = (x: number, y: number, shirt: string, skin: string, hair: string) => {
      s.cylinder(x, y, 5, 5, 11, NAVY, mix(NAVY, "#ffffff", 0.2));
      s.cylinder(x, y, 16, 7.5, 14, shirt, mix(shirt, "#ffffff", 0.25));
      const [hx, hy] = s.sphere(x, y, 38, 7, skin);
      s.raw(`<path d="M ${f(hx - 7)} ${f(hy - 1)} A 7 7 0 0 1 ${f(hx + 7)} ${f(hy - 1)} Q ${f(hx)} ${f(hy - 4)} ${f(hx - 7)} ${f(hy - 1)} Z" fill="${hair}"/>`);
    };
    one(18, 18, c, "#f2b98f", DARK);
    one(48, 22, "#4dabf7", "#c68642", "#1b1b1b");
    one(22, 48, "#ffa94d", "#f6d0b1", "#8d5524");
  },
  review(s: Iso, c: string) {
    // A pull request: red and green lines, a comment and the approval.
    s.box(10, 0, 0, 50, 24, 4, shade(GRAY));
    const b = s.box(0, 8, 4, 66, 6, 50, shade(c));
    s.rectOn(b.left, 3, 3, 60, 44, "#ffffff", OUT, 0.9);
    const rows = ["", "-", "-", "+", "+", "+", ""];
    rows.forEach((k, i) => {
      const v = 5 + i * 5.8;
      if (k) s.rectOn(b.left, 5, v, 38, 5.2, k === "+" ? "#d3f9d8" : "#ffe3e3", "none", 0);
      if (k) s.faceLine(b.left, [[7, v + 2.6], [10, v + 2.6]], k === "+" ? "#2b8a3e" : "#e03131", 1.4);
      if (k === "+") s.faceLine(b.left, [[8.5, v + 1.1], [8.5, v + 4.1]], "#2b8a3e", 1.4);
      s.faceLine(b.left, [[13, v + 2.6], [[34, 38, 28, 40, 30, 36, 25][i], v + 2.6]], "#868e96", 1.3);
    });
    s.face(b.left, [[42, 8], [60, 8], [60, 19], [52, 19], [47, 24], [47, 19], [42, 19]], "#ffd43b", OUT, 1);
    s.faceLine(b.left, [[45.5, 13.5], [56.5, 13.5]], OUT, 1.4);
    s.circleOn(b.left, 51, 36, 8, "#40c057", OUT, 1.1, 22);
    s.faceLine(b.left, [[47, 36], [50, 39.5], [55.5, 32.5]], "#ffffff", 2.4);
  },
  environments(s: Iso, c: string) {
    // Dev, staging, production: the same thing on three floors.
    const cols = ["#4dabf7", "#ffd43b", c];
    cols.forEach((col, i) => {
      const z = i * 20;
      const b = s.box(0, 0, z, 60, 44, 7, shade(col));
      for (let k = 0; k <= i; k++) s.circleOn(b.left, 7 + k * 6, 3.5, 1.9, "#ffffff", OUT, 0.6, 10);
      s.rectOn(b.right, 8, 2, 26, 3, mix(col, "#000000", 0.4), "none", 0);
      if (i < 2) for (const [x, y] of [[4, 36], [52, 36], [52, 4]] as [number, number][]) s.box(x, y, z + 7, 4, 4, 13, shade("#ced4da"));
      else {
        s.box(8, 8, z + 7, 18, 26, 14, shade(mix(col, "#ffffff", 0.3)));
        s.box(34, 8, z + 7, 18, 26, 9, shade(mix(col, "#ffffff", 0.55)));
      }
    });
  },
  dbtable(s: Iso, c: string) {
    // A table: header, rows, a key column.
    const b = s.box(0, 0, 0, 74, 56, 7, shade(c));
    s.rectOn(b.top, 3, 3, 68, 50, "#ffffff", OUT, 0.9);
    s.rectOn(b.top, 3, 3, 68, 11, c, OUT, 0.9);
    for (let r = 0; r < 4; r++) {
      if (r % 2) s.rectOn(b.top, 3, 14 + r * 9.75, 68, 9.75, mix(c, "#ffffff", 0.85), "none", 0);
      s.faceLine(b.top, [[3, 14 + r * 9.75], [71, 14 + r * 9.75]], "#adb5bd", 0.8);
      s.circleOn(b.top, 11, 19 + r * 9.75, 2.4, "#ffd43b", OUT, 0.7, 12);
      s.faceLine(b.top, [[24, 19 + r * 9.75], [[40, 36, 41, 33][r], 19 + r * 9.75]], "#868e96", 1.6);
      s.faceLine(b.top, [[50, 19 + r * 9.75], [[62, 66, 59, 64][r], 19 + r * 9.75]], "#868e96", 1.6);
    }
    for (const u of [19, 45]) s.faceLine(b.top, [[u, 3], [u, 53]], OUT, 0.9);
    for (const [a, z] of [[8, 14], [24, 38], [50, 62]]) s.faceLine(b.top, [[a, 8.5], [z, 8.5]], "#ffffff", 2);
  },
  warehouse(s: Iso, c: string) {
    // A warehouse full of data.
    s.box(-4, -4, 0, 82, 64, 4, shade(GRAY));
    const b = s.box(0, 0, 4, 74, 50, 28, shade(mix(c, "#ffffff", 0.15)));
    const sh = shade(c);
    s.poly3([[74, 0, 32], [74, 25, 48], [74, 50, 32]], sh.right);
    s.poly3([[-3, 53, 30], [77, 53, 30], [77, 25, 49], [-3, 25, 49]], sh.top);
    for (let i = 1; i < 6; i++) s.line3([[-3 + i * 13.3, 53, 30], [-3 + i * 13.3, 25, 49]], mix(c, "#000000", 0.12), 1);
    s.rectOn(b.left, 10, 8, 54, 20, DARK, OUT, 1);
    for (const [u, col] of [[17, "#4dabf7"], [33, "#69db7c"], [49, "#ffd43b"]] as [number, string][]) {
      s.cylinder(u + 3, 53, 4, 5, 13, col, mix(col, "#ffffff", 0.45));
      s.band(u + 3, 53, 9, 5, OUT, 0.8);
      s.band(u + 3, 53, 13, 5, OUT, 0.8);
    }
  },
  etl(s: Iso, c: string) {
    // Raw data in at the funnel, tidy rows out at the end.
    const b = s.box(0, 0, 0, 86, 36, 7, shade(DARK));
    for (let i = 0; i < 7; i++) s.circleOn(b.left, 7 + i * 12, 3.5, 1.6, "#9aa1b9", "none", 0, 8);
    const m = s.box(6, 6, 7, 30, 24, 20, shade(c));
    s.circleOn(m.left, 15, 10, 6.5, "#ffffff", OUT, 1, 18);
    s.faceLine(m.left, [[11, 10], [15, 6.5], [19, 10], [15, 13.5], [11, 10]], c, 1.8);
    const [x, y] = s.pt(21, 18, 27);
    s.grow(x - 20, y - 26);
    s.grow(x + 20, y);
    s.raw(
      `<path d="M ${f(x - 19)} ${f(y - 18)} L ${f(x - 6)} ${f(y - 4)} V ${f(y)} A 6 3 0 0 0 ${f(x + 6)} ${f(y)} V ${f(y - 4)} L ${f(x + 19)} ${f(y - 18)} Z" fill="${mix(c, "#ffffff", 0.35)}" stroke="${OUT}" stroke-width="1.4" stroke-linejoin="round"/><ellipse cx="${f(x)}" cy="${f(y - 18)}" rx="19" ry="7.5" fill="${mix(c, "#000000", 0.35)}" stroke="${OUT}" stroke-width="1.4"/>` +
        [[-9, -18, "#ff8787"], [1, -21, "#ffd43b"], [8, -17, "#74c0fc"], [-1, -15, "#69db7c"]].map(([a, d, col]) => `<circle cx="${f(x + (a as number))}" cy="${f(y + (d as number))}" r="3.6" fill="${col}" stroke="${OUT}" stroke-width="1.1"/>`).join(""),
    );
    ["#69db7c", "#69db7c", "#69db7c"].forEach((col, i) => s.box(42 + i * 14, 12, 7, 10, 12, 9, shade(col)));
  },
  vectordb(s: Iso, c: string) {
    // A database with points in space on top of it.
    s.cylinder(28, 28, 0, 22, 12, c, mix(c, "#ffffff", 0.35));
    s.cylinder(28, 28, 13, 22, 12, c, mix(c, "#ffffff", 0.35));
    const p: [number, number, number, number, string][] = [[17, 20, 32, 4, "#ffd43b"], [40, 18, 37, 4, "#69db7c"], [20, 40, 42, 4, "#4dabf7"], [38, 38, 34, 5, "#f783ac"], [26, 24, 57, 4.4, "#ffa94d"]];
    const l = (a: number, b: number) => s.line3([[p[a][0], p[a][1], p[a][2]], [p[b][0], p[b][1], p[b][2]]], OUT, 1.5);
    l(0, 1);
    l(0, 2);
    l(1, 3);
    l(2, 3);
    l(4, 0);
    l(4, 1);
    l(4, 2);
    l(4, 3);
    for (const [x, y, z, r, col] of p) s.sphere(x, y, z, r, col);
  },
  chat(s: Iso, c: string) {
    // Two speech bubbles.
    s.box(0, 0, 0, 66, 30, 4, shade(GRAY));
    const a = s.box(3, 5, 14, 42, 6, 28, shade(c));
    s.face(a.left, [[6, 28], [16, 28], [7, 37]], c, OUT, 1.2);
    for (let i = 0; i < 3; i++) s.faceLine(a.left, [[6, 7 + i * 7], [[34, 28, 20][i], 7 + i * 7]], "#ffffff", 2.2);
    const b = s.box(27, 18, 12, 36, 6, 22, shade("#ffffff"));
    s.face(b.left, [[20, 22], [30, 22], [29, 30]], "#ffffff", OUT, 1.2);
    for (let i = 0; i < 3; i++) s.circleOn(b.left, 9 + i * 9, 11, 2.8, ["#fa5252", "#ffd43b", "#40c057"][i], OUT, 0.8, 14);
  },
  cost(s: Iso, c: string) {
    // Stacks of coins, going up.
    s.box(0, 0, 0, 66, 44, 5, shade(GRAY));
    const pile = (x: number, y: number, n: number) => {
      for (let i = 0; i < n; i++) {
        const t = s.cylinder(x, y, 5 + i * 5, 8, 4.6, c, mix(c, "#ffffff", 0.4));
        if (i === n - 1) s.raw(`<ellipse cx="${f(t.tx)}" cy="${f(t.ty)}" rx="${f(t.rx * 0.62)}" ry="${f(t.ry * 0.62)}" fill="none" stroke="${mix(c, "#000000", 0.35)}" stroke-width="1.3"/>`);
      }
    };
    pile(52, 14, 8);
    pile(33, 14, 5);
    pile(14, 14, 3);
    pile(18, 33, 1);
    pile(44, 33, 2);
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

const outlines = new Map<IsoKind, UV[]>();
/** Outline round the picture (convex), each point as a share of its box. */
export function isoOutline(kind: IsoKind): UV[] {
  const old = outlines.get(kind);
  if (old) return old;
  const s = new Iso();
  DRAW[kind]?.(s, isoInfo(kind).color);
  const pts = s.marks.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: UV[]) => {
    const out: UV[] = [];
    for (const p of list) {
      for (; out.length > 1; out.pop()) {
        const [a, b] = out.slice(-2);
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break;
      }
      out.push(p);
    }
    return out.slice(0, -1);
  };
  const { w, h } = s.svg(1);
  const hull = [...half(pts), ...half([...pts].reverse())].map(([x, y]): UV => [(x - s.x0 + 3) / w, (y - s.y0 + 3) / h]);
  outlines.set(kind, hull);
  return hull;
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

/**
 * The label under an icon fitted to its text again: the pill as wide as the
 * text needs, its small icon and text centred in it, and all of it centred
 * under the picture. Returns the elements that changed.
 */
export function fitLabel(els: readonly DrawElement[], textId: string): DrawElement[] {
  const t = els.find((e) => e.id === textId);
  const gid = t?.groupIds[0];
  if (!t || t.type !== "text" || t.containerId || !gid) return [];
  const group = els.filter((e) => !e.isDeleted && e.groupIds[0] === gid);
  const icons = group.filter((e) => isoOf(e));
  const pills = group.filter((e) => e.type === "rectangle");
  const badges = group.filter((e) => e.type === "image" && !isoOf(e));
  // Only the label as it was made; a group somebody built differently is theirs.
  if (icons.length !== 1 || pills.length > 1 || badges.length > 1 || group.length !== 2 + pills.length + badges.length || group.some((e) => e.angle)) return [];
  const icon = icons[0],
    pill = pills[0],
    badge = badges[0];
  const mid = icon.x + icon.width / 2;
  const out: DrawElement[] = [];
  const put = (e: DrawElement, to: Partial<DrawElement>) => {
    if (Object.entries(to).some(([k, v]) => Math.abs((e as unknown as Record<string, number>)[k] - (v as number)) > 0.01)) out.push(mutate(e, to));
  };
  if (!pill) {
    if (!badge && t.textAlign === "center") put(t, { x: mid - t.width / 2 });
    return out;
  }
  // A label moved off to the side stays there.
  const at = pill.x + pill.width / 2;
  const under = Math.abs(at - mid) < Math.max(icon.width, pill.width) / 2 && (pill.y > icon.y + icon.height / 2 || pill.y + pill.height < icon.y + icon.height / 2);
  const cx = under ? mid : at;
  const k = t.fontSize / PILL_SIZE;
  const lead = badge ? badge.width + 6 * k : 0;
  const w = Math.ceil(t.width + 26 * k + lead),
    h = Math.ceil(t.height + 10 * k);
  const x = cx - w / 2;
  put(pill, { x, width: w, height: h });
  if (badge) put(badge, { x: x + 13 * k, y: pill.y + (h - badge.height) / 2 });
  put(t, { x: x + (w - lead - t.width) / 2 + lead, y: pill.y + (h - t.height) / 2 });
  return out;
}

/** Labels whose text runs out of the pill (typed before the pill followed its text). */
export function overflowingLabels(els: readonly DrawElement[]): string[] {
  const pills = new Map(els.filter((e) => e.type === "rectangle" && !e.isDeleted && e.groupIds.length).map((e) => [e.groupIds[0], e]));
  return els.flatMap((t) => {
    const p = t.type === "text" && !t.isDeleted && !t.containerId ? pills.get(t.groupIds[0]) : undefined;
    return p && t.x + t.width > p.x + p.width ? [t.id] : [];
  });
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
