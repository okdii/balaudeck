// "Isometric" AI diagrams: each node is a 3D icon with a label pill, laid out
// left to right like a request's journey, joined by labelled arrows bound to
// the icons (so the simulation can route through them). Story steps from the
// AI are mapped onto the created elements.

import type { BinaryFiles, DrawElement, ImageElement, ItemStyle, LinearElement, StoryStep, TextElement } from "./types";
import type { Graph, GraphNode } from "./ai";
import { flowData } from "./themes";
import { edgePoint, layout } from "./layout";
import { isoNode, type IsoKind } from "./iso";
import { commonBounds } from "./geometry";
import { layoutBoundText, newLinear, newText } from "./scene";
import { randomId } from "./util";

/** Best icon for a node the model didn't give an isometric kind. */
function guessKind(n: GraphNode): IsoKind {
  const t = `${n.icon ?? ""} ${n.label}`.toLowerCase();
  const rules: [RegExp, IsoKind][] = [
    [/user|person|customer|people|pengguna/, "user"],
    [/mobile|phone|ios|android/, "mobile"],
    [/browser|web ?app|frontend|laptop|client/, "laptop"],
    [/proxysql|maxscale|pgbouncer|pgpool|(db|database|sql) proxy/, "proxysql"],
    [/\bvpn\b|wireguard|openvpn|tunnel|bastion/, "vpn"],
    [/typesense|elastic|opensearch|meilisearch|algolia|solr|search/, "search"],
    [/web ?socket|reverb|pusher|socket\.io|real-?time/, "websocket"],
    [/kafka|rabbit|\bnats\b|event bus|event stream|broker|pub ?\/?sub/, "broker"],
    [/scheduler|\bcron/, "scheduler"],
    [/\bauth|oauth|\bsso\b|keycloak|\blogin\b|identity/, "auth"],
    [/payment|stripe|fpx|\bsms\b|email (api|service|provider)|third[- ]party|external/, "external"],
    [/grafana|prometheus|monitor|datadog|sentry|uptime|observab/, "monitoring"],
    [/power ?bi|metabase|tableau|looker|superset|analytics|\bbi\b/, "bi"],
    [/\bllm\b|\bgpt|openai|claude|gemini|\bai\b/, "ai"],
    [/ci\/cd|\bci\b|pipeline|jenkins|github actions|gitlab ci|argo ?cd/, "cicd"],
    [/\bgit\b|github|gitlab|bitbucket|repository/, "git"],
    [/dns/, "dns"],
    [/cdn|edge|waf|cloudflare/, "cdn"],
    [/ingress/, "ingress"],
    [/\bpod\b|pods/, "pod"],
    [/k8s node|kube.*node|worker node|\bnode pool/, "k8snode"],
    [/kubernetes|k8s|\beks\b|\bgke\b|\baks\b|control plane|cluster/, "k8s"],
    [/registry|\becr\b|gcr|docker hub|harbor/, "registry"],
    [/docker host|docker|compose|swarm/, "docker"],
    [/container/, "container"],
    [/load ?balancer|lb|nginx|haproxy/, "lb"],
    [/gateway/, "gateway"],
    [/redis|cache|memcache/, "cache"],
    [/queue|sqs|stream/, "queue"],
    [/worker|job|consumer/, "worker"],
    [/\bs3\b|bucket|blob|object stor|minio|\bgcs\b|\br2\b/, "objstore"],
    [/storage|file|\bnas\b|\bnfs\b|\bsan\b|\befs\b|gluster|ceph|volume|disk/, "storage"],
    [/database|postgres|mysql|mongo|sql|\bdb\b/, "database"],
    [/firewall/, "firewall"],
    [/internet/, "globe"],
    [/cloud/, "cloud"],
    [/api/, "api"],
  ];
  return rules.find(([re]) => re.test(t))?.[1] ?? (n.shape === "database" ? "database" : "server");
}

export function isoToElements(g: Graph, style: ItemStyle): { elements: DrawElement[]; files: BinaryFiles; steps?: StoryStep[] } {
  const files: BinaryFiles = {};
  const built = new Map<string, { els: DrawElement[]; node: ImageElement; b: [number, number, number, number] }>();
  for (const n of g.nodes) {
    const r = isoNode(n.iso ?? guessKind(n), n.label, 0, 0, style);
    Object.assign(files, r.files);
    built.set(n.id, { els: r.elements, node: r.node, b: commonBounds(r.elements)! });
  }
  const size = new Map([...built].map(([id, x]) => [id, { w: x.b[2] - x.b[0] + 50, h: x.b[3] - x.b[1] + 30 }]));
  const at = layout({ ...g, direction: "LR", groups: [] , nodes: g.nodes.map((n) => ({ ...n, group: undefined })) }, size);

  const parts: DrawElement[] = [];
  const nodes = new Map<string, ImageElement>();
  const members = new Map<string, string[]>();
  for (const n of g.nodes) {
    const x = built.get(n.id)!;
    const p = at.get(n.id)!;
    const s = size.get(n.id)!;
    // Centre the icon+pill in its layout cell.
    const dx = p.x + (s.w - (x.b[2] - x.b[0])) / 2 - x.b[0];
    const dy = p.y + (s.h - (x.b[3] - x.b[1])) / 2 - x.b[1];
    const moved = x.els.map((e) => ({ ...e, x: e.x + dx, y: e.y + dy }));
    nodes.set(n.id, moved[0] as ImageElement);
    members.set(n.id, moved.map((e) => e.id));
    parts.push(...moved);
  }

  const arrows: DrawElement[] = [];
  const edgeIds: { from: string; to: string; ids: string[] }[] = [];
  for (const e of g.edges) {
    const a = nodes.get(e.from)!,
      b = nodes.get(e.to)!;
    const [sx, sy] = edgePoint(a, b.x + b.width / 2, b.y + b.height / 2, 8);
    const [ex, ey] = edgePoint(b, a.x + a.width / 2, a.y + a.height / 2, 8);
    let arrow: LinearElement = {
      ...newLinear("arrow", sx, sy, { ...style, roughness: 0, strokeWidth: 2, strokeStyle: e.dashed ? "dashed" : "solid", roundness: "sharp", arrowType: "sharp" }),
      points: [
        [0, 0],
        [ex - sx, ey - sy],
      ],
      width: Math.abs(ex - sx),
      height: Math.abs(ey - sy),
      startBinding: { elementId: a.id, focus: 0, gap: 8 },
      endBinding: { elementId: b.id, focus: 0, gap: 8 },
      startArrowhead: e.dashed ? null : "arrow",
      endArrowhead: "arrow",
      ...flowData(e),
    };
    a.boundElements = [...(a.boundElements ?? []), { id: arrow.id, type: "arrow" }];
    b.boundElements = [...(b.boundElements ?? []), { id: arrow.id, type: "arrow" }];
    const ids = [arrow.id];
    if (e.label) {
      const t: TextElement = newText(0, 0, e.label, { ...style, roughness: 0, fontFamily: 6, fontSize: 13, textAlign: "center" }, arrow.id);
      arrow = { ...arrow, boundElements: [{ id: t.id, type: "text" }] };
      const laid = layoutBoundText(arrow, t);
      arrows.push(laid.container, laid.text);
      ids.push(t.id);
    } else arrows.push(arrow);
    edgeIds.push({ from: e.from, to: e.to, ids });
  }

  // Title over the drawing.
  const header: DrawElement[] = [];
  if (g.title) {
    const all = commonBounds(parts)!;
    const t = newText(0, 0, g.title, { ...style, roughness: 0, fontFamily: 6, fontSize: 28, textAlign: "left" });
    header.push({ ...t, x: all[0], y: all[1] - 60 - t.height });
    if (g.subtitle) {
      const s = newText(0, 0, g.subtitle, { ...style, roughness: 0, fontFamily: 6, fontSize: 16, strokeColor: "#868e96", textAlign: "left" });
      header.push({ ...s, x: all[0], y: all[1] - 52 });
    }
  }

  const steps: StoryStep[] | undefined = g.steps?.map((st) => {
    const ids = st.nodes.flatMap((id) => members.get(id) ?? []);
    return { id: randomId(), title: st.title, body: st.body, ids: ids.length ? ids : [...parts, ...arrows].map((e) => e.id), ...(st.sim ? { sim: true } : {}) };
  });
  return { elements: [...arrows, ...parts, ...header], files, ...(steps?.length ? { steps } : {}) };
}
