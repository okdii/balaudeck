import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createHtmlPortalNode, InPortal, OutPortal, type HtmlPortalNode } from "react-reverse-portal";
import { listen } from "@tauri-apps/api/event";
import { message } from "@tauri-apps/plugin-dialog";
import { openedBefore, rememberOpened } from "./openedFiles";
import { SshPanel } from "./SshPanel";
import { LocalPanel } from "./LocalPanel";
import { SftpPanel } from "./SftpPanel";
import { TunnelPanel } from "./TunnelPanel";
import { DbPanel } from "./DbPanel";
import { MongoPanel } from "./MongoPanel";
import { RedisPanel } from "./RedisPanel";
import { S3Panel } from "./S3Panel";
import { NotePane } from "./NotePane";
import { ApiPanel } from "./ApiPanel";
import { ApiConnEditor } from "./ApiConnEditor";
import { RdpPanel } from "./RdpPanel";
import { RdpEditor } from "./RdpEditor";
import { VncEditor } from "./VncEditor";
import { DrawingEditor } from "./DrawingEditor";
import { Sidebar } from "./Sidebar";
import { refreshSupporter, useSupporter } from "./supporter";
import { ProfileEditor } from "./ProfileEditor";
import { SyncModal } from "./SyncModal";
import { AboutModal } from "./AboutModal";
import { AskModal, type AskOptions } from "./AskModal";
import { check, storeBuild, updaterEnabled, type Update } from "./updater";
import {
  storeUpdateEnabled,
  STORE_PLATFORMS,
  isNewer,
  storeCheckDue,
  markStoreChecked,
  RECHECK_MS,
  cachedStoreUpdate,
  cacheStoreUpdate,
  updateDismissed,
  dismissUpdate,
  openStore,
  type StoreUpdate,
} from "./storeUpdate";
import { getVersion } from "@tauri-apps/api/app";
import { SettingsModal } from "./SettingsModal";
import { HostKeyPrompt, SshAuthPrompt } from "./HostKeys";
import { CommandPalette, type PaletteItem } from "./CommandPalette";
import { ExternalImportModal } from "./ExternalImportModal";
import { SnippetsMenu } from "./Snippets";
import { lockNow } from "./IdleLock";
import { StoreAiChat } from "./StoreAi";
import type { StoreAiCtx } from "./ai/tools/stores";
import { Icon, Spinner, type IconName } from "./Icon";
import { isSyncOn, toggleSync, subscribeSync } from "./broadcast";
import { effectiveAppIcon, getSettings, setSettings, subscribeSettings, type AppIconId } from "./settings";
import { maskText } from "./privacy";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "./api";
import { openDbConnection } from "./dbConnect";
import { allTags, connColor, DB_ENGINES } from "./types";
import type {
  ConnKind,
  ApiCollectionRec,
  DrawingRec,
  DbEngine,
  DbProfile,
  Note,
  ProfileStore,
  SftpProfile,
  SshProfile,
  TunnelProfile,
  RdpProfile,
  VncProfile,
} from "./types";
import { ErDiagram, type ErdRequest } from "./ErDiagram";
import "./App.css";

// The whiteboard engine (roughjs, perfect-freehand, fonts) loads on first use.
const DrawPane = lazy(() => import("./draw/DrawPane"));

type PaneKind = "local" | "ssh" | "sftp" | "tunnel" | "db" | "note" | "erd" | "api" | "rdp" | "vnc" | "drawing";

interface Pane {
  id: string;
  kind: PaneKind;
  title: string;
  sshProfile?: SshProfile | null;
  dbProfile?: DbProfile | null;
  /** Ad-hoc (profile-less) DB pane: which engine to preselect in the manual
   *  launcher, and which panel family the pane routes to. Ignored when
   *  `dbProfile` is set (the saved profile's engine wins). */
  dbEngine?: DbEngine;
  sftpProfile?: SftpProfile | null;
  tunnelProfile?: TunnelProfile | null;
  /** Remote Desktop pane: the saved computer (refreshed from the store by id). */
  rdpProfile?: RdpProfile | null;
  /** VNC pane: the saved computer (refreshed from the store by id). */
  vncProfile?: VncProfile | null;
  noteId?: string | null;
  autoConnect?: boolean;
  /** ER diagram pane: key into the in-memory request map (connection details
   *  incl. password never go into the persisted pane). */
  erdKey?: string;
  /** ER diagram pane opened from a saved connection: enough to reconnect it
   *  after a relaunch (profile id + database, never the password). */
  erdProfileId?: string;
  erdDb?: string;
  /** HTTP API pane opened from a sidebar connection: the collection it shows. */
  apiCollectionId?: string;
  /** Drawing pane: the whiteboard it shows. */
  drawingId?: string;
  /** DB pane opened by "Check in DB" from an HTTP API response: SQL to load
   *  and connect with. Not persisted across launches (see persistTabs). */
  dbSql?: string;
}

// The layout of a tab is a recursive split tree: a leaf holds one pane; a split
// arranges its children either left-to-right ("row", vertical gutters) or
// top-to-bottom ("col", horizontal gutters), sized by flex weights. This lets a
// single pane be subdivided in place without disturbing its siblings.
type LayoutNode =
  | { type: "pane"; pane: Pane }
  | { type: "split"; dir: "row" | "col"; sizes: number[]; children: LayoutNode[] };

interface Tab {
  id: string;
  root: LayoutNode;
  /** Custom name from Rename… — overrides the derived tabLabel when set. */
  label?: string;
  /** Pinned tabs sort to the left and are skipped by Close others / to the
   *  right / all, so an important session can't be bulk-closed by accident. */
  pinned?: boolean;
}

// ---- Workspace persistence --------------------------------------------------
// Open tabs/panes are persisted so the workspace survives a full relaunch. This
// matters most on MOBILE: behind the biometric lock the OS reclaims the
// backgrounded WebView/process, so on unlock the app cold-starts — without this,
// every open session was gone (LockGate keeps the app mounted across an
// in-process lock, but can't survive an OS teardown). Only layout + connection
// *metadata* is stored; panes hold profile refs, never passwords (those live in
// the OS keychain), so nothing secret is written to localStorage.
const WORKSPACE_KEY = "balaudeck.tabs";

interface PersistedWorkspace {
  tabs: Tab[];
  activeId: string | null;
}

/** Next free numeric id — one past the highest `t<n>`/`p<n>` among restored tabs
 *  and panes — so freshly-created ids never collide with restored ones. */
function nextSeqAfter(tabs: Tab[]): number {
  let max = -1;
  const num = (id: string): number => {
    const n = parseInt(id.replace(/^\D+/, ""), 10);
    return Number.isNaN(n) ? -1 : n;
  };
  const walk = (node: LayoutNode): void => {
    if (node.type === "pane") {
      max = Math.max(max, num(node.pane.id));
    } else {
      node.children.forEach(walk);
    }
  };
  for (const t of tabs) {
    max = Math.max(max, num(t.id));
    walk(t.root);
  }
  return max + 1;
}

function loadWorkspace(): PersistedWorkspace {
  try {
    const raw = localStorage.getItem(WORKSPACE_KEY);
    if (!raw) {
      return { tabs: [], activeId: null };
    }
    const parsed = JSON.parse(raw);
    const tabs: Tab[] = Array.isArray(parsed?.tabs)
      ? parsed.tabs.filter(
          (t: unknown): t is Tab =>
            !!t && typeof (t as Tab).id === "string" && !!(t as Tab).root,
        )
      : [];
    const activeId = typeof parsed?.activeId === "string" ? parsed.activeId : null;
    return { tabs, activeId };
  } catch {
    return { tabs: [], activeId: null };
  }
}

/** ER diagram panes live off an in-memory connection. Those opened from a
 *  saved connection are kept (they reconnect after a relaunch); ad-hoc ones
 *  can't be, so they're left out of the saved workspace. */
function persistable(tabs: Tab[]): Tab[] {
  const strip = (n: LayoutNode): LayoutNode | null => {
    if (n.type === "pane") {
      if (n.pane.kind === "erd" && !(n.pane.erdProfileId && n.pane.erdDb)) return null;
      // "Check in DB" SQL is one-shot (and may hold response values).
      return n.pane.dbSql ? { ...n, pane: { ...n.pane, dbSql: undefined } } : n;
    }
    const kids: LayoutNode[] = [];
    const sizes: number[] = [];
    n.children.forEach((c, i) => {
      const k = strip(c);
      if (k) (kids.push(k), sizes.push(n.sizes[i]));
    });
    if (!kids.length) return null;
    return kids.length === 1 ? kids[0] : { ...n, children: kids, sizes };
  };
  return tabs.flatMap((t) => {
    const root = strip(t.root);
    return root ? [{ ...t, root }] : [];
  });
}

function saveWorkspace(tabs: Tab[], activeId: string | null): void {
  try {
    const kept = persistable(tabs);
    localStorage.setItem(
      WORKSPACE_KEY,
      JSON.stringify({ tabs: kept, activeId: kept.some((t) => t.id === activeId) ? activeId : (kept[0]?.id ?? null) }),
    );
  } catch {
    /* private mode / quota — non-fatal */
  }
}

type EditorState =
  | { kind: "ssh"; profile?: SshProfile; folderId?: string | null }
  | { kind: "db"; profile?: DbProfile; engine?: DbEngine; folderId?: string | null }
  | { kind: "sftp"; profile?: SftpProfile; folderId?: string | null }
  | { kind: "tunnel"; profile?: TunnelProfile; folderId?: string | null }
  | { kind: "api"; profile?: ApiCollectionRec; folderId?: string | null }
  | { kind: "rdp"; profile?: RdpProfile; folderId?: string | null }
  | { kind: "vnc"; profile?: VncProfile; folderId?: string | null }
  | { kind: "drawing"; profile?: DrawingRec; folderId?: string | null }
  | null;

const KIND_META: Record<PaneKind, { icon: IconName; label: string }> = {
  local: { icon: "terminal", label: "Local" },
  ssh: { icon: "server", label: "SSH" },
  sftp: { icon: "sftp", label: "SFTP" },
  tunnel: { icon: "tunnel", label: "Tunnel" },
  db: { icon: "database", label: "Database" },
  note: { icon: "note", label: "Note" },
  erd: { icon: "layers", label: "ER diagram" },
  api: { icon: "api", label: "HTTP API" },
  rdp: { icon: "monitor", label: "Remote Desktop" },
  vnc: { icon: "screenShare", label: "VNC" },
  drawing: { icon: "draw", label: "Drawing" },
};

// Entries the user can spawn from the +/split menus. Note panes aren't here —
// they're opened from the sidebar because each needs a specific note. The DB
// family fans out into two starting points: a SQL "Database" pane and an
// "Object storage" (S3) pane, both profile-less db panes distinguished by their
// seeded `dbEngine` (which also picks the panel the pane routes to).
interface NewPaneItem {
  key: string;
  label: string;
  icon: IconName;
  color?: string;
  kind: PaneKind;
  dbEngine?: DbEngine;
}
const NEW_PANE_ITEMS: NewPaneItem[] = [
  { key: "local", label: "Local", icon: KIND_META.local.icon, color: connColor("local"), kind: "local" },
  { key: "ssh", label: "SSH", icon: KIND_META.ssh.icon, color: connColor("ssh"), kind: "ssh" },
  { key: "sftp", label: "SFTP", icon: KIND_META.sftp.icon, color: connColor("sftp"), kind: "sftp" },
  { key: "tunnel", label: "Tunnel", icon: KIND_META.tunnel.icon, color: connColor("tunnel"), kind: "tunnel" },
  { key: "db", label: "Database", icon: KIND_META.db.icon, color: connColor("db"), kind: "db", dbEngine: "mysql" },
  { key: "s3", label: "Object storage", icon: "bucket", color: DB_ENGINES.s3.color, kind: "db", dbEngine: "s3" },
  { key: "rdp", label: "Remote Desktop", icon: KIND_META.rdp.icon, color: connColor("rdp"), kind: "rdp" },
  { key: "vnc", label: "VNC", icon: KIND_META.vnc.icon, color: connColor("vnc"), kind: "vnc" },
];

/** A short tab/pane title for a note: its title, else its first line, capped. */
function noteDisplayTitle(n: Note): string {
  const first = n.body.split("\n").map((s) => s.trim()).find(Boolean) ?? "";
  return (n.title.trim() || first.replace(/^#+\s*/, "") || "Untitled").slice(0, 60);
}


// ---- Layout-tree helpers (pure / immutable) ----

function flattenNodes(node: LayoutNode): Pane[] {
  return node.type === "pane" ? [node.pane] : node.children.flatMap(flattenNodes);
}

// Path = child indices from the root down to a node.
function findPath(node: LayoutNode, id: string, path: number[] = []): number[] | null {
  if (node.type === "pane") return node.pane.id === id ? path : null;
  for (let i = 0; i < node.children.length; i++) {
    const r = findPath(node.children[i], id, [...path, i]);
    if (r) return r;
  }
  return null;
}

function nodeAt(root: LayoutNode, path: number[]): LayoutNode {
  let n = root;
  for (const i of path) {
    if (n.type !== "split") break;
    n = n.children[i];
  }
  return n;
}

// Immutably replace the node reached by `path` with `fn`'s result.
function updateAtPath(
  root: LayoutNode,
  path: number[],
  fn: (n: LayoutNode) => LayoutNode,
): LayoutNode {
  if (path.length === 0) return fn(root);
  if (root.type !== "split") return root;
  const [i, ...rest] = path;
  const children = root.children.map((c, idx) => (idx === i ? updateAtPath(c, rest, fn) : c));
  return { ...root, children };
}

// Give the leaf `id` a sibling on the given orientation. If its parent split
// already runs that direction, insert next to it (n-ary, shared gutter);
// otherwise wrap the leaf in a new 2-child split.
function splitLeaf(
  root: LayoutNode,
  id: string,
  dir: "row" | "col",
  newLeaf: LayoutNode,
): LayoutNode {
  const path = findPath(root, id);
  if (!path) return root;
  if (path.length > 0) {
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    const parent = nodeAt(root, parentPath);
    if (parent.type === "split" && parent.dir === dir) {
      return updateAtPath(root, parentPath, (p) => {
        if (p.type !== "split") return p;
        const children = [...p.children];
        const sizes = [...p.sizes];
        children.splice(index + 1, 0, newLeaf);
        sizes.splice(index + 1, 0, 1);
        return { ...p, children, sizes };
      });
    }
  }
  return updateAtPath(root, path, (leaf) => ({
    type: "split",
    dir,
    sizes: [1, 1],
    children: [leaf, newLeaf],
  }));
}

// Collapse a split whose nesting is redundant (a child split of the same dir is
// merged into it, scaling sizes proportionally).
function normalize(node: LayoutNode): LayoutNode {
  if (node.type === "pane") return node;
  const children = node.children.map(normalize);
  const flatChildren: LayoutNode[] = [];
  const flatSizes: number[] = [];
  children.forEach((c, i) => {
    if (c.type === "split" && c.dir === node.dir) {
      const childTotal = c.sizes.reduce((a, b) => a + b, 0) || 1;
      c.children.forEach((cc, j) => {
        flatChildren.push(cc);
        flatSizes.push((node.sizes[i] * c.sizes[j]) / childTotal);
      });
    } else {
      flatChildren.push(c);
      flatSizes.push(node.sizes[i]);
    }
  });
  if (flatChildren.length === 1) return flatChildren[0];
  return { ...node, children: flatChildren, sizes: flatSizes };
}

// Remove the leaf `id`; collapse a split that drops to one child; null if empty.
function removeLeaf(node: LayoutNode, id: string): LayoutNode | null {
  if (node.type === "pane") return node.pane.id === id ? null : node;
  const kept: LayoutNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((c, i) => {
    const r = removeLeaf(c, id);
    if (r) {
      kept.push(r);
      sizes.push(node.sizes[i]);
    }
  });
  if (kept.length === 0) return null;
  if (kept.length === 1) return kept[0];
  return normalize({ ...node, children: kept, sizes });
}

function leaf(pane: Pane): LayoutNode {
  return { type: "pane", pane };
}

// Insert `newLeaf` next to the leaf `targetId` along `dir`, before or after it.
// Like splitLeaf but with ordering — used by drag-drop reorder.
function insertAdjacent(
  root: LayoutNode,
  targetId: string,
  dir: "row" | "col",
  newLeaf: LayoutNode,
  position: "before" | "after",
): LayoutNode {
  const path = findPath(root, targetId);
  if (!path) return root;
  if (path.length > 0) {
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    const parent = nodeAt(root, parentPath);
    if (parent.type === "split" && parent.dir === dir) {
      return updateAtPath(root, parentPath, (p) => {
        if (p.type !== "split") return p;
        const children = [...p.children];
        const sizes = [...p.sizes];
        const at = position === "before" ? index : index + 1;
        children.splice(at, 0, newLeaf);
        sizes.splice(at, 0, 1);
        return { ...p, children, sizes };
      });
    }
  }
  return updateAtPath(root, path, (target) => ({
    type: "split",
    dir,
    sizes: [1, 1],
    children: position === "before" ? [newLeaf, target] : [target, newLeaf],
  }));
}

function App() {
  const [store, setStore] = useState<ProfileStore>({
    ssh: [],
    db: [],
    sftp: [],
    tunnel: [],
    folders: [],
    queries: [],
    notes: [],
  });
  const storeRef = useRef(store);
  storeRef.current = store;
  // Restore the persisted workspace once (survives a mobile OS WebView teardown
  // behind the lock). Read lazily so localStorage is parsed a single time.
  const workspaceInit = useRef<PersistedWorkspace | null>(null);
  if (workspaceInit.current === null) {
    workspaceInit.current = loadWorkspace();
  }
  const initialWorkspace = workspaceInit.current;
  const [tabs, setTabs] = useState<Tab[]>(initialWorkspace.tabs);
  const [activeId, setActiveId] = useState<string | null>(
    initialWorkspace.activeId &&
      initialWorkspace.tabs.some((t) => t.id === initialWorkspace.activeId)
      ? initialWorkspace.activeId
      : (initialWorkspace.tabs[0]?.id ?? null),
  );
  // Persist the open workspace whenever it changes, so a relaunch restores it.
  useEffect(() => {
    saveWorkspace(tabs, activeId);
  }, [tabs, activeId]);
  // When set, this pane fills the whole pane-area; its header toolbar stays
  // visible so it can be restored.
  const [maxPane, setMaxPane] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  const [backupFile, setBackupFile] = useState<string>();
  const [aboutOpen, setAboutOpen] = useState(false);
  // A newer desktop release found by the launch auto-check (null = none / not
  // applicable). Surfaced as a topbar "Update" pill; install happens in About.
  const [updateReady, setUpdateReady] = useState<Update | null>(null);
  // Store builds (Mac App Store / iOS / Play) can't self-update, so a newer
  // store version instead lights up a pill that opens the store.
  const [storeUpdate, setStoreUpdate] = useState<StoreUpdate | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [extImportOpen, setExtImportOpen] = useState(false);
  // The Local (PTY) terminal has no mobile backend, so hide its launcher there.
  const [isDesktop, setIsDesktop] = useState(true);
  const supporter = useSupporter();

  // Supporter app icon. Desktop can only change the running app's icon, so
  // re-apply the saved pick on every launch. iOS/Android remember it; there we
  // just reconcile: a refunded/missing purchase goes back to the default icon,
  // and an icon changed elsewhere is reflected in Settings.
  useEffect(() => {
    let off = false;
    api
      .appIconGet()
      .then((cur) => {
        if (off) return;
        const want = effectiveAppIcon();
        if (cur === null) {
          if (want !== "default") api.appIconSet(want).catch(() => {});
        } else if (!supporter && cur !== "default") {
          api.appIconSet("default").catch(() => {});
        } else if (supporter && cur !== getSettings().appIcon) {
          setSettings({ appIcon: cur as AppIconId });
        }
      })
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [supporter]);
  // Privacy mode master. Persisted in settings and applied at load via
  // applyAppTheme (before first paint, so a persisted "on" never flashes the
  // content unblurred). Which sections it blurs is configured in Settings.
  const [privacy, setPrivacyState] = useState(() => getSettings().privacyOn);
  const [tabMenu, setTabMenu] = useState(false);
  const [tabMenuPos, setTabMenuPos] = useState<{ top: number; left: number } | null>(null);
  // Bumped whenever a tunnel is opened so the single Tunnels page pops its
  // New-tunnel modal (0 on relaunch keeps a restored page showing just the list).
  const [tunnelOpenSignal, setTunnelOpenSignal] = useState(0);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem("sidebarCollapsed") === "1",
  );
  function toggleSidebar() {
    if (window.matchMedia("(max-width: 760px)").matches) {
      setSidebarOpen((v) => !v);
    } else {
      setSidebarCollapsed((v) => {
        localStorage.setItem("sidebarCollapsed", v ? "0" : "1");
        return !v;
      });
    }
  }
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const v = Number(localStorage.getItem("balaudeck.sidebarWidth"));
    return v >= 180 && v <= 560 ? v : 256;
  });
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [splitFor, setSplitFor] = useState<{ paneId: string; dir: "right" | "down" } | null>(null);
  const [snipFor, setSnipFor] = useState<string | null>(null);
  // AI for Redis / Mongo / S3 / SFTP panes: each reports its live connection
  // here (read at call time); `storeAiLive` only re-renders on connect/close.
  const storeAiCtx = useRef<Record<string, StoreAiCtx | null>>({});
  const storeAiSetters = useRef<Record<string, (c: StoreAiCtx | null) => void>>({});
  const [storeAiLive, setStoreAiLive] = useState<Record<string, boolean>>({});
  const storeAiSetter = (id: string) =>
    (storeAiSetters.current[id] ??= (c) => {
      storeAiCtx.current[id] = c;
      setStoreAiLive((m) => (!!m[id] === !!c ? m : { ...m, [id]: !!c }));
    });
  /** Host the store AI chat beside a Redis / Mongo / S3 / SFTP pane. */
  const withStoreAi = (id: string, node: React.ReactNode) => (
    <div className="db-split store-ai-host">
      <div className="db-main">{node}</div>
      {paneAiOpen[id] && storeAiLive[id] && (
        <StoreAiChat
          get={() => storeAiCtx.current[id] ?? null}
          onClose={() => setPaneAiOpen((m) => ({ ...m, [id]: false }))}
        />
      )}
    </div>
  );
  const [dragTab, setDragTab] = useState<string | null>(null);
  const [dropTab, setDropTab] = useState<string | null>(null);
  // Right-click tab context menu (close variants, duplicate, rename, pin).
  const [tabCtx, setTabCtx] = useState<{ id: string; top: number; left: number } | null>(null);
  // In-app prompt (window.prompt is a no-op in the webview) — used by Rename.
  const [ask, setAsk] = useState<AskOptions | null>(null);
  const [dropMode, setDropMode] = useState<"before" | "after" | "merge" | null>(null);
  const [dragPane, setDragPane] = useState<{ tabId: string; paneId: string } | null>(null);
  const [dropPane, setDropPane] = useState<string | null>(null);
  const [dropPanePos, setDropPanePos] = useState<"before" | "after">("after");
  // Live SSH identity of a connected pane (saved profile or manual), so a split
  // can inherit the original pane's connection.
  const [paneConn, setPaneConn] = useState<Record<string, SshProfile>>({});
  // Connection label shown in each pane's title bar + a per-pane disconnect signal.
  const [paneSession, setPaneSession] = useState<Record<string, string>>({});
  const [paneDc, setPaneDc] = useState<Record<string, number>>({});
  // Per-pane AI chat open state — the toggle lives in the pane toolbar.
  const [paneAiOpen, setPaneAiOpen] = useState<Record<string, boolean>>({});
  // HTTP API panes name themselves after their request ("GET host/path").
  const setPaneTitle = (paneId: string, title: string) => {
    const mapNode = (node: LayoutNode): LayoutNode =>
      node.type === "pane"
        ? node.pane.id === paneId && node.pane.title !== title
          ? { type: "pane", pane: { ...node.pane, title } }
          : node
        : (() => {
            const children = node.children.map(mapNode);
            return children.every((c, i) => c === node.children[i]) ? node : { ...node, children };
          })();
    setTabs((prev) => {
      let changed = false;
      const next = prev.map((t) => {
        const root = mapNode(t.root);
        if (root !== t.root) changed = true;
        return root === t.root ? t : { ...t, root };
      });
      return changed ? next : prev;
    });
  };
  const setSession = (id: string, label: string) =>
    setPaneSession((m) => (m[id] === label ? m : { ...m, [id]: label }));
  const requestDisconnect = (id: string) => setPaneDc((m) => ({ ...m, [id]: (m[id] || 0) + 1 }));
  const gridRef = useRef<HTMLDivElement>(null);
  const seq = useRef(nextSeqAfter(initialWorkspace.tabs));
  // Guards resize handles against a second concurrent pointer (e.g. a second
  // finger landing on the same bar) restarting the drag with a stale baseline.
  const resizingRef = useRef(false);
  // Each pane's real <section> is mounted ONCE into a detached "portal node"
  // (react-reverse-portal). The layout tree renders an <OutPortal> in the pane's
  // current slot, which adopts that node via appendChild. Restructuring the tree
  // (split/close/move/detach) moves the node between slots WITHOUT ever remounting
  // the component — so SSH/DB/SFTP sessions + terminal state fully survive.
  const portalNodes = useRef<Map<string, HtmlPortalNode>>(new Map());
  const paneNode = (id: string): HtmlPortalNode => {
    let n = portalNodes.current.get(id);
    if (!n) {
      n = createHtmlPortalNode({ attributes: { class: "pane-node" } });
      portalNodes.current.set(id, n);
    }
    return n;
  };

  async function reload() {
    setStore(await api.profilesLoad());
  }
  // Android 17+ (targetSdk 37): LAN hosts need the local-network permission.
  // Without it a connect just times out, so say why. Re-checked when the app
  // comes back to the foreground (e.g. from the Settings page).
  const [localNetDenied, setLocalNetDenied] = useState(false);
  const [localNetHidden, setLocalNetHidden] = useState(false);
  useEffect(() => {
    const check = () => api.localNetwork("status").then((s) => setLocalNetDenied(s === 2)).catch(() => {});
    check();
    const onVis = () => document.visibilityState === "visible" && check();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  async function allowLocalNetwork() {
    const asked = await api.localNetwork("request").catch(() => 0);
    if (!asked) await api.localNetwork("openSettings").catch(() => {});
  }
  // Detect desktop vs mobile once, to hide launchers whose backend is desktop-only.
  useEffect(() => {
    api
      .currentPlatform()
      .then((p) => {
        const desktop = ["macos", "windows", "linux"].includes(p);
        setIsDesktop(desktop);
        // Supporter perks follow the store purchase: re-read it on every
        // launch (a refund turns them off; a purchase on another device of the
        // same store account turns them on).
        if (p === "ios" || p === "android" || (p === "macos" && storeBuild)) refreshSupporter();
        // Silently check GitHub for a newer release on launch (direct-download
        // desktop builds only — the updater plugin isn't registered on mobile,
        // and store builds compile it out). Never installs on its own; a hit
        // just lights up the topbar "Update" pill. Failures are ignored so a
        // flaky network never blocks startup.
        if (desktop && updaterEnabled && getSettings().autoUpdate) {
          check()
            .then((u) => {
              if (u) setUpdateReady(u);
            })
            .catch(() => {});
        }
        // Store builds (self-updater compiled out): ask the store for its live
        // version and, if newer, light up a pill that opens the store. Throttled
        // and best-effort — a flaky network never surfaces anything.
        // Older Mac builds cached an iOS-only version (see STORE_PLATFORMS);
        // drop it so the notice doesn't linger.
        if (storeUpdateEnabled && !STORE_PLATFORMS.includes(p)) cacheStoreUpdate(null);
        if (storeUpdateEnabled && STORE_PLATFORMS.includes(p)) {
          const storeCheck = (force: boolean) => {
            if (!force && !storeCheckDue()) return;
            Promise.all([api.storeLatestVersion(p), getVersion()])
              .then(([latest, current]) => {
                markStoreChecked();
                const newer = latest && isNewer(latest.version, current) ? latest : null;
                cacheStoreUpdate(newer);
                setStoreUpdate(newer);
              })
              .catch(() => {});
          };
          // Show what an earlier check found straight away (the throttle would
          // otherwise hide it until the next lookup), dropping it once this
          // build has caught up.
          const cached = cachedStoreUpdate();
          if (cached)
            getVersion()
              .then((current) => {
                if (isNewer(cached.version, current)) setStoreUpdate(cached);
                else cacheStoreUpdate(null);
              })
              .catch(() => {});
          storeCheck(false);
          // Apps stay open for days (and phones resume rather than relaunch):
          // re-ask on a timer and whenever the app comes back to the front.
          const timer = window.setInterval(() => storeCheck(true), RECHECK_MS);
          const onVisible = () => document.visibilityState === "visible" && storeCheck(false);
          document.addEventListener("visibilitychange", onVisible);
          stopStoreCheck.current = () => {
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisible);
          };
        }
      })
      .catch(() => {});
    return () => stopStoreCheck.current?.();
  }, []);
  const stopStoreCheck = useRef<(() => void) | null>(null);
  // The notice for whichever update source applies; "Later" hides it for that
  // version only (the topbar pill stays).
  const noticeVersion = updateReady?.version ?? storeUpdate?.version ?? null;
  const [noticeHidden, setNoticeHidden] = useState<string | null>(null);
  const showNotice = !!noticeVersion && noticeHidden !== noticeVersion && !updateDismissed(noticeVersion);
  function openUpdate() {
    if (updateReady) setAboutOpen(true);
    else if (storeUpdate) openStore(storeUpdate.url).catch((e) => console.warn("open store", e));
  }
  // Pane launchers offered in the "+"/split menus — drop desktop-only ones on
  // mobile. Local stays listed on desktop INCLUDING the sandboxed App Store
  // build, where it can't actually run (see LocalPanel): hiding it just left
  // people wondering where it went, so the tab explains the limit and points at
  // the two ways to get a shell instead.
  const paneItems = isDesktop ? NEW_PANE_ITEMS : NEW_PANE_ITEMS.filter((it) => it.key !== "local");
  // Google Drive auto-sync. Arm push only after the initial load + launch pull
  // have settled, so we never overwrite Drive with a half-loaded store or bounce
  // a push immediately after pulling. The backend no-ops all of these unless the
  // account is connected, auto-sync is on, and a passphrase is cached — and the
  // commands are harmless stubs on mobile.
  const autoPushArmed = useRef(false);
  const autoPushTimer = useRef<number | null>(null);

  // The <html> data-privacy attribute is set by applyAppTheme (settings). Mirror
  // the button state, and force a re-render on any settings change so masked
  // labels (privacy patterns) update live.
  const [, setSettingsRev] = useState(0);
  useEffect(
    () =>
      subscribeSettings(() => {
        setPrivacyState(getSettings().privacyOn);
        setSettingsRev((n) => n + 1);
      }),
    [],
  );
  const togglePrivacy = () => setSettings({ privacyOn: !getSettings().privacyOn });

  // Global shortcut: Cmd/Ctrl+Shift+. toggles privacy from anywhere. Uses e.code
  // ("Period") so it fires regardless of the shifted character the layout emits.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.code === "Period" || e.key === ".")) {
        e.preventDefault();
        togglePrivacy();
      }
      // ⌘⇧P / Ctrl+Shift+P — command palette (works from inside terminals and
      // the SQL editor too: listened in the capture phase).
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && (e.code === "KeyP" || e.key.toLowerCase() === "p")) {
        e.preventDefault();
        e.stopPropagation();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | undefined;
    (async () => {
      await reload();
      // Listen first, then look: nothing falls in between.
      const un = await listen("files://opened", () => void takeOpenedFiles()).catch(() => undefined);
      if (gone) un?.();
      else unlisten = un;
      await takeOpenedFiles();
      try {
        const pulled = await api.gdriveAutoPull();
        if (pulled) await reload();
      } catch {
        /* offline / not connected — ignore on launch */
      }
      autoPushArmed.current = true;
    })();
    return () => {
      gone = true;
      unlisten?.();
      if (autoPushTimer.current) window.clearTimeout(autoPushTimer.current);
    };
  }, []);
  // Debounced push ~10s after the store changes (mirrors MJourney's cadence).
  useEffect(() => {
    if (!autoPushArmed.current) return;
    if (autoPushTimer.current) window.clearTimeout(autoPushTimer.current);
    autoPushTimer.current = window.setTimeout(() => {
      api.gdriveAutoPush().catch(() => {});
    }, 10_000);
  }, [store]);

  async function saveNote(note: Note): Promise<Note> {
    const saved = await api.noteSave(note);
    await reload();
    return saved;
  }
  async function deleteNote(id: string) {
    await api.noteDelete(id);
    await reload();
  }
  /** Open a drawing, focusing its tab if one is already open. */
  function openDrawing(d: DrawingRec) {
    const existing = tabs.find((t) => flattenNodes(t.root).some((p) => p.kind === "drawing" && p.drawingId === d.id));
    if (existing) {
      setActiveId(existing.id);
      return;
    }
    openTab({ kind: "drawing", title: d.name || "Drawing", drawingId: d.id });
  }
  /** Files double-clicked in Finder: drawings are added to the sidebar and opened, backups go to Import. */
  async function takeOpenedFiles() {
    const files = (await api.openedFilesTake().catch(() => [])) ?? [];
    for (const f of files) {
      if (f.text === null) {
        void message(`${f.name}: ${f.error ?? "cannot be read"}`, { title: "Open file", kind: "error" });
        continue;
      }
      let scene: { type?: unknown; elements?: unknown } | null = null;
      try {
        scene = JSON.parse(f.text);
      } catch {
        /* a backup is not JSON */
      }
      if (scene?.type !== "excalidraw" || !Array.isArray(scene.elements)) {
        setBackupFile(f.text);
        setSyncOpen(true);
        continue;
      }
      try {
        // The same file again, unchanged: go to the drawing it became.
        const before = openedBefore(f.path, f.text);
        const known = before && (await api.profilesLoad()).drawings?.find((d) => d.id === before);
        const d = known || (await api.drawingSave({ id: "", name: f.name || "Drawing", folder_id: null, tags: [], scene, updated_at: Date.now() }));
        if (!known) {
          rememberOpened(f.path, f.text, d.id);
          setStore((s) => ({ ...s, drawings: [...(s.drawings ?? []).filter((x) => x.id !== d.id), d] }));
        }
        openDrawingRef.current(d);
      } catch (e) {
        void message(`${f.name}: ${e}`, { title: "Open file", kind: "error" });
      }
    }
  }
  const openDrawingRef = useRef(openDrawing);
  openDrawingRef.current = openDrawing;
  /** Autosave from a drawing pane. Patches the store in place (no full reload:
   *  a drawing saves often and the profile store can be large). */
  async function saveDrawingScene(id: string, scene: unknown): Promise<number | undefined> {
    const cur = storeRef.current.drawings?.find((d) => d.id === id);
    if (!cur) return undefined;
    const saved = await api.drawingSave({ ...cur, scene, updated_at: Date.now() });
    setStore((s) => ({ ...s, drawings: (s.drawings ?? []).map((d) => (d.id === id ? saved : d)) }));
    return saved.updated_at;
  }
  // ER diagrams open as their own tab, so other connections stay usable.
  const erdReqs = useRef(new Map<string, ErdRequest & { sourcePaneId: string }>());
  function openErdTab(req: ErdRequest, sourcePaneId: string) {
    for (const t of tabs)
      for (const p of flattenNodes(t.root)) {
        const r = p.kind === "erd" ? erdReqs.current.get(p.erdKey ?? "") : undefined;
        if (r && r.sourcePaneId === sourcePaneId && r.database === req.database) {
          erdReqs.current.set(p.erdKey!, { ...req, sourcePaneId }); // fresh params
          setActiveId(t.id);
          return;
        }
      }
    const key = `erd${seq.current++}`;
    erdReqs.current.set(key, { ...req, sourcePaneId });
    const source = tabs.flatMap((t) => flattenNodes(t.root)).find((p) => p.id === sourcePaneId);
    openTab({
      kind: "erd",
      title: `ER · ${req.database}`,
      erdKey: key,
      erdProfileId: source?.dbProfile?.id,
      erdDb: req.database,
    });
  }
  // Pop a note out into its own tab/pane in the main area, beside connections.
  function openNoteInPane(note: Note) {
    openTab({ kind: "note", title: noteDisplayTitle(note), noteId: note.id });
  }

  const activeTab = tabs.find((t) => t.id === activeId) ?? null;
  const paneCount = activeTab ? flattenNodes(activeTab.root).length : 0;
  const layoutSig = `${activeId}:${paneCount}:${maxPane}`;
  // `tabs` is a new array identity on every tree mutation, so move/detach/merge
  // (which keep paneCount the same but relocate panes) also pulse a resize → the
  // relocated xterm/CodeMirror refits to its new slot.
  useEffect(() => {
    // Pulse a resize after a layout change so each relocated xterm/grid refits +
    // repaints. Fire a few times because the portal DOM move + flex settle can
    // land a frame or two after this render commits (a single pulse can hit while
    // a pane is still detached/zero-size and get skipped, leaving it blank).
    const fire = () => window.dispatchEvent(new Event("resize"));
    const r = requestAnimationFrame(fire);
    const t1 = setTimeout(fire, 60);
    const t2 = setTimeout(fire, 200);
    return () => {
      cancelAnimationFrame(r);
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [layoutSig, tabs]);
  // Re-render pane headers when the input-broadcast set changes.
  const [, bumpSync] = useState(0);
  useEffect(() => subscribeSync(() => bumpSync((n) => n + 1)), []);

  // Drop portal nodes for panes that no longer exist so closed panes don't leak.
  useEffect(() => {
    const ids = new Set(tabs.flatMap((t) => flattenNodes(t.root).map((p) => p.id)));
    for (const id of [...portalNodes.current.keys()]) {
      if (!ids.has(id)) portalNodes.current.delete(id);
    }
  }, [tabs]);

  // Maximizing a pane also takes the OS window fullscreen so it fills the whole
  // display, not just the app window. Best-effort: a no-op/denied call (mobile,
  // missing permission) is swallowed — the CSS cover still fills the window.
  useEffect(() => {
    getCurrentWindow()
      .setFullscreen(maxPane != null)
      .catch(() => {});
  }, [maxPane]);

  function makePane(p: Omit<Pane, "id">): Pane {
    return { ...p, id: `p${seq.current++}` };
  }

  function openTab(pane: Omit<Pane, "id">) {
    // Tunnels live on a single page: focus the existing Tunnels tab (re-prefilling
    // its form) instead of opening another, then signal it to pop the modal.
    if (pane.kind === "tunnel") {
      const existing = tabs.find((t) => flattenNodes(t.root).some((p) => p.kind === "tunnel"));
      if (existing) {
        const target = flattenNodes(existing.root).find((p) => p.kind === "tunnel")!;
        const mapNode = (node: LayoutNode): LayoutNode =>
          node.type === "pane"
            ? node.pane.id === target.id
              ? { type: "pane", pane: { ...node.pane, tunnelProfile: pane.tunnelProfile, sshProfile: pane.sshProfile } }
              : node
            : { ...node, children: node.children.map(mapNode) };
        setTabs((prev) => prev.map((t) => (t.id === existing.id ? { ...t, root: mapNode(t.root) } : t)));
        setActiveId(existing.id);
        setTunnelOpenSignal((n) => n + 1);
        setTabMenu(false);
        return;
      }
    }
    const id = `t${seq.current++}`;
    setTabs((prev) => [...prev, { id, root: leaf(makePane(pane)) }]);
    setActiveId(id);
    if (pane.kind === "tunnel") setTunnelOpenSignal((n) => n + 1);
    setTabMenu(false);
  }

  // ---- Tab context-menu actions -------------------------------------------
  // When the active tab goes away, fall back to its neighbour (idx, then idx-1).
  function pickFallback(removedIdx: number, next: Tab[]) {
    if (activeId && next.some((t) => t.id === activeId)) return;
    const fb = next[removedIdx] ?? next[removedIdx - 1] ?? next[0];
    setActiveId(fb ? fb.id : null);
  }

  function closeTab(tabId: string) {
    setTabs((prev) => {
      const idx = prev.findIndex((x) => x.id === tabId);
      const next = prev.filter((x) => x.id !== tabId);
      pickFallback(idx, next);
      return next;
    });
  }

  function closeOtherTabs(tabId: string) {
    setTabs((prev) => prev.filter((t) => t.id === tabId || t.pinned));
    setActiveId(tabId);
  }

  function closeTabsToRight(tabId: string) {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx < 0) return prev;
      const next = prev.filter((t, i) => i <= idx || t.pinned);
      pickFallback(idx, next);
      return next;
    });
  }

  function closeAllTabs() {
    setTabs((prev) => {
      const next = prev.filter((t) => t.pinned);
      setActiveId(next[0]?.id ?? null);
      return next;
    });
  }

  // Deep-clone a tab's layout with fresh pane ids so the copy is an independent
  // session; autoConnect so a duplicated live connection reconnects on its own.
  function cloneNode(node: LayoutNode): LayoutNode {
    if (node.type === "pane") {
      return { type: "pane", pane: { ...node.pane, id: `p${seq.current++}`, autoConnect: true } };
    }
    return { type: "split", dir: node.dir, sizes: [...node.sizes], children: node.children.map(cloneNode) };
  }

  function duplicateTab(tabId: string) {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx < 0) return prev;
      const dup: Tab = { id: `t${seq.current++}`, root: cloneNode(prev[idx].root) };
      setActiveId(dup.id);
      return [...prev.slice(0, idx + 1), dup, ...prev.slice(idx + 1)];
    });
  }

  function toggleTabPin(tabId: string) {
    setTabs((prev) => {
      const flipped = prev.map((t) => (t.id === tabId ? { ...t, pinned: !t.pinned } : t));
      // Stable partition: pinned first, original order preserved within each group.
      return [...flipped.filter((t) => t.pinned), ...flipped.filter((t) => !t.pinned)];
    });
  }

  function renameTab(tabId: string) {
    const t = tabs.find((x) => x.id === tabId);
    setAsk({
      title: "Rename tab",
      label: "Custom name for this tab. Leave blank to reset to the automatic name.",
      initial: t?.label ?? "",
      confirmText: "Rename",
      run: (value) => {
        const name = value.trim();
        updateTab(tabId, (t) => ({ ...t, label: name || undefined }));
      },
    });
  }

  function openEditor(state: EditorState) {
    setEditor(state);
    setSidebarOpen(false); // hide the drawer behind the dialog on mobile
  }

  // Drag the sidebar's right edge to resize it; width persists across launches.
  function startSidebarResize(e: React.PointerEvent) {
    e.preventDefault();
    if (resizingRef.current) return;
    const startX = e.clientX;
    const startW = sidebarWidth;
    const handle = e.currentTarget as HTMLElement;
    resizingRef.current = true;
    handle.setPointerCapture(e.pointerId);
    setSidebarResizing(true);
    function onMove(ev: PointerEvent) {
      const w = Math.min(560, Math.max(180, startW + (ev.clientX - startX)));
      setSidebarWidth(w);
      window.dispatchEvent(new Event("resize"));
    }
    function onUp() {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = "";
      resizingRef.current = false;
      setSidebarResizing(false);
      setSidebarWidth((w) => {
        localStorage.setItem("balaudeck.sidebarWidth", String(Math.round(w)));
        return w;
      });
      window.dispatchEvent(new Event("resize"));
    }
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
    document.body.style.cursor = "col-resize";
  }

  function updateTab(tabId: string, fn: (t: Tab) => Tab) {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? fn(t) : t)));
  }

  function splitPane(
    tabId: string,
    paneId: string,
    kind: PaneKind,
    dir: "right" | "down",
    dbEngine?: DbEngine,
  ) {
    // Inherit the source pane's SSH identity / DB profile where it makes sense.
    const tab = tabs.find((t) => t.id === tabId);
    const path = tab ? findPath(tab.root, paneId) : null;
    const srcNode = tab && path ? nodeAt(tab.root, path) : null;
    const srcPane = srcNode && srcNode.type === "pane" ? srcNode.pane : null;
    const inheritedSsh = paneConn[paneId] ?? srcPane?.sshProfile ?? null;

    let data: Omit<Pane, "id">;
    const title =
      kind === "db" && dbEngine === "s3" ? "New Object storage" : `New ${KIND_META[kind].label}`;
    if (kind === "ssh") {
      // Show the Connect picker pre-selected on the parent's connection rather
      // than dialing it straight away — the split often targets a *different*
      // host reachable the same way, so let the user confirm/switch first.
      data = { kind, title, sshProfile: inheritedSsh, autoConnect: false };
    } else if (kind === "sftp" || kind === "tunnel") {
      data = { kind, title, sshProfile: inheritedSsh };
    } else if (kind === "db") {
      // Carry the source's saved profile if it has one; otherwise start ad-hoc
      // on the requested engine (falling back to the source's own ad-hoc engine).
      const inheritedDb = srcPane?.dbProfile ?? null;
      data = {
        kind,
        title,
        dbProfile: inheritedDb,
        dbEngine: inheritedDb ? undefined : dbEngine ?? srcPane?.dbEngine,
      };
    } else {
      data = { kind, title };
    }

    const pane = makePane(data);
    // "right" subdivides the clicked pane left/right (a row split); "down" splits
    // it top/bottom (a col split). Only the clicked pane is affected.
    const wantDir = dir === "right" ? "row" : "col";
    updateTab(tabId, (t) => ({ ...t, root: splitLeaf(t.root, paneId, wantDir, leaf(pane)) }));
    setSplitFor(null);
  }

  // Re-seed a profile-less db pane's engine (from its manual launcher). When the
  // new engine belongs to a different panel family, the db branch of renderPane
  // re-routes the pane to the matching panel on the next render. Walks every
  // tab's layout tree immutably, mirroring removeLeaf/normalize.
  function updatePaneEngine(paneId: string, engine: DbEngine) {
    const mapNode = (node: LayoutNode): LayoutNode =>
      node.type === "pane"
        ? node.pane.id === paneId
          ? { type: "pane", pane: { ...node.pane, dbEngine: engine } }
          : node
        : { ...node, children: node.children.map(mapNode) };
    setTabs((prev) => prev.map((t) => ({ ...t, root: mapNode(t.root) })));
  }

  function closePane(tabId: string, paneId: string) {
    if (paneId === maxPane) setMaxPane(null);
    setTabs((prev) => {
      const out: Tab[] = [];
      for (const t of prev) {
        if (t.id !== tabId) {
          out.push(t);
          continue;
        }
        const root = removeLeaf(t.root, paneId);
        if (root) out.push({ ...t, root });
      }
      if (!out.find((t) => t.id === activeId)) {
        setActiveId(out.length ? out[out.length - 1].id : null);
      }
      return out;
    });
  }

  function detachPane(tabId: string, paneId: string) {
    const newTabId = `t${seq.current++}`;
    setTabs((prev) => {
      const src = prev.find((t) => t.id === tabId);
      const path = src ? findPath(src.root, paneId) : null;
      const node = src && path ? nodeAt(src.root, path) : null;
      if (!src || !node || node.type !== "pane") return prev;
      const pane = node.pane;
      const out: Tab[] = [];
      for (const t of prev) {
        if (t.id !== tabId) {
          out.push(t);
          continue;
        }
        const root = removeLeaf(t.root, paneId);
        if (root) out.push({ ...t, root });
      }
      out.push({ id: newTabId, root: leaf(pane) });
      return out;
    });
    setActiveId(newTabId);
  }

  // Move a pane within a tab: drop onto another pane, inserting above/below it
  // (a vertical neighbour) depending on which half was targeted.
  function movePane(tabId: string, fromId: string, toId: string, position: "before" | "after") {
    if (fromId === toId) return;
    updateTab(tabId, (t) => {
      const fromPath = findPath(t.root, fromId);
      const fromNode = fromPath ? nodeAt(t.root, fromPath) : null;
      if (!fromNode || fromNode.type !== "pane") return t;
      const moved = fromNode.pane;
      const removed = removeLeaf(t.root, fromId);
      if (!removed) return t;
      // Recompute the target against the post-removal tree.
      if (!findPath(removed, toId)) return { ...t, root: removed };
      return { ...t, root: insertAdjacent(removed, toId, "col", leaf(moved), position) };
    });
  }

  // Drop a pane onto the right edge => move it into a brand-new rightmost column.
  function movePaneToNewColumn(tabId: string, fromId: string) {
    updateTab(tabId, (t) => {
      const fromPath = findPath(t.root, fromId);
      const fromNode = fromPath ? nodeAt(t.root, fromPath) : null;
      if (!fromNode || fromNode.type !== "pane") return t;
      const moved = fromNode.pane;
      const removed = removeLeaf(t.root, fromId);
      if (!removed) return t;
      return {
        ...t,
        root: { type: "split", dir: "row", sizes: [1, 1], children: [removed, leaf(moved)] },
      };
    });
  }

  function reorderTabs(sourceId: string, targetId: string, position: "before" | "after") {
    setTabs((prev) => {
      const arr = [...prev];
      const from = arr.findIndex((t) => t.id === sourceId);
      if (from < 0) return prev;
      const [moved] = arr.splice(from, 1);
      let to = arr.findIndex((t) => t.id === targetId);
      if (to < 0) {
        arr.splice(from, 0, moved);
        return arr;
      }
      if (position === "after") to += 1;
      arr.splice(to, 0, moved);
      return arr;
    });
  }

  function mergeTabs(sourceId: string, targetId: string) {
    if (sourceId === targetId) return;
    setTabs((prev) => {
      const src = prev.find((t) => t.id === sourceId);
      if (!src) return prev;
      return prev
        .map((t) =>
          t.id === targetId
            ? {
                ...t,
                root: {
                  type: "split" as const,
                  dir: "row" as const,
                  sizes: [1, 1],
                  children: [t.root, src.root],
                },
              }
            : t,
        )
        .filter((t) => t.id !== sourceId);
    });
    setActiveId(targetId);
  }

  // Resize the boundary at `index` inside the split node at `splitPath`. The
  // gutter's parent is the split's flex container, so we measure it directly —
  // correct even for nested splits. `dir` gives the drag axis.
  function startResize(
    splitPath: number[],
    index: number,
    dir: "row" | "col",
    e: React.PointerEvent,
  ) {
    e.preventDefault();
    if (resizingRef.current || !activeTab) return;
    const tabId = activeTab.id;
    const splitNode = nodeAt(activeTab.root, splitPath);
    if (splitNode.type !== "split") return;
    const handle = e.currentTarget as HTMLElement;
    const container = handle.parentElement as HTMLElement | null;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const arr = [...splitNode.sizes];
    const total = arr.reduce((a, b) => a + b, 0);
    const fullSize = dir === "row" ? rect.width : rect.height;
    const start = dir === "row" ? e.clientX : e.clientY;
    const a = arr[index];
    const b = arr[index + 1];
    const min = total * 0.12;
    resizingRef.current = true;
    handle.setPointerCapture(e.pointerId);

    function onMove(ev: PointerEvent) {
      const pos = dir === "row" ? ev.clientX : ev.clientY;
      const delta = ((pos - start) / fullSize) * total;
      let na = a + delta;
      let nb = b - delta;
      if (na < min) {
        nb -= min - na;
        na = min;
      }
      if (nb < min) {
        na -= min - nb;
        nb = min;
      }
      const next = [...arr];
      next[index] = na;
      next[index + 1] = nb;
      updateTab(tabId, (t) => ({
        ...t,
        root: updateAtPath(t.root, splitPath, (n) =>
          n.type === "split" ? { ...n, sizes: next } : n,
        ),
      }));
      window.dispatchEvent(new Event("resize"));
    }
    function onUp() {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = "";
      resizingRef.current = false;
      window.dispatchEvent(new Event("resize"));
    }
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
    document.body.style.cursor = dir === "row" ? "col-resize" : "row-resize";
  }

  // A pane is "maximized here" only when it belongs to the active tab — so
  // switching tabs shows that tab normally and returning restores the maximize.
  const maximizedHere =
    !!maxPane && !!activeTab && flattenNodes(activeTab.root).some((p) => p.id === maxPane);

  const sshTitle = (p: SshProfile) => p.name || `${p.user}@${p.host}`;
  const dbTitle = (p: DbProfile) => p.name || p.database || `${p.user}@${p.host}`;
  const connTitle = (p: { name: string; user: string; host: string }) =>
    p.name || `${p.user}@${p.host}`;

  function selectProfile(kind: ConnKind, id: string) {
    if (kind === "ssh") {
      const p = store.ssh.find((x) => x.id === id);
      if (p) openTab({ kind: "ssh", title: sshTitle(p), sshProfile: p, autoConnect: true });
    } else if (kind === "sftp") {
      const p = store.sftp.find((x) => x.id === id);
      if (p) openTab({ kind: "sftp", title: connTitle(p), sftpProfile: p, autoConnect: true });
    } else if (kind === "tunnel") {
      const p = store.tunnel.find((x) => x.id === id);
      if (p) openTab({ kind: "tunnel", title: connTitle(p), tunnelProfile: p });
    } else if (kind === "api") {
      const c = (store.api_collections ?? []).find((x) => x.id === id);
      if (c) openTab({ kind: "api", title: c.name || "HTTP API", apiCollectionId: c.id });
    } else if (kind === "rdp") {
      const p = (store.rdp ?? []).find((x) => x.id === id);
      if (p) openTab({ kind: "rdp", title: p.name || p.host, rdpProfile: p, autoConnect: true });
    } else if (kind === "vnc") {
      const p = (store.vnc ?? []).find((x) => x.id === id);
      if (p) openTab({ kind: "vnc", title: p.name || p.host, vncProfile: p, autoConnect: true });
    } else if (kind === "drawing") {
      const d = (store.drawings ?? []).find((x) => x.id === id);
      if (d) openDrawing(d);
    } else {
      const p = store.db.find((x) => x.id === id);
      if (p) openTab({ kind: "db", title: dbTitle(p), dbProfile: p });
    }
    setSidebarOpen(false);
  }

  function editProfile(kind: ConnKind, id: string) {
    if (kind === "ssh") openEditor({ kind, profile: store.ssh.find((x) => x.id === id) });
    else if (kind === "sftp") openEditor({ kind, profile: store.sftp.find((x) => x.id === id) });
    else if (kind === "tunnel")
      openEditor({ kind, profile: store.tunnel.find((x) => x.id === id) });
    else if (kind === "api")
      openEditor({ kind, profile: (store.api_collections ?? []).find((x) => x.id === id) });
    else if (kind === "rdp") openEditor({ kind, profile: (store.rdp ?? []).find((x) => x.id === id) });
    else if (kind === "vnc") openEditor({ kind, profile: (store.vnc ?? []).find((x) => x.id === id) });
    else if (kind === "drawing") openEditor({ kind, profile: (store.drawings ?? []).find((x) => x.id === id) });
    else openEditor({ kind, profile: store.db.find((x) => x.id === id) });
  }

  async function deleteProfile(kind: ConnKind, id: string) {
    if (kind === "ssh") await api.sshProfileDelete(id);
    else if (kind === "sftp") await api.sftpProfileDelete(id);
    else if (kind === "tunnel") await api.tunnelProfileDelete(id);
    else if (kind === "api") await api.apiCollectionDelete(id);
    else if (kind === "rdp") await api.rdpProfileDelete(id);
    else if (kind === "vnc") await api.vncProfileDelete(id);
    else if (kind === "drawing") await api.drawingDelete(id);
    else await api.dbProfileDelete(id);
    reload();
  }
  const tabLabel = (t: Tab) => {
    if (t.label) return t.label;
    const flat = flattenNodes(t.root);
    const first = flat[0];
    let label = first.title;
    if (first.kind === "note") {
      const note = store.notes.find((n) => n.id === first.noteId);
      label = note ? noteDisplayTitle(note) : "Note (deleted)";
    } else if (first.kind === "drawing") {
      label = (store.drawings ?? []).find((d) => d.id === first.drawingId)?.name || "Drawing (deleted)";
    }
    return label + (flat.length > 1 ? ` +${flat.length - 1}` : "");
  };

  // ---- Command palette items ----
  function paletteItems(): PaletteItem[] {
    const folderName = (id?: string | null) => (id ? store.folders.find((f) => f.id === id)?.name : undefined);
    const sub = (host: string, folder?: string | null) => [host, folderName(folder)].filter(Boolean).join(" · ");
    const items: PaletteItem[] = [];

    for (const t of tabs) {
      const first = flattenNodes(t.root)[0];
      items.push({
        id: `tab:${t.id}`,
        group: "Open tabs",
        title: tabLabel(t),
        subtitle: t.id === activeId ? "Current tab" : KIND_META[first.kind].label,
        icon: KIND_META[first.kind].icon,
        color: connColor(first.kind),
        run: () => setActiveId(t.id),
      });
    }

    for (const p of store.ssh)
      items.push({
        id: `ssh:${p.id}`,
        group: "Connections",
        title: sshTitle(p),
        subtitle: sub(`ssh ${p.user}@${p.host}${p.port && p.port !== 22 ? `:${p.port}` : ""}`, p.folder_id),
        keywords: "ssh terminal shell",
        icon: KIND_META.ssh.icon,
        color: connColor("ssh"),
        run: () => selectProfile("ssh", p.id),
      });
    for (const p of store.sftp)
      items.push({
        id: `sftp:${p.id}`,
        group: "Connections",
        title: connTitle(p),
        subtitle: sub(`sftp ${p.user}@${p.host}`, p.folder_id),
        keywords: "sftp files",
        icon: KIND_META.sftp.icon,
        color: connColor("sftp"),
        run: () => selectProfile("sftp", p.id),
      });
    for (const p of store.tunnel)
      items.push({
        id: `tunnel:${p.id}`,
        group: "Connections",
        title: connTitle(p),
        subtitle: sub(`tunnel ${p.user}@${p.host}`, p.folder_id),
        keywords: "tunnel port forward",
        icon: KIND_META.tunnel.icon,
        color: connColor("tunnel"),
        run: () => selectProfile("tunnel", p.id),
      });
    for (const p of store.rdp ?? [])
      items.push({
        id: `rdp:${p.id}`,
        group: "Connections",
        title: p.name || p.host,
        subtitle: sub(`rdp ${p.user ? p.user + "@" : ""}${p.host}`, p.folder_id),
        keywords: "remote desktop rdp windows",
        icon: KIND_META.rdp.icon,
        color: connColor("rdp"),
        run: () => selectProfile("rdp", p.id),
      });
    for (const p of store.vnc ?? [])
      items.push({
        id: `vnc:${p.id}`,
        group: "Connections",
        title: p.name || p.host,
        subtitle: sub(`vnc ${p.user ? p.user + "@" : ""}${p.host}`, p.folder_id),
        keywords: "vnc screen sharing remote mac linux",
        icon: KIND_META.vnc.icon,
        color: connColor("vnc"),
        run: () => selectProfile("vnc", p.id),
      });
    for (const p of store.db) {
      const meta = DB_ENGINES[p.engine ?? "mysql"];
      items.push({
        id: `db:${p.id}`,
        group: "Connections",
        title: dbTitle(p),
        subtitle: sub(`${meta.badge} ${p.file || p.host}`, p.folder_id),
        keywords: `${meta.label} database db`,
        icon: meta.family === "s3" ? "bucket" : "database",
        color: meta.color,
        run: () => selectProfile("db", p.id),
      });
    }

    for (const d of store.drawings ?? [])
      items.push({
        id: `drawing:${d.id}`,
        group: "Drawings",
        title: d.name || "Untitled drawing",
        subtitle: sub("drawing", d.folder_id),
        keywords: `whiteboard excalidraw sketch ${(d.tags ?? []).join(" ")}`,
        icon: "draw",
        color: connColor("drawing"),
        run: () => selectProfile("drawing", d.id),
      });

    for (const n of store.notes)
      items.push({
        id: `note:${n.id}`,
        group: "Notes",
        title: noteDisplayTitle(n),
        subtitle: n.body.replace(/\s+/g, " ").slice(0, 80),
        icon: "note",
        run: () => openNoteInPane(n),
      });

    const mod = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl+";
    const act = (id: string, title: string, icon: IconName, run: () => void, extra?: Partial<PaletteItem>) =>
      items.push({ id: `act:${id}`, group: "Actions", title, icon, run, ...extra });
    for (const it of paneItems)
      act(`new-${it.key}`, `New ${it.label} session`, it.icon, () =>
        openTab({ kind: it.kind, title: `New ${it.label}`, ...(it.dbEngine ? { dbEngine: it.dbEngine } : {}) }),
        { color: it.color, keywords: "open tab" },
      );
    act("add-drawing", "New Drawing…", "draw", () => openEditor({ kind: "drawing" }), { keywords: "whiteboard diagram excalidraw sketch" });
    act("add-ssh", "Add SSH connection…", "plus", () => openEditor({ kind: "ssh" }), { keywords: "new profile host" });
    act("add-db", "Add database connection…", "plus", () => openEditor({ kind: "db" }), { keywords: "new profile mysql postgres" });
    act("add-sftp", "Add SFTP connection…", "plus", () => openEditor({ kind: "sftp" }), { keywords: "new profile" });
    act("add-tunnel", "Add tunnel…", "plus", () => openEditor({ kind: "tunnel" }), { keywords: "new profile port forward" });
    act("add-rdp", "Add Remote Desktop…", "plus", () => openEditor({ kind: "rdp" }), { keywords: "new profile rdp windows" });
    act("add-vnc", "Add VNC connection…", "plus", () => openEditor({ kind: "vnc" }), { keywords: "new profile vnc screen sharing mac" });
    act("settings", "Settings", "cog", () => setSettingsOpen(true), { keywords: "preferences options known hosts" });
    act("privacy", privacy ? "Privacy mode: turn off" : "Privacy mode: turn on", privacy ? "eye" : "eyeOff", togglePrivacy, {
      hint: `${mod}⇧.`,
      keywords: "blur hide",
    });
    act("sidebar", "Toggle sidebar", "menu", toggleSidebar);
    act("sync", "Sync & backup…", "refresh", () => setSyncOpen(true), { keywords: "google drive s3 bucket backup export import" });
    if (getSettings().idleLockMinutes > 0) act("lock-now", "Lock BalauDeck now", "lock", () => lockNow(), { keywords: "idle away" });
    act("ext-import", "Import connections from SSH config / DBeaver / Navicat / TablePlus…", "download", () => setExtImportOpen(true), {
      keywords: "migrate import navicat dbeaver tableplus ssh config hosts",
    });
    act("about", "About BalauDeck", "info", () => setAboutOpen(true), { keywords: "version update" });
    if (activeTab) {
      const at = activeTab.id;
      act("tab-dup", "Duplicate current tab", "copy", () => duplicateTab(at));
      act("tab-rename", "Rename current tab…", "edit", () => renameTab(at));
      act("tab-pin", activeTab.pinned ? "Unpin current tab" : "Pin current tab", "pin", () => toggleTabPin(at));
      act("tab-close", "Close current tab", "x", () => closeTab(at));
      if (tabs.length > 1) act("tab-close-others", "Close other tabs", "x", () => closeOtherTabs(at));
      act("tab-close-all", "Close all tabs", "x", () => closeAllTabs());
    }
    return items;
  }

  // ---- Recursive layout render ----
  // A leaf pane card. `grow` is its flex weight within the parent split. A
  // maximized pane drops out of flex flow (CSS .pane.maximized = fixed inset:0).
  function renderPane(p: Pane, tabId: string) {
    const active = tabId === activeId;
    // Note panes show the note's current title (it can be renamed after open).
    const noteForPane = p.kind === "note" ? store.notes.find((n) => n.id === p.noteId) : null;
    const headTitle =
      p.kind === "note"
        ? noteForPane
          ? noteDisplayTitle(noteForPane)
          : "Note (deleted)"
        : p.kind === "drawing"
          ? (store.drawings ?? []).find((d) => d.id === p.drawingId)?.name || "Drawing (deleted)"
          : p.title;
    const isMax = active && maxPane === p.id;
    const isTerm = p.kind === "ssh" || p.kind === "local";
    const syncOn = isTerm && isSyncOn(p.id);
    // AI assistant: local terminals, SSH, SFTP and every database kind (SQL,
    // Redis, Mongo, S3). Local runs one-shot commands independent of the PTY,
    // so it needs no live session; the rest need a connection (paneSession).
    const aiCapable = p.kind === "local" || p.kind === "ssh" || p.kind === "sftp" || p.kind === "db";
    const showAi =
      getSettings().ai.enabled &&
      aiCapable &&
      (p.kind === "local" || !!paneSession[p.id]);
    return (
      <section
        key={p.id}
        className={
          "pane" +
          (isMax ? " maximized" : "") +
          (syncOn ? " sync-on" : "") +
          (dropPane === p.id ? (dropPanePos === "before" ? " drop-before" : " drop-after") : "")
        }
        onDragOver={(e) => {
          if (dragPane && dragPane.tabId === tabId && dragPane.paneId !== p.id) {
            e.preventDefault();
            const rect = e.currentTarget.getBoundingClientRect();
            const pos = e.clientY - rect.top < rect.height / 2 ? "before" : "after";
            setDropPane(p.id);
            setDropPanePos(pos);
          }
        }}
        onDragLeave={() => setDropPane((d) => (d === p.id ? null : d))}
        onDrop={(e) => {
          e.preventDefault();
          if (dragPane && dragPane.tabId === tabId)
            movePane(tabId, dragPane.paneId, p.id, dropPanePos);
          setDragPane(null);
          setDropPane(null);
        }}
      >
        <div
          className="pane-head"
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData("text/plain", p.id);
            e.dataTransfer.effectAllowed = "move";
            setDragPane({ tabId, paneId: p.id });
          }}
          onDragEnd={() => {
            setDragPane(null);
            setDropPane(null);
          }}
          title="Drag to rearrange"
        >
          <Icon name={KIND_META[p.kind].icon} size={14} className="tab-icon" color={connColor(p.kind)} />
          {paneSession[p.id] ? (
            <span className="pane-title connected">
              <span className="dot ok" /> {maskText(paneSession[p.id])}
            </span>
          ) : (
            <span className="pane-title">{maskText(headTitle)}</span>
          )}
          <div className="pane-actions">
            {isTerm && (
              <button
                className={"icon pane-sync" + (syncOn ? " on" : "")}
                title={
                  syncOn
                    ? "Input sync on — typing here is sent to every synced terminal (click to stop)"
                    : "Sync input — broadcast typing to all synced terminals"
                }
                onClick={() => toggleSync(p.id)}
              >
                <Icon name="broadcast" size={14} />
              </button>
            )}
            {isTerm && (
              <button
                className={"icon pane-snip" + (snipFor === p.id ? " on" : "")}
                title="Snippets — saved commands"
                onClick={() => setSnipFor(snipFor === p.id ? null : p.id)}
              >
                <Icon name="code" size={14} />
              </button>
            )}
            {snipFor === p.id && <SnippetsMenu paneId={p.id} onClose={() => setSnipFor(null)} />}
            {paneSession[p.id] && (
              <button
                className="icon pane-disconnect"
                title="Disconnect"
                onClick={() => requestDisconnect(p.id)}
              >
                <Icon name="power" size={14} />
              </button>
            )}
            {showAi && (
              <button
                className={"icon pane-ai" + (paneAiOpen[p.id] ? " on" : "")}
                title="AI assistant"
                onClick={() => setPaneAiOpen((m) => ({ ...m, [p.id]: !m[p.id] }))}
              >
                <Icon name="sparkles" size={14} />
              </button>
            )}
            <button
              className="icon"
              title="Split right"
              onClick={() =>
                setSplitFor(
                  splitFor?.paneId === p.id && splitFor.dir === "right"
                    ? null
                    : { paneId: p.id, dir: "right" },
                )
              }
            >
              <Icon name="split" size={15} />
            </button>
            <button
              className="icon"
              title="Split down"
              onClick={() =>
                setSplitFor(
                  splitFor?.paneId === p.id && splitFor.dir === "down"
                    ? null
                    : { paneId: p.id, dir: "down" },
                )
              }
            >
              <Icon name="splitDown" size={15} />
            </button>
            <button
              className="icon"
              title="Detach to new tab"
              onClick={() => detachPane(tabId, p.id)}
            >
              <Icon name="detach" size={14} />
            </button>
            <button
              className="icon"
              title={isMax ? "Restore" : "Maximize"}
              onClick={() => setMaxPane(isMax ? null : p.id)}
            >
              <Icon name={isMax ? "minimize" : "maximize"} size={14} />
            </button>
            <button className="icon" title="Close pane" onClick={() => closePane(tabId, p.id)}>
              <Icon name="x" size={14} />
            </button>
            {splitFor?.paneId === p.id && (
              <div className="tab-menu pane-menu" onMouseLeave={() => setSplitFor(null)}>
                {paneItems.map((it) => (
                  <button
                    key={it.key}
                    onClick={() => splitPane(tabId, p.id, it.kind, splitFor.dir, it.dbEngine)}
                  >
                    <Icon name={it.icon} size={15} color={it.color} />{" "}
                    {splitFor.dir === "right" ? "Right" : "Down"}: {it.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        <div
          className={
            "pane-body" +
            (p.kind === "ssh" || p.kind === "local" || p.kind === "note" || p.kind === "erd" || p.kind === "drawing" ? " flush" : "")
          }
        >
          {p.kind === "local" && (
            <LocalPanel
              paneId={p.id}
              aiOpen={!!paneAiOpen[p.id]}
              onAiClose={() => setPaneAiOpen((m) => ({ ...m, [p.id]: false }))}
              onAiOpen={() => setPaneAiOpen((m) => ({ ...m, [p.id]: true }))}
            />
          )}
          {p.kind === "ssh" && (
            <SshPanel
              prefill={p.sshProfile}
              autoConnect={p.autoConnect}
              sshProfiles={store.ssh}
              folders={store.folders}
              paneId={p.id}
              onConnInfo={(info) => setPaneConn((m) => ({ ...m, [p.id]: info }))}
              onSession={(label) => setSession(p.id, label)}
              dcSignal={paneDc[p.id] || 0}
              aiOpen={!!paneAiOpen[p.id]}
              onAiClose={() => setPaneAiOpen((m) => ({ ...m, [p.id]: false }))}
              onAiOpen={() => setPaneAiOpen((m) => ({ ...m, [p.id]: true }))}
            />
          )}
          {p.kind === "sftp" && (
            withStoreAi(
              p.id,
              <SftpPanel
                prefill={p.sftpProfile ?? p.sshProfile}
                autoConnect={p.autoConnect}
                sftpProfiles={store.sftp}
                sshProfiles={store.ssh}
                onConnInfo={(info) => setPaneConn((m) => ({ ...m, [p.id]: info }))}
                onSession={(label) => setSession(p.id, label)}
                dcSignal={paneDc[p.id] || 0}
                onAiCtx={storeAiSetter(p.id)}
              />,
            )
          )}
          {p.kind === "tunnel" && (
            <TunnelPanel
              tunnelProfiles={store.tunnel}
              sshProfiles={store.ssh}
              prefill={p.tunnelProfile}
              sshPrefill={p.sshProfile}
              openSignal={tunnelOpenSignal}
            />
          )}
          {p.kind === "db" &&
            (() => {
              // A saved profile's engine wins; otherwise the pane's ad-hoc engine
              // (manual mode), defaulting to MySQL. `fam` picks the panel.
              const eng: DbEngine = p.dbProfile?.engine ?? p.dbEngine ?? "mysql";
              const fam = DB_ENGINES[eng]?.family ?? "sql";
              const prefill = p.dbProfile ?? null;
              const initialEngine = p.dbProfile ? undefined : p.dbEngine ?? "mysql";
              const onEngine = (e: DbEngine) => updatePaneEngine(p.id, e);
              if (fam === "mongo") {
                return withStoreAi(
                  p.id,
                  <MongoPanel
                    prefill={prefill}
                    initialEngine={initialEngine}
                    onEngine={onEngine}
                    sshProfiles={store.ssh}
                    onSession={(label) => setSession(p.id, label)}
                    dcSignal={paneDc[p.id] || 0}
                    onAiCtx={storeAiSetter(p.id)}
                  />,
                );
              }
              if (fam === "redis") {
                return withStoreAi(
                  p.id,
                  <RedisPanel
                    prefill={prefill}
                    initialEngine={initialEngine}
                    onEngine={onEngine}
                    sshProfiles={store.ssh}
                    onSession={(label) => setSession(p.id, label)}
                    dcSignal={paneDc[p.id] || 0}
                    onAiCtx={storeAiSetter(p.id)}
                  />,
                );
              }
              if (fam === "s3") {
                return withStoreAi(
                  p.id,
                  <S3Panel
                    prefill={prefill}
                    initialEngine={initialEngine}
                    onEngine={onEngine}
                    sshProfiles={store.ssh}
                    onSession={(label) => setSession(p.id, label)}
                    dcSignal={paneDc[p.id] || 0}
                    onAiCtx={storeAiSetter(p.id)}
                  />,
                );
              }
              return (
                <DbPanel
                  key={p.dbSql ? `sql-${p.id}` : undefined}
                  initialSql={p.dbSql}
                  prefill={prefill}
                  initialEngine={initialEngine}
                  onEngine={onEngine}
                  sshProfiles={store.ssh}
                  dbProfiles={store.db}
                  savedQueries={store.queries}
                  onQueriesChanged={reload}
                  onSession={(label) => setSession(p.id, label)}
                  dcSignal={paneDc[p.id] || 0}
                  aiOpen={!!paneAiOpen[p.id]}
                  onAiClose={() => setPaneAiOpen((m) => ({ ...m, [p.id]: false }))}
                  onAiOpen={() => setPaneAiOpen((m) => ({ ...m, [p.id]: true }))}
                  onOpenErd={(req) => openErdTab(req, p.id)}
                />
              );
            })()}
          {p.kind === "rdp" && (
            <RdpPanel
              paneId={p.id}
              profile={(p.rdpProfile && (store.rdp ?? []).find((x) => x.id === p.rdpProfile!.id)) ?? p.rdpProfile}
              rdpProfiles={store.rdp ?? []}
              sshProfiles={store.ssh}
              folders={store.folders}
              autoConnect={p.autoConnect}
              dcSignal={paneDc[p.id] || 0}
              onSession={(label) => setSession(p.id, label)}
              onEdit={(prof) => openEditor({ kind: "rdp", profile: prof })}
              onProfileSaved={() => void reload()}
            />
          )}
          {p.kind === "vnc" && (
            <RdpPanel
              proto="vnc"
              paneId={p.id}
              profile={(p.vncProfile && (store.vnc ?? []).find((x) => x.id === p.vncProfile!.id)) ?? p.vncProfile}
              rdpProfiles={store.vnc ?? []}
              sshProfiles={store.ssh}
              folders={store.folders}
              autoConnect={p.autoConnect}
              dcSignal={paneDc[p.id] || 0}
              onSession={(label) => setSession(p.id, label)}
              onEdit={(prof) => openEditor({ kind: "vnc", profile: prof as VncProfile })}
              onProfileSaved={() => void reload()}
            />
          )}
          {p.kind === "note" && <NotePane note={noteForPane ?? undefined} onSave={saveNote} />}
          {p.kind === "drawing" &&
            (() => {
              const d = (store.drawings ?? []).find((x) => x.id === p.drawingId);
              if (!d) return <div className="pane-empty muted">This drawing was deleted.</div>;
              return (
                <Suspense fallback={<div className="pane-empty"><Spinner /></div>}>
                  <DrawPane key={d.id} drawing={d} onSave={(scene) => saveDrawingScene(d.id, scene)} />
                </Suspense>
              );
            })()}
          {p.kind === "api" && (
            <ApiPanel
              paneId={p.id}
              onTitle={(t) => setPaneTitle(p.id, t)}
              collections={store.api_collections ?? []}
              collectionId={p.apiCollectionId}
              sshProfiles={store.ssh}
              envs={store.api_envs ?? []}
              onStoreChanged={reload}
              dbProfiles={store.db}
              onOpenDb={(profileId, sql) => {
                const prof = store.db.find((x) => x.id === profileId);
                if (prof) openTab({ kind: "db", title: dbTitle(prof), dbProfile: prof, dbSql: sql });
              }}
            />
          )}
          {p.kind === "erd" &&
            (() => {
              const r = erdReqs.current.get(p.erdKey ?? "");
              const savedProfile = !r && p.erdProfileId ? store.db.find((d) => d.id === p.erdProfileId) : undefined;
              if (!r && savedProfile && p.erdDb)
                return (
                  <RestoredErd
                    profile={savedProfile}
                    sshProfiles={store.ssh}
                    database={p.erdDb}
                    onClose={() => closePane(tabId, p.id)}
                    onOpenTable={() => {
                      // The table opens in a DB tab for the same connection.
                      const src = tabs.find((tt) =>
                        flattenNodes(tt.root).some((pp) => pp.kind === "db" && pp.dbProfile?.id === savedProfile.id),
                      );
                      if (src) setActiveId(src.id);
                      else openTab({ kind: "db", title: savedProfile.name || "Database", dbProfile: savedProfile, autoConnect: true });
                    }}
                  />
                );
              if (!r)
                return (
                  <div className="erd-gone">
                    This ER diagram's connection isn't open any more — open it again from the database tab (right-click a database → ER Diagram).
                  </div>
                );
              return (
                <ErDiagram
                  embedded
                  params={r.params}
                  database={r.database}
                  label={r.label}
                  onClose={() => closePane(tabId, p.id)}
                  onOpenTable={(t) => {
                    r.openTable(t);
                    const src = tabs.find((tt) => flattenNodes(tt.root).some((pp) => pp.id === r.sourcePaneId));
                    if (src) setActiveId(src.id);
                  }}
                />
              );
            })()}
        </div>
      </section>
    );
  }

  // A leaf renders ONLY an empty positioned slot that carries the flex weight +
  // per-pane maximize-hide; the real <section> is portaled in (see pane host).
  function renderSlot(p: Pane, tabId: string, grow: number): React.ReactNode {
    const active = tabId === activeId;
    const isMax = active && maxPane === p.id;
    const hiddenByMax = active && maximizedHere && !isMax;
    const style: React.CSSProperties = isMax
      ? { flexGrow: 0, flexBasis: 0, minWidth: 0, minHeight: 0 }
      : hiddenByMax
        ? { display: "none" }
        : { flexGrow: grow, flexBasis: 0, minWidth: 0, minHeight: 0, display: "flex" };
    return (
      <div key={p.id} className="pane-slot" data-pane-id={p.id} style={style}>
        <OutPortal node={paneNode(p.id)} />
      </div>
    );
  }

  // Recursively render a split tree: a split is a flex container with a draggable
  // gutter between each child; a leaf is a positioned slot for its pane.
  function renderNode(
    node: LayoutNode,
    tabId: string,
    path: number[],
    grow: number,
  ): React.ReactNode {
    if (node.type === "pane") return renderSlot(node.pane, tabId, grow);
    const isRow = node.dir === "row";
    const kids: React.ReactNode[] = [];
    node.children.forEach((child, i) => {
      if (i > 0) {
        kids.push(
          <div
            key={"g" + i}
            className={"gutter " + (isRow ? "gutter-col" : "gutter-row")}
            onPointerDown={(e) => startResize(path, i - 1, node.dir, e)}
          />,
        );
      }
      kids.push(renderNode(child, tabId, [...path, i], node.sizes[i]));
    });
    return (
      <div
        key={"s" + path.join("-")}
        className={"pane-split " + (isRow ? "row" : "col")}
        style={{ flexGrow: grow, flexBasis: 0, minWidth: 0, minHeight: 0 }}
      >
        {kids}
      </div>
    );
  }

  return (
    <div className="shell">
      <header className="topbar">
        <button className="menu-toggle" title="Collapse / expand sidebar" onClick={toggleSidebar}>
          <Icon name="menu" size={20} />
        </button>
        <svg className="brand-mark" width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#20242a" />
          <path
            d="M7 8 L12 12 L7 16"
            fill="none"
            stroke="#5fbf57"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <rect x="13" y="13.4" width="5.6" height="2.4" rx="1.2" fill="#4ba4e3" />
        </svg>
        <span className="brand">BalauDeck</span>
        {supporter && (
          <span className="supporter-crown" title="Supporter — thank you for backing BalauDeck!">
            <Icon name="crown" size={15} />
          </span>
        )}
        <span className="brand-sub">SSH · SFTP · Tunnel · DB</span>
        <button
          className="topbar-search"
          title="Search connections, tabs & actions (⌘⇧P / Ctrl+Shift+P)"
          onClick={() => setPaletteOpen(true)}
        >
          <Icon name="search" size={14} />
          <span className="topbar-search-label">Search…</span>
          <kbd className="topbar-search-kbd">{navigator.platform.toLowerCase().includes("mac") ? "⌘⇧P" : "Ctrl⇧P"}</kbd>
        </button>
        <button
          className={"icon topbar-privacy" + (privacy ? " on" : "")}
          title={privacy ? "Privacy mode: ON — click to reveal (⌘/Ctrl+⇧+.)" : "Privacy mode: OFF — blur sensitive info (⌘/Ctrl+⇧+.)"}
          aria-pressed={privacy}
          onClick={togglePrivacy}
        >
          <Icon name={privacy ? "eyeOff" : "eye"} size={18} />
        </button>
        <button
          className="icon topbar-settings"
          title="Settings"
          onClick={() => setSettingsOpen(true)}
        >
          <Icon name="cog" size={18} />
        </button>
        {updateReady ? (
          <button
            className="topbar-update"
            title={`Version ${updateReady.version} is available — click to install`}
            onClick={() => setAboutOpen(true)}
          >
            <Icon name="download" size={13} /> Update
          </button>
        ) : storeUpdate ? (
          <button
            className="topbar-update"
            title={`Version ${storeUpdate.version} is available on the store`}
            onClick={() => openStore(storeUpdate.url).catch((e) => console.warn("open store", e))}
          >
            <Icon name="download" size={13} /> Update
          </button>
        ) : null}
        <button
          className="icon topbar-about"
          title="About BalauDeck"
          onClick={() => setAboutOpen(true)}
        >
          <Icon name="info" size={18} />
        </button>
      </header>
      <div className={"app" + (sidebarCollapsed ? " sidebar-collapsed" : "")}>
        {sidebarOpen && (
          <div className="sidebar-backdrop" onClick={() => setSidebarOpen(false)} />
        )}
        <Sidebar
          open={sidebarOpen}
          width={sidebarWidth}
          store={store}
          onSelect={selectProfile}
          onEdit={editProfile}
          onDelete={deleteProfile}
          onNew={(kind, engine, folderId) =>
            openEditor(kind === "db" ? { kind, engine, folderId } : { kind, folderId })
          }
          onDuplicate={async (kind, id) => {
            setStore(await api.profileDuplicate(kind, id));
          }}
          onNewFolder={async () => {
            const f = await api.folderCreate("New Folder");
            await reload();
            return f;
          }}
          onRenameFolder={async (id, name) => {
            await api.folderRename(id, name);
            reload();
          }}
          onDeleteFolder={async (id) => {
            await api.folderDelete(id);
            reload();
          }}
          onMoveProfile={async (kind, id, folderId) => {
            await api.profileSetFolder(kind, id, folderId);
            reload();
          }}
          onMoveFolder={async (id, parentId, beforeId) => {
            await api.folderMove(id, parentId, beforeId);
            reload();
          }}
          onSync={() => {
            setSyncOpen(true);
            setSidebarOpen(false);
          }}
          notes={store.notes}
          onSaveNote={saveNote}
          onDeleteNote={deleteNote}
          onOpenNote={openNoteInPane}
        />
        <div
          className={"sidebar-resizer" + (sidebarResizing ? " dragging" : "")}
          title="Drag to resize sidebar"
          onPointerDown={startSidebarResize}
        />


        <main className="main">
          <div className="tabbar">
            {tabs.map((t) => (
              <div
                key={t.id}
                className={
                  "tab" +
                  (t.id === activeId ? " active" : "") +
                  (t.id === dropTab && dropMode === "merge" ? " drop" : "") +
                  (t.id === dropTab && dropMode === "before" ? " insert-before" : "") +
                  (t.id === dropTab && dropMode === "after" ? " insert-after" : "")
                }
                draggable
                onClick={() => setActiveId(t.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  const MENU_W = 180;
                  const left = Math.min(e.clientX, window.innerWidth - MENU_W - 8);
                  setActiveId(t.id);
                  setTabCtx({ id: t.id, top: e.clientY, left: Math.max(8, left) });
                }}
                onDragStart={(e) => {
                  e.dataTransfer.setData("text/plain", t.id);
                  e.dataTransfer.effectAllowed = "move";
                  setDragTab(t.id);
                }}
                onDragEnd={() => {
                  setDragTab(null);
                  setDropTab(null);
                  setDropMode(null);
                }}
                onDragOver={(e) => {
                  if (!dragTab || dragTab === t.id) return;
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const x = e.clientX - rect.left;
                  const mode =
                    x < rect.width * 0.3 ? "before" : x > rect.width * 0.7 ? "after" : "merge";
                  setDropTab(t.id);
                  setDropMode(mode);
                }}
                onDragLeave={() =>
                  setDropTab((d) => {
                    if (d === t.id) {
                      setDropMode(null);
                      return null;
                    }
                    return d;
                  })
                }
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragTab && dragTab !== t.id) {
                    if (dropMode === "merge") mergeTabs(dragTab, t.id);
                    else if (dropMode) reorderTabs(dragTab, t.id, dropMode);
                  }
                  setDragTab(null);
                  setDropTab(null);
                  setDropMode(null);
                }}
                title="Drag to reorder · drop on centre to merge as split"
              >
                {t.pinned && <Icon name="pin" size={12} className="tab-pin" />}
                <Icon name={KIND_META[flattenNodes(t.root)[0].kind].icon} size={14} className="tab-icon" color={connColor(flattenNodes(t.root)[0].kind)} />
                <span className="tab-title">{maskText(tabLabel(t))}</span>
                <button
                  className="tab-close"
                  title="Close (right-click for more)"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(t.id);
                  }}
                >
                  <Icon name="x" size={13} />
                </button>
              </div>
            ))}
            <div className="tab-add-wrap">
              <button
                ref={addBtnRef}
                className="tab-add"
                title="New session"
                onClick={() => {
                  if (tabMenu) {
                    setTabMenu(false);
                    return;
                  }
                  const r = addBtnRef.current?.getBoundingClientRect();
                  if (r) {
                    // Flip the menu leftward (align its right edge to the button)
                    // when opening at the button's left would spill off-screen.
                    const MENU_W = 190;
                    const left =
                      r.left + MENU_W > window.innerWidth - 8
                        ? Math.max(8, r.right - MENU_W)
                        : r.left;
                    setTabMenuPos({ top: r.bottom + 4, left });
                  }
                  setTabMenu(true);
                }}
              >
                <Icon name="plus" size={16} />
              </button>
            </div>
          </div>

          <div className="tab-content">
            {tabs.length === 0 && (
              <div className="empty-tabs">
                <svg className="empty-logo" width="92" height="92" viewBox="0 0 1024 1024" aria-hidden="true">
                  <defs>
                    <linearGradient id="eg-bg" x1="0" y1="0" x2="0" y2="1024" gradientUnits="userSpaceOnUse">
                      <stop offset="0" stopColor="#2d323a" />
                      <stop offset="1" stopColor="#15181c" />
                    </linearGradient>
                    <linearGradient id="eg-wood" x1="0" y1="712" x2="0" y2="788" gradientUnits="userSpaceOnUse">
                      <stop offset="0" stopColor="#e2ab59" />
                      <stop offset="0.16" stopColor="#cf8d38" />
                      <stop offset="1" stopColor="#a6671f" />
                    </linearGradient>
                  </defs>
                  <rect width="1024" height="1024" rx="224" fill="url(#eg-bg)" />
                  <rect x="212" y="246" width="600" height="452" rx="30" fill="#ffffff" fillOpacity="0.03" stroke="#5d646e" strokeWidth="3" strokeOpacity="0.7" />
                  <circle cx="280" cy="314" r="15" fill="#ec6a5e" />
                  <circle cx="332" cy="314" r="15" fill="#f3bf4f" />
                  <circle cx="384" cy="314" r="15" fill="#61c655" />
                  <path d="M300 430 L396 488 L300 546" fill="none" stroke="#5fbf57" strokeWidth="38" strokeLinecap="round" strokeLinejoin="round" />
                  <rect x="424" y="470" width="118" height="36" rx="18" fill="#4ba4e3" />
                  <rect x="300" y="600" width="250" height="30" rx="15" fill="#889099" />
                  <rect x="176" y="712" width="672" height="76" rx="12" fill="url(#eg-wood)" />
                  <rect x="176" y="712" width="672" height="10" rx="7" fill="#eebf73" fillOpacity="0.45" />
                  <g stroke="#8a561d" strokeWidth="3" strokeOpacity="0.65" strokeLinecap="round">
                    <line x1="344" y1="718" x2="344" y2="782" />
                    <line x1="512" y1="718" x2="512" y2="782" />
                    <line x1="680" y1="718" x2="680" y2="782" />
                  </g>
                </svg>
                <p>Select a host on the left, or press + to open a session.</p>
                <p className="hint">
                  Split panes with the ⊞/▤ buttons, drag a pane by its header to rearrange, or drag
                  a tab onto another to merge.
                </p>
              </div>
            )}
            <div
              ref={gridRef}
              className="pane-area"
              style={{ display: tabs.length ? "block" : "none" }}
            >
              {activeTab && dragPane && dragPane.tabId === activeId && (
                <div
                  className="edge-drop"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    movePaneToNewColumn(activeId!, dragPane.paneId);
                    setDragPane(null);
                    setDropPane(null);
                  }}
                />
              )}
              {tabs.map((t) => (
                <div
                  key={t.id}
                  className="tab-tree"
                  style={{ display: t.id === activeId ? "flex" : "none" }}
                >
                  {renderNode(t.root, t.id, [], 1)}
                </div>
              ))}
            </div>
            {/* Each pane's <section> is mounted once here via <InPortal> into a
                detached node; the tree's <OutPortal> adopts that node into the
                pane's current slot. Moving between slots never remounts the
                component — SSH/DB/SFTP sessions + terminal state survive. */}
            <div className="pane-portals">
              {tabs.flatMap((t) =>
                flattenNodes(t.root).map((p) => (
                  <InPortal key={p.id} node={paneNode(p.id)}>
                    {renderPane(p, t.id)}
                  </InPortal>
                )),
              )}
            </div>
          </div>
        </main>
      </div>

      {tabMenu && tabMenuPos && (
        <>
          <div className="menu-backdrop" onClick={() => setTabMenu(false)} />
          <div
            className="tab-menu tab-menu-fixed"
            style={{ top: tabMenuPos.top, left: tabMenuPos.left }}
          >
            {paneItems.map((it) => (
              <button
                key={it.key}
                onClick={() =>
                  openTab({
                    kind: it.kind,
                    title: `New ${it.label}`,
                    ...(it.dbEngine ? { dbEngine: it.dbEngine } : {}),
                  })
                }
              >
                <Icon name={it.icon} size={15} color={it.color} /> New {it.label}
              </button>
            ))}
            <button
              onClick={() => {
                setTabMenu(false);
                openEditor({ kind: "drawing" });
              }}
            >
              <Icon name="draw" size={15} color={connColor("drawing")} /> New Drawing
            </button>
          </div>
        </>
      )}

      {tabCtx &&
        (() => {
          const t = tabs.find((x) => x.id === tabCtx.id);
          if (!t) return null;
          const idx = tabs.findIndex((x) => x.id === tabCtx.id);
          const hasOthers = tabs.some((x) => x.id !== tabCtx.id && !x.pinned);
          const hasRight = tabs.slice(idx + 1).some((x) => !x.pinned);
          const anyClosable = tabs.some((x) => !x.pinned);
          const close = () => setTabCtx(null);
          const act = (fn: () => void) => () => {
            fn();
            close();
          };
          return (
            <>
              <div className="menu-backdrop" onClick={close} onContextMenu={(e) => { e.preventDefault(); close(); }} />
              <div className="tab-menu tab-menu-fixed" style={{ top: tabCtx.top, left: tabCtx.left }}>
                <button onClick={act(() => closeTab(tabCtx.id))}>
                  <Icon name="x" size={14} /> Close
                </button>
                <button disabled={!hasOthers} onClick={act(() => closeOtherTabs(tabCtx.id))}>
                  Close others
                </button>
                <button disabled={!hasRight} onClick={act(() => closeTabsToRight(tabCtx.id))}>
                  Close to the right
                </button>
                <button disabled={!anyClosable} onClick={act(closeAllTabs)}>
                  Close all
                </button>
                <div className="tab-menu-sep" />
                <button onClick={act(() => duplicateTab(tabCtx.id))}>
                  <Icon name="copy" size={14} /> Duplicate
                </button>
                <button onClick={act(() => renameTab(tabCtx.id))}>
                  <Icon name="edit" size={14} /> Rename…
                </button>
                <button onClick={act(() => toggleTabPin(tabCtx.id))}>
                  <Icon name="pin" size={14} /> {t.pinned ? "Unpin" : "Pin"}
                </button>
              </div>
            </>
          );
        })()}

      {editor?.kind === "api" && (
        <ApiConnEditor
          initial={editor.profile}
          presetFolder={editor.folderId}
          folders={store.folders}
          sshProfiles={store.ssh}
          dbProfiles={store.db}
          knownTags={allTags(store)}
          onClose={() => setEditor(null)}
          onSaved={async (c, isNew) => {
            await reload();
            if (isNew) openTab({ kind: "api", title: c.name || "HTTP API", apiCollectionId: c.id });
          }}
        />
      )}
      {editor?.kind === "rdp" && (
        <RdpEditor
          initial={editor.profile}
          presetFolder={editor.folderId}
          folders={store.folders}
          sshProfiles={store.ssh}
          knownTags={allTags(store)}
          onClose={() => setEditor(null)}
          onSaved={async (prof, isNew) => {
            await reload();
            if (isNew) openTab({ kind: "rdp", title: prof.name || prof.host, rdpProfile: prof, autoConnect: true });
          }}
        />
      )}
      {editor?.kind === "vnc" && (
        <VncEditor
          initial={editor.profile}
          presetFolder={editor.folderId}
          folders={store.folders}
          sshProfiles={store.ssh}
          knownTags={allTags(store)}
          onClose={() => setEditor(null)}
          onSaved={async (prof, isNew) => {
            await reload();
            if (isNew) openTab({ kind: "vnc", title: prof.name || prof.host, vncProfile: prof, autoConnect: true });
          }}
        />
      )}
      {editor?.kind === "drawing" && (
        <DrawingEditor
          initial={editor.profile}
          presetFolder={editor.folderId}
          folders={store.folders}
          knownTags={allTags(store)}
          onClose={() => setEditor(null)}
          onSaved={(d, isNew) => {
            setStore((s) => {
              const list = s.drawings ?? [];
              return { ...s, drawings: list.some((x) => x.id === d.id) ? list.map((x) => (x.id === d.id ? d : x)) : [...list, d] };
            });
            if (isNew) openTab({ kind: "drawing", title: d.name || "Drawing", drawingId: d.id });
          }}
        />
      )}
      {editor && editor.kind !== "api" && editor.kind !== "drawing" && editor.kind !== "rdp" && editor.kind !== "vnc" && (
        <ProfileEditor
          kind={editor.kind}
          initial={editor.profile}
          presetEngine={editor.kind === "db" ? editor.engine : undefined}
          presetFolder={editor.folderId}
          sshProfiles={store.ssh}
          knownTags={allTags(store)}
          folders={store.folders}
          onClose={() => setEditor(null)}
          onSaved={reload}
        />
      )}

      {syncOpen && (
        <SyncModal
          key={backupFile ? "file" : "menu"}
          file={backupFile}
          onClose={() => {
            setSyncOpen(false);
            setBackupFile(undefined);
          }}
          onImported={reload}
          onExternalImport={() => {
            setSyncOpen(false);
            setExtImportOpen(true);
          }}
        />
      )}

      {extImportOpen && (
        <ExternalImportModal store={store} onClose={() => setExtImportOpen(false)} onImported={reload} />
      )}

      {aboutOpen && (
        <AboutModal onClose={() => setAboutOpen(false)} initialUpdate={updateReady} />
      )}

      {localNetDenied && !localNetHidden && !showNotice && (
        <div className="update-notice" role="status">
          <Icon name="broadcast" size={18} className="update-notice-icon" />
          <div className="update-notice-text">
            <b>Local network access is off</b>
            <span>Servers on your Wi-Fi or LAN (192.168.x, 10.x, .local) will time out until you allow it.</span>
          </div>
          <div className="update-notice-actions">
            <button className="ghost sm" onClick={() => setLocalNetHidden(true)}>
              Later
            </button>
            <button className="primary sm" onClick={allowLocalNetwork}>
              Allow
            </button>
          </div>
        </div>
      )}

      {showNotice && noticeVersion && (
        <div className="update-notice" role="status">
          <Icon name="download" size={18} className="update-notice-icon" />
          <div className="update-notice-text">
            <b>BalauDeck {noticeVersion} is available</b>
            <span>{updateReady ? "A new version is ready to install." : "Get the new version from the store."}</span>
          </div>
          <div className="update-notice-actions">
            <button
              className="ghost sm"
              onClick={() => {
                dismissUpdate(noticeVersion);
                setNoticeHidden(noticeVersion);
              }}
            >
              Later
            </button>
            <button
              className="primary sm"
              onClick={() => {
                setNoticeHidden(noticeVersion);
                openUpdate();
              }}
            >
              Update
            </button>
          </div>
        </div>
      )}

      {settingsOpen && (
        <SettingsModal
          onClose={() => setSettingsOpen(false)}
          privacy={privacy}
          onPrivacyChange={(v) => setSettings({ privacyOn: v })}
          isDesktop={isDesktop}
        />
      )}

      {ask && <AskModal ask={ask} onClose={() => setAsk(null)} />}

      {paletteOpen && <CommandPalette items={paletteItems()} onClose={() => setPaletteOpen(false)} />}

      <HostKeyPrompt />
      <SshAuthPrompt />
    </div>
  );
}

export default App;

/** An ER diagram tab restored after a relaunch: reconnect with the saved
 *  connection (keychain password, SSH tunnel if it uses one), then show the
 *  diagram. The tunnel closes with the tab. */
function RestoredErd(props: {
  profile: DbProfile;
  sshProfiles: SshProfile[];
  database: string;
  onClose: () => void;
  onOpenTable: (table: string) => void;
}) {
  const { profile, sshProfiles, database } = props;
  const [params, setParams] = useState<ErdRequest["params"] | null>(null);
  const [err, setErr] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    let tunnelId: string | null = null;
    setParams(null);
    setErr("");
    openDbConnection(profile, sshProfiles)
      .then((o) => {
        tunnelId = o.tunnelId;
        if (live) setParams(o.params as ErdRequest["params"]);
        else if (tunnelId) api.tunnelStop(tunnelId).catch(() => {});
      })
      .catch((e) => live && setErr(String(e)));
    return () => {
      live = false;
      if (tunnelId) api.tunnelStop(tunnelId).catch(() => {});
    };
    // Reconnect only when the connection, database or a retry changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.id, database, attempt]);
  const name = profile.name || `${profile.user}@${profile.host}`;
  if (err)
    return (
      <div className="erd-gone">
        Couldn't reconnect to {name}: {err}{" "}
        <button className="ghost" onClick={() => setAttempt((a) => a + 1)}>
          Retry
        </button>
      </div>
    );
  if (!params)
    return (
      <div className="erd-gone">
        <Spinner size={14} /> Reconnecting to {name}…
      </div>
    );
  return (
    <ErDiagram
      embedded
      params={params}
      database={database}
      label={name}
      onClose={props.onClose}
      onOpenTable={props.onOpenTable}
    />
  );
}
