// Ready-made isometric diagrams. Each template is a small grid of icons joined
// by arrows; once inserted it is an ordinary drawing: move it, rename it, take
// parts away, send requests through it.

import type { BinaryFiles, DrawElement, ImageElement, ItemStyle, LinearElement, TextElement } from "./types";
import { isoFile, isoInfo, isoNode, type IsoKind } from "./iso";
import { SIZES, type SimNodeCfg } from "./sim";
import { flowData } from "./themes";
import { commonBounds, elementBounds } from "./geometry";
import { gitToElements, type GitCommit, type GitGraph } from "./gitLayout";
import { layoutBoundText, newLinear, newShape, newText } from "./scene";

/** Side of an icon an arrow leaves from or arrives at. */
type Side = "l" | "r" | "t" | "b";
interface TNode {
  kind: IsoKind;
  label: string;
  /** Place on the grid (fractions allowed). */
  col: number;
  row: number;
  color?: string;
  sim?: SimNodeCfg;
}
interface TEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
  flow?: boolean;
  s?: Side;
  e?: Side;
}
interface TZone {
  label: string;
  color: string;
  nodes: string[];
}
export interface Template {
  id: string;
  name: string;
  hint: string;
  /** Extra search words. */
  find: string;
  nodes: Record<string, TNode>;
  edges: TEdge[];
  zones?: TZone[];
  /** Branches and commits instead of icons. */
  git?: GitGraph;
}

const COL = 250,
  ROW = 205;

const n = (kind: IsoKind, label: string, col: number, row: number, more: Partial<TNode> = {}): TNode => ({ kind, label, col, row, ...more });
/** "a>b", with "a:b>c:t" to leave from the bottom of a and arrive at the top of c. */
function e(path: string, more: Partial<TEdge> = {}): TEdge {
  const [from, to] = path.split(">").map((p) => p.split(":"));
  return { from: from[0], to: to[0], s: from[1] as Side, e: to[1] as Side, ...more };
}
/** One arrow from each of `from` to each of `to`. */
const all = (from: string[], to: string[], more: Partial<TEdge> = {}) => from.flatMap((a) => to.map((b) => e(`${a}>${b}`, more)));
const c = (id: string, branch: string, more: Partial<GitCommit> = {}): GitCommit => ({ id, branch, kind: "commit", merge: [], ...more });
const DASH = { dashed: true };
const FLOW = { flow: true };

const BLUE = "#4dabf7",
  GREEN = "#51cf66",
  VIOLET = "#9775fa",
  ORANGE = "#ffa94d",
  GREY = "#adb5bd";

export const TEMPLATES: Template[] = [
  {
    id: "ha-web",
    name: "HA web server",
    hint: "Virtual IP, 2 load balancers, 3 web servers, database replica",
    find: "high availability keepalived haproxy nginx failover vip redundant three tier",
    nodes: {
      users: n("user", "Users", 0, 1),
      vip: n("lb", "Virtual IP", 1, 1, { color: "#f783ac" }),
      lb1: n("lb", "HAProxy 1", 2, 0.5),
      lb2: n("lb", "HAProxy 2 (standby)", 2, 1.5, { sim: { standby: true } }),
      w1: n("server", "Web server 1", 3, 0),
      w2: n("server", "Web server 2", 3, 1),
      w3: n("server", "Web server 3", 3, 2),
      redis: n("cache", "Redis (sessions)", 4, 0),
      proxy: n("proxysql", "ProxySQL", 4, 1),
      files: n("storage", "Shared files (NFS)", 4, 2),
      db1: n("database", "MySQL primary", 5, 0.5),
      db2: n("database", "MySQL replica", 5, 1.5),
    },
    edges: [
      e("users>vip"),
      e("vip>lb1"),
      e("vip>lb2", DASH),
      ...all(["lb1", "lb2"], ["w1", "w2", "w3"]),
      ...all(["w1", "w2", "w3"], ["redis", "proxy", "files"]),
      ...all(["proxy"], ["db1", "db2"]),
      e("db1:b>db2:t", DASH),
    ],
    zones: [
      { label: "Load balancers", color: ORANGE, nodes: ["lb1", "lb2"] },
      { label: "Web servers", color: BLUE, nodes: ["w1", "w2", "w3"] },
      { label: "Database", color: GREEN, nodes: ["db1", "db2"] },
    ],
  },
  {
    id: "small-web",
    name: "Small website",
    hint: "One server, database, cache and a nightly backup",
    find: "simple single vps lamp laravel wordpress starter",
    nodes: {
      users: n("user", "Users", 0, 0),
      fw: n("firewall", "Firewall", 1, 0),
      web: n("server", "Nginx + PHP", 2, 0, { sim: SIZES.app!.small }),
      db: n("database", "MySQL", 3, 0, { sim: SIZES.db!.small }),
      redis: n("cache", "Redis", 2, 1),
      bak: n("backup", "Nightly backup", 3, 1),
    },
    edges: [e("users>fw", { label: "HTTPS" }), e("fw>web"), e("web>db"), e("web>redis"), e("db>bak", DASH)],
    zones: [{ label: "Server", color: BLUE, nodes: ["web", "db", "redis", "bak"] }],
  },
  {
    id: "scale-web",
    name: "Web app at scale",
    hint: "CDN, load balancer, cache, object storage, queue and worker",
    find: "cdn autoscale cloud aws queue worker s3 laravel",
    nodes: {
      users: n("user", "Users", 0, 1),
      cdn: n("cdn", "CDN", 1, 1),
      lb: n("lb", "Load balancer", 2, 1),
      a1: n("server", "App 1", 3, 0.5),
      a2: n("server", "App 2", 3, 1.5),
      redis: n("cache", "Redis", 4, 0),
      db: n("database", "Primary database", 4, 1),
      rep: n("database", "Read replica", 5, 1),
      s3: n("objstore", "Object storage", 4, 2),
      q: n("queue", "Queue", 4, 3),
      job: n("worker", "Worker", 5, 3),
      mail: n("mail", "Email", 6, 3),
    },
    edges: [
      e("users>cdn"),
      e("cdn>lb"),
      ...all(["lb"], ["a1", "a2"]),
      ...all(["a1", "a2"], ["redis", "db", "s3", "q"]),
      e("db>rep", DASH),
      e("q>job"),
      e("job:t>s3:r"),
      e("job>mail"),
    ],
    zones: [{ label: "App servers", color: BLUE, nodes: ["a1", "a2"] }],
  },
  {
    id: "ha-db",
    name: "HA database",
    hint: "2 ProxySQL, primary with 2 replicas, backup",
    find: "high availability mysql postgres replication failover read write split proxysql",
    nodes: {
      users: n("user", "Users", 0, 1),
      a1: n("server", "App 1", 1, 0.5),
      a2: n("server", "App 2", 1, 1.5),
      p1: n("proxysql", "ProxySQL 1", 2, 0.5),
      p2: n("proxysql", "ProxySQL 2", 2, 1.5),
      db: n("database", "Primary", 3, 0, { sim: SIZES.db!.large }),
      r1: n("database", "Replica 1", 3, 1, { sim: SIZES.db!.large }),
      r2: n("database", "Replica 2", 3, 2, { sim: SIZES.db!.large }),
      bak: n("backup", "Nightly backup", 3, 3),
    },
    edges: [
      ...all(["users"], ["a1", "a2"]),
      ...all(["a1", "a2"], ["p1", "p2"]),
      ...all(["p1", "p2"], ["db", "r1", "r2"]),
      e("db:b>r1:t", DASH),
      e("db:r>r2:r", DASH),
      e("r2>bak", DASH),
    ],
    zones: [{ label: "Database cluster", color: GREEN, nodes: ["db", "r1", "r2"] }],
  },
  {
    id: "cicd",
    name: "CI/CD pipeline",
    hint: "From the developer's code to production, with tests and approval",
    find: "ci cd dev developer github gitlab jenkins deploy release flow build",
    nodes: {
      plan: n("issues", "Plan", 0, 1),
      dev: n("team", "Developers", 0, 0, { sim: { role: "none" } }),
      ide: n("ide", "Code", 1, 0),
      git: n("git", "Git push", 2, 0),
      pr: n("review", "Code review", 3, 0),
      ci: n("cicd", "Build", 4, 0),
      test: n("tests", "Automated tests", 5, 0),
      scan: n("scanner", "Security scan", 5, 1),
      reg: n("registry", "Image registry", 4, 1),
      stg: n("server", "Staging", 3, 1),
      ok: n("featureflag", "Approval", 2, 1),
      rel: n("release", "Deploy", 1, 1),
      p1: n("server", "Production 1", 1, 2.2),
      p2: n("server", "Production 2", 2, 2.2),
      mon: n("monitoring", "Monitoring", 3, 2.2),
      alert: n("alert", "Alert", 4, 2.2),
      chat: n("chat", "Team chat", 5, 2.2),
    },
    edges: [
      e("plan>dev"),
      e("dev>ide", FLOW),
      e("ide>git", FLOW),
      e("git>pr", FLOW),
      e("pr>ci", FLOW),
      e("ci>test", FLOW),
      e("test>scan", FLOW),
      e("scan>reg", FLOW),
      e("reg>stg", FLOW),
      e("stg>ok", FLOW),
      e("ok>rel", FLOW),
      e("rel>p1", FLOW),
      e("rel:b>p2:t", FLOW),
      e("p2>mon", DASH),
      e("mon>alert", DASH),
      e("alert>chat", DASH),
    ],
    zones: [
      { label: "Continuous integration", color: BLUE, nodes: ["ci", "test", "scan", "reg"] },
      { label: "Live", color: GREEN, nodes: ["p1", "p2"] },
    ],
  },
  {
    id: "git-workflow",
    name: "Git workflow",
    hint: "main, develop, feature and release branches, step by step",
    find: "git flow gitflow branch branching strategy merge pull request feature release tag dev",
    nodes: {},
    edges: [],
    git: {
      branches: [
        { id: "main", label: "main", note: "What runs in production", color: "blue" },
        { id: "release", label: "release/1.1", note: "Getting ready to ship", color: "yellow" },
        { id: "develop", label: "develop", note: "Finished work comes together", color: "green" },
        { id: "f1", label: "feature/login", note: "One branch per task", color: "purple" },
        { id: "f2", label: "feature/report", note: "One branch per task", color: "orange" },
      ],
      commits: [
        c("m1", "main", { kind: "release", tag: "v1.0" }),
        c("d1", "develop", { from: "m1" }),
        c("a1", "f1", { from: "d1" }),
        c("b1", "f2", { from: "d1" }),
        c("a2", "f1"),
        c("d2", "develop", { merge: ["a2"], tag: "PR" }),
        c("b2", "f2"),
        c("b3", "f2"),
        c("d3", "develop", { merge: ["b3"], tag: "PR" }),
        c("r1", "release", { from: "d3", tag: "1.1-rc1" }),
        c("r2", "release", { label: "Last fixes" }),
        c("m2", "main", { kind: "release", merge: ["r2"], tag: "v1.1" }),
        c("d4", "develop", { merge: ["r2"], label: "Fixes come back" }),
      ],
      notes: [
        { commit: "a1", text: "Start every task from the newest develop" },
        { commit: "b3", text: "Open a pull request: review and tests must pass before it is merged" },
        { commit: "d4", text: "Merge the release back, so develop has its fixes too" },
      ],
    },
  },
  {
    id: "github-flow",
    name: "GitHub flow",
    hint: "Only main and short branches: pull request, merge, deploy",
    find: "git github flow simple trunk branch pull request pr merge deploy continuous small team",
    nodes: {},
    edges: [],
    git: {
      branches: [
        { id: "main", label: "main", note: "Always ready to deploy", color: "blue" },
        { id: "f1", label: "feature/login", note: "One short branch per change", color: "purple" },
        { id: "f2", label: "fix/typo", note: "Fixes work the same way", color: "orange" },
      ],
      commits: [
        c("m1", "main", { kind: "release", tag: "Live" }),
        c("a1", "f1", { from: "m1" }),
        c("a2", "f1"),
        c("m2", "main", { kind: "release", merge: ["a2"], tag: "PR → Live" }),
        c("b1", "f2", { from: "m2" }),
        c("m3", "main", { kind: "release", merge: ["b1"], tag: "PR → Live" }),
      ],
      notes: [
        { commit: "a1", text: "Branch from main" },
        { commit: "a2", text: "Pull request: review, tests" },
        { commit: "m2", text: "Merge and deploy" },
      ],
    },
  },
  {
    id: "hotfix-branches",
    name: "Hotfix branches",
    hint: "Urgent fix from main, then merged to main and develop",
    find: "git flow gitflow hotfix branch urgent patch tag production bug",
    nodes: {},
    edges: [],
    git: {
      branches: [
        { id: "main", label: "main", note: "What runs in production", color: "blue" },
        { id: "hotfix", label: "hotfix/1.0.1", note: "Only the urgent fix", color: "red" },
        { id: "develop", label: "develop", note: "Next version, not ready yet", color: "green" },
      ],
      commits: [
        c("m1", "main", { kind: "release", tag: "v1.0" }),
        c("d1", "develop", { from: "m1" }),
        c("d2", "develop", { label: "New work" }),
        c("h1", "hotfix", { kind: "hotfix", from: "m1", label: "Fix" }),
        c("h2", "hotfix", { kind: "hotfix", label: "Test" }),
        c("m2", "main", { kind: "release", merge: ["h2"], tag: "v1.0.1" }),
        c("d3", "develop", { merge: ["h2"], label: "Same fix" }),
        c("d4", "develop", { label: "New work" }),
        c("m3", "main", { kind: "release", merge: ["d4"], tag: "v1.1" }),
      ],
      notes: [
        { commit: "h1", text: "Branch from main, not develop: unfinished work must not go live" },
        { commit: "d3", text: "Merge into develop too, or the bug returns in the next version" },
      ],
    },
  },
  {
    id: "hotfix",
    name: "Hotfix flow",
    hint: "From a production alert to a tested fix that is live",
    find: "git urgent patch incident on-call rollback production bug emergency devops dev",
    nodes: {
      alert: n("alert", "Production alert", 0, 0),
      call: n("team", "On-call engineer", 1, 0, { sim: { role: "none" } }),
      tick: n("issues", "Incident ticket", 2, 0),
      br: n("git", "Branch from main", 3, 0),
      fix: n("bug", "Fix the bug", 4, 0),
      test: n("tests", "Run tests", 5, 0),
      pr: n("review", "Quick review", 5, 1),
      merge: n("git", "Merge + tag v1.0.1", 4, 1),
      ci: n("cicd", "Build", 3, 1),
      rel: n("release", "Deploy", 2, 1),
      prod: n("server", "Production", 1, 1),
      mon: n("monitoring", "Check it is fixed", 0, 1),
      dev: n("git", "Merge to develop", 4, 2, { color: "#40c057" }),
      back: n("artifact", "Rollback if it fails", 2, 2),
      doc: n("docs", "Post-mortem", 0, 2),
    },
    edges: [
      ...["alert>call", "call>tick", "tick>br", "br>fix", "fix>test", "test>pr", "pr>merge", "merge>ci", "ci>rel", "rel>prod", "prod>mon"].map((p) => e(p, FLOW)),
      e("merge>dev", DASH),
      e("rel>back", DASH),
      e("mon>doc", DASH),
    ],
  },
  {
    id: "git-servers",
    name: "Dev → staging → production",
    hint: "Everything on develop moves up together after it is tested",
    find: "uat user acceptance test pass fail git workflow environments environment promote develop staging main branch dev server prod production uat qa deploy release",
    nodes: {
      dev: n("team", "Developers", 0, 0, { sim: { role: "none" } }),
      feat: n("git", "Feature branch", 0, 1),
      bd: n("git", "Merge to develop", 1, 0, { color: "#40c057" }),
      sd: n("server", "Dev server", 1, 1),
      td: n("tests", "Test on dev", 2, 1),
      bs: n("git", "Merge to staging", 3, 0, { color: "#f59f00" }),
      ss: n("server", "Staging server", 3, 1),
      ts: n("user", "User test (UAT)", 4, 1, { sim: { role: "none" } }),
      bug: n("bug", "Fix on develop", 4, 2.3),
      again: n("git", "Merge fix to staging", 3, 2.3, { color: "#f59f00" }),
      bm: n("git", "Merge to main + tag", 5, 0, { color: "#339af0" }),
      sp: n("server", "Production server", 5, 1),
      mon: n("monitoring", "Monitoring", 6, 1),
      back: n("artifact", "Rollback if it fails", 5, 2.3),
    },
    edges: [
      ...["dev>feat", "feat>bd", "bd>sd", "sd>td", "td>bs", "bs>ss", "ss>ts", "bm>sp", "sp>mon"].map((p) => e(p, FLOW)),
      e("ts>bm", { ...FLOW, label: "Pass" }),
      e("ts>bug", { ...DASH, label: "Fail" }),
      e("bug>again", DASH),
      e("again>ss", { ...DASH, label: "Test again" }),
      e("sp>back", DASH),
    ],
    zones: [
      { label: "Dev", color: GREEN, nodes: ["bd", "sd", "td"] },
      { label: "Staging", color: ORANGE, nodes: ["bs", "ss", "ts"] },
      { label: "Production", color: BLUE, nodes: ["bm", "sp", "mon"] },
    ],
  },
  {
    id: "partial-release",
    name: "Release only what is ready",
    hint: "One feature goes to production, the other stays on dev",
    find: "uat user acceptance test pass fail git workflow partial selective release feature branch environment develop staging main dev server prod production cherry pick not ready in progress promote",
    nodes: {
      main: n("git", "Branch from main", 0, 1.15, { color: "#339af0" }),
      login: n("git", "feature/login", 1, 0, { color: "#40c057" }),
      report: n("git", "feature/report", 1, 2.3, { color: "#f59f00" }),
      bd: n("git", "Merge both to develop", 1, 1.15, { color: "#7950f2" }),
      sd: n("server", "Dev server", 2, 1.15),
      td: n("tests", "Test on dev", 3, 1.15),
      ready: n("review", "Login: ready", 3, 0),
      wait: n("bug", "Report: not ready yet", 3, 2.3),
      bs: n("git", "Merge login to staging", 4, 0, { color: "#f59f00" }),
      ss: n("server", "Staging server", 4, 1.15),
      ts: n("user", "User test (UAT)", 5, 1.15, { sim: { role: "none" } }),
      fix: n("bug", "Fix on feature/login", 5, 2.3),
      again: n("git", "Merge fix to staging", 4, 2.3, { color: "#f59f00" }),
      bm: n("git", "Merge login to main", 6, 0, { color: "#339af0" }),
      sp: n("server", "Production server", 6, 1.15),
    },
    edges: [
      ...["main>report", "main>login", "login>bd", "report>bd", "bd>sd", "sd>td", "td>ready", "login>ready", "ready>bs", "bs>ss", "ss>ts", "bm>sp"].map((p) => e(p, FLOW)),
      e("ts>bm", { ...FLOW, label: "Pass" }),
      e("ts>fix", { ...DASH, label: "Fail" }),
      e("fix>again", DASH),
      e("again>ss", { ...DASH, label: "Test again" }),
      e("td>wait", DASH),
      e("wait>report", { ...DASH, label: "Keep working" }),
    ],
    zones: [
      { label: "Dev: both", color: GREEN, nodes: ["bd", "sd", "td"] },
      { label: "Staging: login only", color: ORANGE, nodes: ["bs", "ss", "ts"] },
      { label: "Production: login only", color: BLUE, nodes: ["bm", "sp"] },
    ],
  },
  {
    id: "hotfix-servers",
    name: "Hotfix: staging → production → dev",
    hint: "Branch from prod, fix, test on staging, release, then update dev",
    find: "uat user acceptance test pass fail git workflow hotfix environments environment urgent patch staging main develop branch dev server prod production bug release back merge",
    nodes: {
      alert: n("alert", "Bug in production", 0, 0),
      prod: n("git", "prod branch (main)", 0, 1, { color: "#339af0" }),
      br: n("git", "New hotfix branch", 1, 0, { color: "#e03131" }),
      fix: n("bug", "Fix the bug", 1, 1),
      bs: n("git", "Hotfix to staging", 2, 0, { color: "#f59f00" }),
      ss: n("server", "Staging server", 2, 1),
      ts: n("user", "User test (UAT)", 3, 1, { sim: { role: "none" } }),
      bug: n("bug", "Fix on hotfix branch", 3, 2.3),
      again: n("git", "Merge fix to staging", 2, 2.3, { color: "#f59f00" }),
      bm: n("git", "Merge to prod + tag", 4, 0, { color: "#339af0" }),
      sp: n("server", "Production server", 4, 1),
      ok: n("monitoring", "Check it is fixed", 5, 1),
      back: n("artifact", "Rollback if it fails", 4, 2.3),
      bd: n("git", "Merge to develop", 6, 0, { color: "#40c057" }),
      sd: n("server", "Dev server", 6, 1),
    },
    edges: [
      ...["alert>prod", "prod>br", "br>fix", "fix>bs", "bs>ss", "ss>ts", "bm>sp", "sp>ok", "ok>bd", "bd>sd"].map((p) => e(p, FLOW)),
      e("ts>bm", { ...FLOW, label: "Pass" }),
      e("ts>bug", { ...DASH, label: "Fail" }),
      e("bug>again", DASH),
      e("again>ss", { ...DASH, label: "Test again" }),
      e("sp>back", DASH),
    ],
    zones: [
      { label: "Staging", color: ORANGE, nodes: ["bs", "ss", "ts"] },
      { label: "Production", color: BLUE, nodes: ["bm", "sp", "ok"] },
      { label: "Dev", color: GREEN, nodes: ["bd", "sd"] },
    ],
  },
  {
    id: "gitops",
    name: "GitOps to Kubernetes",
    hint: "CI builds the image, the cluster follows the config repo",
    find: "argocd flux k8s kubernetes helm deploy ci cd dev",
    nodes: {
      dev: n("team", "Developers", 0, 0),
      app: n("git", "App repo", 1, 0),
      ci: n("cicd", "Build + test", 2, 0),
      reg: n("registry", "Image registry", 3, 0),
      cfg: n("git", "Config repo", 2, 1, { color: "#7950f2" }),
      sync: n("gitops", "GitOps sync", 3, 1),
      k8s: n("k8s", "Kubernetes", 4, 0.5),
      sec: n("secrets", "Secrets vault", 4, 1.5),
      mon: n("monitoring", "Monitoring", 5, 0.5),
    },
    edges: [
      e("dev>app", FLOW),
      e("app>ci", FLOW),
      e("ci>reg", FLOW),
      e("ci>cfg", FLOW),
      e("cfg>sync", FLOW),
      e("sync>k8s", FLOW),
      e("reg>k8s", FLOW),
      e("sec>k8s", DASH),
      e("k8s>mon", DASH),
    ],
  },
  {
    id: "blue-green",
    name: "Blue-green deployment",
    hint: "The new version waits next to the live one, then traffic switches",
    find: "zero downtime canary rollout release rollback switch",
    nodes: {
      users: n("user", "Users", 0, 0.5),
      lb: n("lb", "Load balancer", 1, 0.5),
      blue: n("server", "Blue: v1 (live)", 2, 0, { color: "#339af0" }),
      green: n("server", "Green: v2 (ready)", 2, 1, { color: "#40c057", sim: { standby: true } }),
      db: n("database", "Database", 3, 0.5),
      ci: n("cicd", "CI/CD", 1, 2),
      test: n("tests", "Smoke tests", 2, 2),
    },
    edges: [e("users>lb"), e("lb>blue"), e("lb>green", DASH), ...all(["blue", "green"], ["db"]), e("ci>test", FLOW), e("test>green", FLOW)],
  },
  {
    id: "microservices",
    name: "Microservices",
    hint: "API gateway, sign-in, a database per service, events",
    find: "api gateway event driven kafka rabbitmq broker services",
    nodes: {
      users: n("mobile", "Mobile app", 0, 1),
      gw: n("gateway", "API gateway", 1, 1),
      auth: n("auth", "Sign-in", 1, 0),
      s1: n("api", "Catalog service", 2, 0, { sim: SIZES.app!.small }),
      s2: n("api", "Account service", 2, 1, { sim: SIZES.app!.small }),
      s3: n("api", "Order service", 2, 2, { sim: SIZES.app!.small }),
      d1: n("database", "Catalog DB", 3, 0, { sim: SIZES.db!.small }),
      d2: n("database", "Account DB", 3, 1, { sim: SIZES.db!.small }),
      d3: n("database", "Order DB", 3, 2, { sim: SIZES.db!.small }),
      bus: n("broker", "Event broker", 2, 3),
      w1: n("worker", "Notifications", 3, 3),
      w2: n("worker", "Invoices", 3, 4),
      mail: n("mail", "Email", 4, 3),
      s3b: n("objstore", "Invoice files", 4, 4),
    },
    edges: [e("users>gw"), e("gw>auth"), ...all(["gw"], ["s1", "s2", "s3"]), e("s1>d1"), e("s2>d2"), e("s3>d3"), e("s3>bus"), e("bus>w1"), e("bus>w2"), e("w1>mail"), e("w2>s3b")],
  },
  {
    id: "serverless",
    name: "Serverless app",
    hint: "Functions behind an API gateway, no servers to run",
    find: "lambda cloud functions aws cloudflare workers faas",
    nodes: {
      users: n("user", "Users", 0, 1),
      cdn: n("cdn", "CDN", 1, 1),
      gw: n("gateway", "API gateway", 2, 1),
      fn: n("serverless", "API function", 3, 1, { sim: { cap: 200, line: 500 } }),
      s3: n("objstore", "Uploads", 4, 0),
      db: n("database", "Database", 4, 1),
      q: n("queue", "Queue", 4, 2),
      img: n("serverless", "Resize image", 5, 0, { sim: { role: "worker" } }),
      send: n("serverless", "Send email", 5, 2, { sim: { role: "worker" } }),
      mail: n("mail", "Email", 6, 2),
    },
    edges: [e("users>cdn"), e("cdn>gw"), e("gw>fn"), ...all(["fn"], ["s3", "db", "q"]), e("s3>img", { label: "event" }), e("q>send"), e("send>mail")],
  },
  {
    id: "secure-access",
    name: "Secure server access",
    hint: "VPN with sign-in, a bastion host, private servers",
    find: "vpn bastion ssh jump host private network zero trust security",
    nodes: {
      eng: n("team", "Engineers", 0, 1),
      vpn: n("vpn", "VPN", 1, 1),
      sso: n("auth", "SSO + MFA", 1, 0),
      bas: n("terminal", "Bastion (SSH)", 2, 1, { sim: { role: "pass" } }),
      key: n("secrets", "Secrets vault", 2, 0),
      log: n("logs", "Session logs", 2, 2),
      s1: n("server", "Web server", 3, 0),
      s2: n("server", "App server", 3, 1),
      s3: n("server", "Batch server", 3, 2),
    },
    edges: [e("eng>vpn"), e("vpn>sso"), e("vpn>bas", { label: "SSH" }), e("key>bas", DASH), e("bas>log", DASH), ...all(["bas"], ["s1", "s2", "s3"])],
    zones: [{ label: "Private network", color: VIOLET, nodes: ["s1", "s2", "s3"] }],
  },
  {
    id: "monitoring",
    name: "Monitoring and alerts",
    hint: "Metrics, logs and traces to one dashboard, then on-call",
    find: "observability prometheus grafana loki tempo opentelemetry alertmanager sre",
    nodes: {
      s1: n("server", "Servers", 0, 0),
      s2: n("k8snode", "Kubernetes", 0, 1),
      s3: n("database", "Databases", 0, 2),
      col: n("etl", "Collector", 1, 1, { sim: { role: "none" } }),
      met: n("metrics", "Metrics", 2, 0),
      log: n("logs", "Logs", 2, 1),
      tr: n("tracing", "Traces", 2, 2),
      dash: n("monitoring", "Dashboard", 3, 1),
      al: n("alert", "Alert rules", 4, 1),
      chat: n("chat", "Team chat", 5, 0.5),
      team: n("team", "On-call team", 5, 1.5, { sim: { role: "none" } }),
    },
    edges: [...all(["s1", "s2", "s3"], ["col"], FLOW), ...all(["col"], ["met", "log", "tr"], FLOW), ...all(["met", "log", "tr"], ["dash"], FLOW), e("dash>al"), ...all(["al"], ["chat", "team"])],
    zones: [{ label: "Your systems", color: GREY, nodes: ["s1", "s2", "s3"] }],
  },
  {
    id: "dr",
    name: "Disaster recovery",
    hint: "A second site takes over when the main one is lost",
    find: "dr failover multi region site backup replication rto rpo",
    nodes: {
      users: n("user", "Users", 0, 1),
      dns: n("dns", "DNS failover", 1, 1, { sim: { role: "lb" } }),
      lb1: n("lb", "Load balancer A", 2, 0),
      a1: n("server", "App A", 3, 0, { sim: SIZES.app!.large }),
      db1: n("database", "Primary database", 4, 0, { sim: SIZES.db!.large }),
      lb2: n("lb", "Load balancer B", 2, 2, { sim: { standby: true } }),
      a2: n("server", "App B", 3, 2, { sim: SIZES.app!.small }),
      db2: n("database", "Replica database", 4, 2, { sim: SIZES.db!.small }),
      bak: n("backup", "Off-site backup", 5, 0),
    },
    edges: [e("users>dns"), e("dns>lb1"), e("dns>lb2", DASH), e("lb1>a1"), e("a1>db1"), e("lb2>a2"), e("a2>db2"), e("db1>db2", { ...DASH, label: "replication" }), e("db1>bak", DASH)],
    zones: [
      { label: "Main site", color: BLUE, nodes: ["lb1", "a1", "db1"] },
      { label: "Standby site", color: GREY, nodes: ["lb2", "a2", "db2"] },
    ],
  },
  {
    id: "data",
    name: "Data pipeline and BI",
    hint: "Collect from many sources, load the warehouse, report",
    find: "etl elt airflow dbt warehouse analytics report bigquery",
    nodes: {
      s1: n("database", "App database", 0, 0),
      s2: n("external", "Partner API", 0, 1),
      s3: n("sftp", "CSV over SFTP", 0, 2),
      cron: n("scheduler", "Every night", 1, 0),
      etl: n("etl", "Extract + clean", 1, 1),
      qa: n("tests", "Data checks", 1, 2),
      lake: n("objstore", "Raw data", 2, 0),
      wh: n("warehouse", "Data warehouse", 2, 1),
      bi: n("bi", "Reports", 3, 1),
      team: n("team", "Analysts", 4, 1, { sim: { role: "none" } }),
    },
    edges: [...all(["s1", "s2", "s3"], ["etl"], FLOW), e("cron>etl", DASH), e("etl>qa", DASH), e("etl>lake", FLOW), e("etl>wh", FLOW), e("wh>bi", FLOW), e("bi>team", FLOW)],
  },
  {
    id: "rag",
    name: "AI assistant (RAG)",
    hint: "Chat that answers from your own documents",
    find: "llm chatbot claude gpt embedding vector search retrieval",
    nodes: {
      users: n("user", "Users", 0, 1),
      app: n("server", "Chat app", 1, 1),
      ai: n("ai", "LLM", 2, 0, { sim: { share: 100 } }),
      vec: n("vectordb", "Vector database", 2, 1),
      db: n("database", "Chat history", 2, 2),
      etl: n("etl", "Split + embed", 3, 1, { sim: { role: "none" } }),
      docs: n("docs", "Documents", 4, 1),
    },
    edges: [e("users>app"), ...all(["app"], ["ai", "vec", "db"]), e("docs>etl", FLOW), e("etl>vec", FLOW)],
  },
];

export const templateMatches = (t: Template, q: string) => `${t.name} ${t.hint} ${t.find} template`.toLowerCase().includes(q.trim().toLowerCase());

const FIXED: Record<Side, [number, number]> = { l: [0, 0.5], r: [1, 0.5], t: [0.5, 0], b: [0.5, 1] };

/** The template's elements, its top-left corner at (x, y). */
export function buildTemplate(t: Template, x: number, y: number, style: ItemStyle): { elements: DrawElement[]; files: BinaryFiles } {
  if (t.git) {
    const els = gitToElements(t.git, { ...style, roughness: 0, fontFamily: 6, fontSize: 20, strokeWidth: 2 }, t.name);
    const b = commonBounds(els)!;
    return { elements: els.map((o) => ({ ...o, x: o.x + x - b[0], y: o.y + y - b[1] })), files: {} };
  }
  const files: BinaryFiles = {};
  const base: ItemStyle = { ...style, roughness: 0, opacity: 100, strokeStyle: "solid", fillStyle: "solid", fontFamily: 6 };
  const icons: DrawElement[] = [];
  const made = new Map<string, { icon: ImageElement; pill: DrawElement }>();
  const top = y + 150;
  for (const [id, d] of Object.entries(t.nodes)) {
    const r = isoNode(d.kind, d.label, x + 90 + d.col * COL, top, style, d.color);
    Object.assign(files, r.files);
    // Icons on one row share their middle, so the arrows between them run level.
    const dy = d.row * ROW - r.node.height / 2;
    for (const el of r.elements) el.y += dy;
    if (d.sim) r.node.customData = { ...r.node.customData, sim: { ...d.sim } };
    icons.push(...r.elements);
    made.set(id, { icon: r.node, pill: r.elements[1] });
  }

  const zones: DrawElement[] = [];
  for (const z of t.zones ?? []) {
    const b = z.nodes.flatMap((id) => [made.get(id)!.icon, made.get(id)!.pill]).map(elementBounds);
    const x0 = Math.min(...b.map((o) => o[0])) - 16,
      y0 = Math.min(...b.map((o) => o[1])) - 40,
      x1 = Math.max(...b.map((o) => o[2])) + 16,
      y1 = Math.max(...b.map((o) => o[3])) + 16;
    const box = newShape("rectangle", x0, y0, { ...base, strokeColor: z.color, backgroundColor: `${z.color}22`, strokeStyle: "dashed", strokeWidth: 1, roundness: "round" });
    const text = newText(0, 0, z.label, { ...base, fontSize: 14, strokeColor: "#495057", textAlign: "left" });
    zones.push({ ...box, width: x1 - x0, height: y1 - y0 }, { ...text, x: x0 + 12, y: y0 + 9 });
  }

  const arrows: DrawElement[] = [];
  for (const d of t.edges) {
    const a = t.nodes[d.from],
      b = t.nodes[d.to];
    const straight = a.row === b.row || a.col === b.col;
    const ahead: [Side, Side] = a.col === b.col ? (a.row < b.row ? ["b", "t"] : ["t", "b"]) : a.col < b.col ? ["r", "l"] : ["l", "r"];
    const s = d.s ?? ahead[0],
      en = d.e ?? ahead[1];
    // Under an icon is its label: arrows down leave from that, arrows up stop at it.
    const from = made.get(d.from)![s === "b" ? "pill" : "icon"],
      to = made.get(d.to)![en === "b" ? "pill" : "icon"];
    const at = (el: DrawElement, side: Side): [number, number] => [el.x + el.width * FIXED[side][0], el.y + el.height * FIXED[side][1]];
    const p = at(from, s),
      q = at(to, en);
    const plain = straight && s === ahead[0] && en === ahead[1];
    // Bends of arrows between the same two columns line up, halfway between them.
    const across = (s === "r" || s === "l") && (en === "l" || en === "r");
    const down = s === "b" && en === "t";
    const mx = x + 90 + (a.col + (s === "r" ? 0.5 : -0.5)) * COL - p[0],
      my = (q[1] - p[1]) / 2;
    const dx = q[0] - p[0],
      dy = q[1] - p[1];
    const bent: [number, number][] | null = plain ? null : across ? [[mx, 0], [mx, dy]] : down ? [[0, my], [dx, my]] : null;
    let arrow: LinearElement = {
      ...newLinear("arrow", p[0], p[1], { ...base, strokeWidth: 2, strokeStyle: d.dashed ? "dashed" : "solid", roundness: "sharp", arrowType: plain ? "sharp" : "elbow" }),
      points: [
        [0, 0],
        ...(bent ?? []),
        [dx, dy],
      ],
      width: Math.max(Math.abs(dx), bent ? Math.abs(bent[1][0]) : 0),
      height: Math.abs(dy),
      startBinding: { elementId: from.id, focus: 0, gap: 6, fixedPoint: plain ? [0.5, 0.5] : FIXED[s] },
      endBinding: { elementId: to.id, focus: 0, gap: 6, fixedPoint: plain ? [0.5, 0.5] : FIXED[en] },
      startArrowhead: null,
      endArrowhead: "arrow",
      elbowed: !plain,
      ...flowData(d),
    };
    if (bent) arrow.customData = { ...arrow.customData, elbowManual: true };
    from.boundElements = [...(from.boundElements ?? []), { id: arrow.id, type: "arrow" }];
    to.boundElements = [...(to.boundElements ?? []), { id: arrow.id, type: "arrow" }];
    if (d.label) {
      const text: TextElement = newText(0, 0, d.label, { ...base, fontSize: 13, textAlign: "center" }, arrow.id);
      arrow = { ...arrow, boundElements: [{ id: text.id, type: "text" }] };
      const laid = layoutBoundText(arrow, text);
      arrows.push(laid.container, laid.text);
    } else arrows.push(arrow);
  }
  const title = newText(0, 0, t.name, { ...base, fontSize: 28, textAlign: "left" });
  return { elements: [...zones, ...arrows, ...icons, { ...title, x, y }], files };
}

const LANES: Record<string, string> = { blue: "#74c0fc", yellow: "#ffd43b", green: "#69db7c", purple: "#b197fc", orange: "#ffa94d", red: "#ff8787" };
function gitThumb(g: GitGraph): string {
  const lane = new Map(g.branches.map((b, i) => [b.id, i]));
  const at = new Map(g.commits.map((k, i) => [k.id, [24 + i * 44, 24 + lane.get(k.branch)! * 44]]));
  const link = (from: string, to: string, late: boolean) => {
    const [ax, ay] = at.get(from)!,
      [bx, by] = at.get(to)!;
    const x0 = late ? bx - 40 : ax,
      x1 = late ? bx : ax + 40;
    return `<path d="M ${ax} ${ay} H ${x0} C ${x0 + 20} ${ay} ${x1 - 20} ${by} ${x1} ${by} H ${bx}"/>`;
  };
  const last = new Map<string, string>();
  let lines = "",
    dots = "";
  for (const k of g.commits) {
    const prev = k.from ?? last.get(k.branch);
    if (prev) lines += link(prev, k.id, false);
    for (const m of k.merge) lines += link(m, k.id, true);
    last.set(k.branch, k.id);
    const [cx, cy] = at.get(k.id)!;
    dots += `<circle cx="${cx}" cy="${cy}" r="11" fill="${LANES[g.branches[lane.get(k.branch)!].color ?? ""] ?? "#ced4da"}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${g.commits.length * 44 + 4} ${g.branches.length * 44 + 4}"><g fill="none" stroke="#868e96" stroke-width="3">${lines}</g><g stroke="#495057" stroke-width="2">${dots}</g></svg>`;
}

const thumbs = new Map<string, string>();
/** A small picture of the template for the picker. */
export function templateThumb(t: Template): string {
  const old = thumbs.get(t.id);
  if (old) return old;
  if (t.git) {
    const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(gitThumb(t.git))}`;
    thumbs.set(t.id, src);
    return src;
  }
  const all = Object.values(t.nodes);
  const w = Math.max(...all.map((d) => d.col)) * 100 + 90,
    top = Math.min(...all.map((d) => d.row)),
    h = (Math.max(...all.map((d) => d.row)) - top) * 84 + 84;
  const at = (d: TNode) => [45 + d.col * 100, 42 + (d.row - top) * 84];
  const lines = t.edges
    .map((d) => {
      const [ax, ay] = at(t.nodes[d.from]),
        [bx, by] = at(t.nodes[d.to]);
      const path = ax === bx || ay === by ? `M ${ax} ${ay} L ${bx} ${by}` : `M ${ax} ${ay} H ${(ax + bx) / 2} V ${by} H ${bx}`;
      return `<path d="${path}"${d.dashed ? ' stroke-dasharray="7 6"' : ""}/>`;
    })
    .join("");
  const pics = all
    .map((d) => {
      const [cx, cy] = at(d);
      return `<image x="${cx - 36}" y="${cy - 34}" width="72" height="68" href="${isoFile(d.kind, d.color ?? isoInfo(d.kind).color).dataURL}"/>`;
    })
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><g fill="none" stroke="#868e96" stroke-width="3">${lines}</g>${pics}</svg>`;
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  thumbs.set(t.id, src);
  return src;
}
