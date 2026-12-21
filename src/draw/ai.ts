// Text → diagram. The model describes a graph (nodes + edges) as JSON; the
// layout and the drawing are done here, so the result is always tidy, editable
// and Excalidraw-compatible (labels bound to shapes, arrows bound to nodes).

import type { BinaryFiles, DrawElement, ItemStyle, LinearElement, ShapeElement, StoryStep, TextElement } from "./types";
import { boardToElements, ICON_NAMES, type NodeStatus } from "./board";
import { layoutBoundText, newDatabase, newFrame, newLinear, newShape, newText } from "./scene";
import { measureText, wrapText } from "./fonts";
import { edgePoint, layout } from "./layout";
import { isoToElements } from "./isoLayout";
import { isIsoKind, ISO_KINDS, type IsoKind } from "./iso";
import { gitToElements, parseGit, type GitGraph } from "./gitLayout";
import { FLOW_STYLES, flowData, THEMES, type FlowStyle } from "./themes";

export type NodeShape = "rectangle" | "ellipse" | "diamond" | "database";

export interface GraphNode {
  id: string;
  label: string;
  shape: NodeShape;
  color?: string;
  /** Id of the group (container) this node sits in. */
  group?: string;
  /** Board layout: second line, icon name, change status, row in its column. */
  sub?: string;
  icon?: string;
  status?: NodeStatus;
  row?: number;
  /** Isometric layout: which 3D icon. */
  iso?: IsoKind;
}

/** A story step (isometric layout): highlight some nodes and explain. */
export interface GraphStep {
  title: string;
  body: string;
  nodes: string[];
  sim?: boolean;
}

/** A labelled boundary around nodes: cloud region, VPC, subnet, team… */
export interface GraphGroup {
  id: string;
  label: string;
  color?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
  /** Animated flow (main request / data path), optionally with a style. */
  flow?: boolean;
  flowStyle?: FlowStyle;
}

export interface Graph {
  /** "board": groups are columns of cards (architecture / design review). */
  layout: "flow" | "board" | "iso" | "git";
  title?: string;
  subtitle?: string;
  direction: "LR" | "TB";
  nodes: GraphNode[];
  edges: GraphEdge[];
  groups: GraphGroup[];
  steps?: GraphStep[];
  /** Git layout: branches, commits and notes (nodes/edges unused). */
  git?: GitGraph;
  /** Colour theme the user asked for (id from THEMES). */
  theme?: string;
}

export const AI_SYSTEM = `You turn a request into a diagram for a whiteboard app.
Reply with ONE JSON object and nothing else (no prose, no code fence):
{"layout":"flow"|"board"|"iso","theme":"optional","title":"optional","subtitle":"optional","direction":"LR"|"TB","groups":[{"id":"g1","label":"VPC 10.0.0.0/16","color":"blue"}],"nodes":[{"id":"a","label":"Text","sub":"optional second line","icon":"server","status":"new","row":0,"shape":"rectangle"|"ellipse"|"diamond"|"database","color":"none"|"red"|"green"|"blue"|"yellow"|"orange"|"purple"|"gray","group":"g1","iso":"server"}],"edges":[{"from":"a","to":"b","label":"optional","dashed":false,"flow":false|true|"dots"|"dash"|"pulse"|"comet"|"chevron"}],"steps":[{"title":"DNS","body":"1-3 sentences","nodes":["a","b"],"sim":false}]}
Choose the layout:
- "board" for architecture, system design, infrastructure, integration and design-review diagrams. Groups are COLUMNS left to right (tiers such as "Clients", "Front door", "Services", "Core systems", "Data and reporting"); list groups and nodes column by column, left to right. Every node is a card: "label" is the component name, "sub" a short detail (tech, owner, volume, SLA; max ~5 words), "icon" one of: ${ICON_NAMES.join(", ")}. Optional "row" (0-based, within its column) to line cards up with the cards they talk to, so arrows run straight. Use "status" when the request is about a change or proposal: "new", "changed", "retired" or "unchanged" (otherwise omit it and use "color" sparingly). "title"/"subtitle" describe the diagram. Shape and direction are ignored in board layout.
- "iso" for explainers of how a request, message or data travels through a system (e.g. "what happens when I open a website", "how checkout works", "how our API handles a request"), and whenever the user asks for 3D, isometric or illustrated icons. Every node needs "iso", one of: ${ISO_KINDS.map((k) => k.kind).join(", ")} (user = a person, laptop = browser/web app, lb = load balancer, server = app server/service, cache = Redis/Memcached, proxysql = ProxySQL/PgBouncer/MaxScale, a database proxy that sends writes to the primary and reads to replicas (draw app → proxy → each database, and "Replicate" edges primary → replica), storage = disk/NAS/file or block storage, objstore = object storage (S3, MinIO, buckets), search = search engine (Typesense, Elasticsearch), websocket = realtime server pushing live updates (Reverb, Pusher), queue = job queue handled by one worker, broker = Kafka/RabbitMQ where every consumer gets a copy (draw app → broker → each consumer), scheduler = cron that starts jobs, auth = login/SSO/OAuth, external = third-party API (payment, SMS, email), ai = LLM/AI model, monitoring = Grafana/Prometheus, bi = Power BI/Metabase reports (connect to a replica), vpn = VPN or SSH tunnel (may sit between app and database: app → vpn → database), git = Git repository, cicd = CI/CD pipeline, cdn = CDN/edge/WAF, worker = background job processor, docker = Docker host or Compose stack, container = one container, registry = image registry (Docker Hub, ECR), k8s = Kubernetes cluster/control plane, k8snode = Kubernetes worker node, pod = Kubernetes pod or deployment replica, ingress = Kubernetes ingress/ingress controller). Name parallel servers distinctly ("App server A", "App server B"). Order nodes from the user towards the data. Edge labels are protocols or messages ("HTTPS", "SQL", "Job"), dashed for lookups such as DNS. Add "steps": 4-10 steps that tell the story in order, each with a 1-2 word "title", a "body" of 1-3 plain sentences explaining what happens and why it matters, and "nodes" (ids highlighted in that step). Make the last step {"title":"Simulation","body":"…","nodes":[all ids],"sim":true} when the system serves requests, so the reader can send test traffic through it. Groups, shape, color and direction are ignored in iso layout.
- "flow" for flowcharts, processes, decision trees, mind maps, org charts and sequences.
- "git" for git branching models (git-flow, trunk-based, GitHub flow, release/hotfix branches), commit histories and Mermaid gitGraph. Reply with this shape instead of nodes/edges: {"layout":"git","title":"optional","subtitle":"optional","branches":[{"id":"main","label":"master","note":"The main branch","color":"blue"}],"commits":[{"id":"c1","branch":"main","tag":"Tag: 1.0.0","label":"optional caption under the commit","kind":"commit"|"release"|"hotfix","from":"id of the commit a new branch starts from (its first commit only)","merge":["ids of commits merged into this one"]}],"notes":[{"commit":"c9","text":"what happens at this step"}]}. Branches top to bottom with the main branch first; commits in time order (left to right), parents always earlier; every branch's first commit has "from" except the main branch; tagged releases on the main branch are "release", hotfixes "hotfix"; colors from red, green, blue, yellow, orange, purple, teal, pink, gray. Use notes sparingly (0-4).
Rules:
- Use groups for boundaries: cloud region/VPC/subnet, on-prem vs cloud, Kubernetes cluster/namespace, team or service ownership, trust zones, tiers. One level only (no nested groups); a node belongs to at most one group; "groups" may be empty. In flow layout, things outside every boundary (users, internet, third-party APIs) get no group.
- Set "flow" on the edges of the main request or data path (the "happy path") so it is animated; leave it false elsewhere. true means dots; or pick a style: "pulse" for requests/traffic, "dash" for async messages, events and queues, "comet" for data streams and replication, "chevron" to stress direction (pipelines, CI/CD), "dots" otherwise. Use one or two styles per diagram, not all.
- "theme" (any layout, git too) only when the request asks for a look, colours or style: ${THEMES.map((t) => `"${t.id}"`).join(", ")}. clean = tidy, minimal, professional, "like eraser.io", architecture docs; neon = dark, glowing, cyber, gaming; blueprint = technical drawing, engineering; pastel = soft, friendly; sunset = warm; mono = black and white, print; classic = default hand-drawn colours. Omit it otherwise.
- Use "database" (a cylinder) for databases, data stores and caches in flow layout.
- Flowcharts: ellipse for start/end, diamond for decisions (label the yes/no edges), rectangle for steps.
- Edge labels say what flows (e.g. "Coverage check", "Logs", "Every decision"); keep them to 1-3 words.
- Labels short (max ~6 words). Write labels in the language of the request.
- "TB" for flows and hierarchies, "LR" for pipelines and request paths.
- At most 40 nodes. Every edge must reference node ids that exist.
- If the request is Mermaid, PlantUML or a list, convert it faithfully.
- Attached images or files are the source material: a photo of a whiteboard, a hand sketch or a screenshot of a diagram → recreate it faithfully as an editable diagram (same boxes, labels, arrows and grouping; read handwriting carefully); a document, config, code or schema (docker-compose, Kubernetes YAML, Terraform, SQL, README, PDF) → diagram what it describes. Follow the request text for what to change or emphasise.`;

/** Border colour for a group box of each tint. */
const STROKES: Record<string, string> = {
  red: "#e03131",
  green: "#2f9e44",
  blue: "#1971c2",
  yellow: "#f08c00",
  orange: "#e8590c",
  purple: "#6741d9",
  gray: "#868e96",
  grey: "#868e96",
};

const COLORS: Record<string, string> = {
  red: "#ffc9c9",
  green: "#b2f2bb",
  blue: "#a5d8ff",
  yellow: "#ffec99",
  orange: "#ffd8a8",
  purple: "#d0bfff",
  gray: "#e9ecef",
  grey: "#e9ecef",
};

/** Layouts the user can force from the AI popup ("auto" lets the model choose). */
export const AI_LAYOUTS = [
  { id: "auto", label: "Auto" },
  { id: "flow", label: "Flowchart" },
  { id: "board", label: "Architecture" },
  { id: "iso", label: "Isometric" },
  { id: "git", label: "Git branches" },
] as const;
export type AiLayoutChoice = (typeof AI_LAYOUTS)[number]["id"];

/** Line added to the request when the user picked a layout. */
export const layoutDirective = (l: AiLayoutChoice) => (l === "auto" ? "" : `\n\nYou MUST use "layout":"${l}" for this diagram.`);

const themeOf = (raw: unknown) => {
  const t = (raw as { theme?: unknown }).theme;
  return typeof t === "string" && THEMES.some((x) => x.id === t.trim().toLowerCase()) ? { theme: t.trim().toLowerCase() } : {};
};

/** Pull the JSON graph out of a model reply and sanity-check it. */
export function parseGraph(reply: string): Graph {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("The AI didn't return a diagram. Try rephrasing the request.");
  let raw: unknown;
  try {
    raw = JSON.parse(reply.slice(start, end + 1));
  } catch {
    throw new Error("The AI returned malformed JSON. Try again.");
  }
  const o = raw as { direction?: string; nodes?: unknown[]; edges?: unknown[]; layout?: string; title?: unknown; subtitle?: unknown };
  if (o.layout === "git" || (!Array.isArray(o.nodes) && Array.isArray((o as { commits?: unknown }).commits))) {
    const git = parseGit(raw as Record<string, unknown>);
    if (!git) throw new Error("The AI returned an empty git diagram.");
    const t = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
    return { layout: "git", title: t(o.title, 100), subtitle: t(o.subtitle, 160), direction: "LR", nodes: [], edges: [], groups: [], git, ...themeOf(raw) };
  }
  const nodes: GraphNode[] = [];
  const seen = new Set<string>();
  for (const n of Array.isArray(o.nodes) ? o.nodes : []) {
    const r = n as Record<string, unknown>;
    const id = String(r.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const shape = r.shape === "ellipse" || r.shape === "diamond" || r.shape === "database" ? r.shape : "rectangle";
    const status = ["new", "changed", "retired", "unchanged"].includes(String(r.status)) ? (r.status as NodeStatus) : undefined;
    const icon = typeof r.icon === "string" && ICON_NAMES.includes(r.icon) ? r.icon : undefined;
    const row = typeof r.row === "number" && Number.isInteger(r.row) && r.row >= 0 && r.row < 60 ? r.row : undefined;
    const sub = typeof r.sub === "string" && r.sub.trim() ? r.sub.trim().slice(0, 60) : undefined;
    const iso = isIsoKind(r.iso) ? r.iso : undefined;
    nodes.push({ id, label: String(r.label ?? id).slice(0, 120), shape, color: typeof r.color === "string" ? r.color : undefined, sub, icon, status, row, iso });
    if (nodes.length >= 60) break;
  }
  if (!nodes.length) throw new Error("The AI returned an empty diagram.");
  const groups: GraphGroup[] = [];
  const gseen = new Set<string>();
  for (const gr of Array.isArray((o as { groups?: unknown[] }).groups) ? (o as { groups: unknown[] }).groups : []) {
    const r = gr as Record<string, unknown>;
    const id = String(r.id ?? "").trim();
    if (!id || gseen.has(id)) continue;
    gseen.add(id);
    groups.push({ id, label: String(r.label ?? id).slice(0, 80), color: typeof r.color === "string" ? r.color : undefined });
    if (groups.length >= 12) break;
  }
  for (const n of nodes) {
    const raw = (Array.isArray(o.nodes) ? o.nodes : []).find((x) => String((x as Record<string, unknown>).id ?? "").trim() === n.id) as Record<string, unknown> | undefined;
    const gid = raw && typeof raw.group === "string" ? raw.group.trim() : "";
    if (gid && gseen.has(gid)) n.group = gid;
  }
  const edges: GraphEdge[] = [];
  for (const e of Array.isArray(o.edges) ? o.edges : []) {
    const r = e as Record<string, unknown>;
    const from = String(r.from ?? ""),
      to = String(r.to ?? "");
    if (!seen.has(from) || !seen.has(to) || from === to) continue;
    const fs = FLOW_STYLES.find(([k]) => k === r.flow)?.[0];
    edges.push({ from, to, label: typeof r.label === "string" && r.label.trim() ? r.label.slice(0, 60) : undefined, dashed: r.dashed === true, flow: r.flow === true || !!fs, ...(fs ? { flowStyle: fs } : {}) });
  }
  const used = new Set(nodes.map((n) => n.group).filter(Boolean));
  const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
  const steps: GraphStep[] = [];
  for (const st of Array.isArray((o as { steps?: unknown[] }).steps) ? (o as { steps: unknown[] }).steps : []) {
    const r = st as Record<string, unknown>;
    const ns = Array.isArray(r.nodes) ? r.nodes.map(String).filter((id) => seen.has(id)) : [];
    if (!ns.length && r.sim !== true) continue;
    steps.push({ title: text(r.title, 40) ?? `Step ${steps.length + 1}`, body: text(r.body, 600) ?? "", nodes: ns, ...(r.sim === true ? { sim: true } : {}) });
    if (steps.length >= 15) break;
  }
  return {
    layout: o.layout === "board" ? "board" : o.layout === "iso" || nodes.every((n) => n.iso) ? "iso" : "flow",
    ...(steps.length ? { steps } : {}),
    ...themeOf(raw),
    title: text(o.title, 100),
    subtitle: text(o.subtitle, 160),
    direction: o.direction === "LR" ? "LR" : "TB",
    nodes,
    edges,
    groups: groups.filter((gr) => used.has(gr.id)),
  };
}

/** Build whiteboard elements (and icon files) for a graph. */
export function graphToElements(g: Graph, style: ItemStyle): { elements: DrawElement[]; files: BinaryFiles; steps?: StoryStep[] } {
  if (g.layout === "board") return boardToElements(g, style);
  if (g.layout === "iso") return isoToElements(g, style);
  if (g.layout === "git" && g.git) return { elements: gitToElements(g.git, style, g.title, g.subtitle), files: {} };
  return { elements: flowToElements(g, style), files: {} };
}

/** Layered flowchart, laid out around (0, 0). */
function flowToElements(g: Graph, style: ItemStyle): DrawElement[] {
  const textStyle: ItemStyle = { ...style, textAlign: "center" };
  const MAX_TEXT = 200;
  const size = new Map<string, { w: number; h: number }>();
  for (const n of g.nodes) {
    const wrapped = wrapText(n.label, style.fontSize, style.fontFamily, MAX_TEXT);
    const m = measureText(wrapped, style.fontSize, style.fontFamily, 1.25);
    let w = Math.max(130, m.width + 40);
    let h = Math.max(64, m.height + 34);
    if (n.shape === "ellipse") (w *= 1.25), (h *= 1.2);
    if (n.shape === "diamond") (w *= 1.5), (h *= 1.5);
    if (n.shape === "database") h += 36;
    size.set(n.id, { w: Math.round(w), h: Math.round(h) });
  }
  const at = layout(g, size);

  const out: DrawElement[] = [];
  const shapes = new Map<string, ShapeElement>();
  for (const n of g.nodes) {
    const p = at.get(n.id)!;
    const { w, h } = size.get(n.id)!;
    const fill = COLORS[(n.color ?? "").toLowerCase()];
    let shape: ShapeElement = {
      ...(n.shape === "database" ? newDatabase : (x: number, y: number, s: ItemStyle) => newShape(n.shape as ShapeElement["type"], x, y, s))(p.x, p.y, {
        ...style,
        backgroundColor: fill ?? "transparent",
        fillStyle: fill ? (style.fillStyle === "solid" ? "solid" : style.fillStyle) : style.fillStyle,
      }),
      width: w,
      height: h,
    };
    const label = newText(0, 0, n.label, textStyle, shape.id);
    shape = { ...shape, boundElements: [{ id: label.id, type: "text" }] };
    const laid = layoutBoundText(shape, label);
    shapes.set(n.id, laid.container as ShapeElement);
    out.push(laid.container, laid.text);
  }

  const arrows: DrawElement[] = [];
  for (const e of g.edges) {
    const a = shapes.get(e.from)!,
      b = shapes.get(e.to)!;
    const [sx, sy] = edgePoint(a, b.x + b.width / 2, b.y + b.height / 2);
    const [ex, ey] = edgePoint(b, a.x + a.width / 2, a.y + a.height / 2);
    let arrow: LinearElement = {
      ...newLinear("arrow", sx, sy, { ...style, strokeStyle: e.dashed ? "dashed" : "solid", roundness: "round", arrowType: "round" }),
      points: [
        [0, 0],
        [ex - sx, ey - sy],
      ],
      width: Math.abs(ex - sx),
      height: Math.abs(ey - sy),
      startBinding: { elementId: a.id, focus: 0, gap: 6 },
      endBinding: { elementId: b.id, focus: 0, gap: 6 },
      startArrowhead: null,
      endArrowhead: "arrow",
      ...flowData(e),
    };
    a.boundElements = [...(a.boundElements ?? []), { id: arrow.id, type: "arrow" }];
    b.boundElements = [...(b.boundElements ?? []), { id: arrow.id, type: "arrow" }];
    if (e.label) {
      const t: TextElement = newText(0, 0, e.label, { ...textStyle, fontSize: Math.max(14, style.fontSize - 4) }, arrow.id);
      arrow = { ...arrow, boundElements: [{ id: t.id, type: "text" }] };
      const laid = layoutBoundText(arrow, t);
      arrows.push(laid.container, laid.text);
    } else arrows.push(arrow);
  }
  // Group boxes: frames around their members (drawn first, under everything).
  const frames: DrawElement[] = [];
  const PAD = 30;
  for (const gr of g.groups) {
    const members = g.nodes.filter((n) => n.group === gr.id).map((n) => shapes.get(n.id)!);
    if (!members.length) continue;
    const x0 = Math.min(...members.map((m) => m.x)) - PAD;
    const y0 = Math.min(...members.map((m) => m.y)) - PAD;
    const x1 = Math.max(...members.map((m) => m.x + m.width)) + PAD;
    const y1 = Math.max(...members.map((m) => m.y + m.height)) + PAD;
    const tint = COLORS[(gr.color ?? "").toLowerCase()];
    const f = {
      ...newFrame(x0, y0, gr.label),
      width: x1 - x0,
      height: y1 - y0,
      ...(tint ? { strokeColor: STROKES[(gr.color ?? "").toLowerCase()] ?? "#bbb", backgroundColor: tint, strokeStyle: "dashed" as const } : {}),
    };
    frames.push(f);
    const inside = new Set(members.map((m) => m.id));
    for (const m of members) for (const b of m.boundElements ?? []) if (b.type === "text") inside.add(b.id);
    for (const list of [out, arrows]) {
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        const bound =
          inside.has(el.id) ||
          (el.type === "arrow" && el.startBinding && el.endBinding && inside.has(el.startBinding.elementId) && inside.has(el.endBinding.elementId)) ||
          (el.type === "text" && el.containerId && list.some((a) => a.id === el.containerId && a.frameId === f.id));
        if (bound) list[i] = { ...el, frameId: f.id };
      }
    }
  }
  // Arrows under the shapes' labels but above nothing else: draw them first.
  return [...frames, ...arrows, ...out];
}

/** Short text summary of the current selection, sent as context. */
export function describeSelection(els: readonly DrawElement[]): string {
  const byId = new Map(els.map((e) => [e.id, e]));
  const labelOf = (id: string) => {
    const t = els.find((e) => e.type === "text" && e.containerId === id) as TextElement | undefined;
    return t?.originalText ?? "";
  };
  const lines: string[] = [];
  for (const e of els) {
    if (e.type === "text" && !e.containerId && e.originalText.trim()) lines.push(`text: ${e.originalText.trim()}`);
    if ((e.type === "rectangle" || e.type === "ellipse" || e.type === "diamond") && labelOf(e.id)) lines.push(`${e.type}: ${labelOf(e.id)}`);
    if (e.type === "arrow" && e.startBinding && e.endBinding) {
      const a = byId.get(e.startBinding.elementId),
        b = byId.get(e.endBinding.elementId);
      if (a && b) lines.push(`arrow: ${labelOf(a.id) || a.type} -> ${labelOf(b.id) || b.type}${labelOf(e.id) ? ` (${labelOf(e.id)})` : ""}`);
    }
  }
  return lines.slice(0, 80).join("\n");
}
