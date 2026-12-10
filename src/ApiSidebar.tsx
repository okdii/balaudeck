// Left rail of the HTTP API pane: saved collections (folders + requests) and
// the recent-request history.

import { useEffect, useRef, useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { Icon } from "./Icon";
import { api } from "./api";
import { maskText, maskEndpoint, redactEndpoint } from "./privacy";
import type { ApiCollectionRec } from "./types";
import { emptyDraft, statusClass, vaultSecrets, type ApiAuth } from "./apiClient";
import { AuthModal } from "./ApiAuth";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { parseSource, vaultTree, type Parsed } from "./ApiConnEditor";
import {
  collData,
  clearHistory,
  insertNode,
  mapTree,
  newId,
  type ApiNode,
  type ApiRequestNode,
  type HistoryEntry,
} from "./apiStore";

function MethodTag({ m }: { m: string }) {
  return <span className={"api-mtag m-" + m.toLowerCase()}>{m === "DELETE" ? "DEL" : m}</span>;
}

/** Inline rename field: Enter/blur commits, Escape cancels. */
function RenameInput({ value, onDone }: { value: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(value);
  return (
    <input
      className="api-rename"
      autoFocus
      value={v}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => onDone(v.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onDone(v.trim() || null);
        if (e.key === "Escape") onDone(null);
      }}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

export function ApiSidebar({
  collections,
  history,
  activeId,
  onOpen,
  onOpenHistory,
  onHistoryCleared,
  onChanged,
  onRunCollection,
  scoped,
}: {
  collections: ApiCollectionRec[];
  history: HistoryEntry[];
  activeId?: string;
  onOpen: (node: ApiRequestNode) => void;
  onOpenHistory: (h: HistoryEntry) => void;
  onHistoryCleared: () => void;
  onChanged: () => Promise<void> | void;
  /** Run every request in a collection/folder (collection runner). */
  onRunCollection?: (coll: ApiCollectionRec, folderId: string | null) => void;
  /** Showing one sidebar connection's collection: no "new collection" here. */
  scoped?: boolean;
}) {
  const [tab, setTab] = useState<"collections" | "history">("collections");
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [renaming, setRenaming] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [authFor, setAuthFor] = useState<{ coll: ApiCollectionRec; folderId: string | null; name: string; auth: ApiAuth } | null>(null);

  async function saveAuth(a: ApiAuth) {
    if (!authFor) return;
    const { coll, folderId } = authFor;
    const vaulted = await vaultSecrets(a, folderId ?? coll.id);
    const data = collData(coll);
    if (folderId) {
      const items = mapTree(data.items, (n) => (n.type === "folder" && n.id === folderId ? { ...n, auth: vaulted } : n));
      await api.apiCollectionSave({ ...coll, data: { ...data, items }, updated_at: Date.now() });
    } else {
      await api.apiCollectionSave({ ...coll, data: { ...data, auth: vaulted }, updated_at: Date.now() });
    }
    await onChanged();
  }

  const toggle = (id: string) => setOpen((o) => ({ ...o, [id]: !o[id] }));

  async function saveColl(c: ApiCollectionRec, items: ApiNode[]) {
    await api.apiCollectionSave({ ...c, data: { ...collData(c), items }, updated_at: Date.now() });
    await onChanged();
  }

  async function newCollection() {
    const c = await api.apiCollectionSave({ id: "", name: "New collection", data: { items: [] }, updated_at: Date.now() });
    setOpen((o) => ({ ...o, [c.id]: true }));
    setRenaming(c.id);
    await onChanged();
  }

  // "+" opens a chooser: a blank request, or import from cURL / JSON.
  const [newReq, setNewReq] = useState<{ coll: ApiCollectionRec; folderId: string | null } | null>(null);

  async function importInto(c: ApiCollectionRec, folderId: string | null, p: Parsed) {
    const nodes = await vaultTree(p.items);
    let items = collData(c).items;
    for (const n of nodes) items = insertNode(items, folderId, n);
    await saveColl(c, items);
    setOpen((o) => ({ ...o, [c.id]: true, ...(folderId ? { [folderId]: true } : {}) }));
    const first = nodes.find((n): n is ApiRequestNode => n.type === "request");
    if (first && nodes.length === 1) onOpen(first);
  }

  async function addRequest(c: ApiCollectionRec, folderId: string | null) {
    const node: ApiRequestNode = { type: "request", id: newId(), name: "New request", draft: emptyDraft() };
    await saveColl(c, insertNode(collData(c).items, folderId, node));
    setOpen((o) => ({ ...o, [c.id]: true, ...(folderId ? { [folderId]: true } : {}) }));
    onOpen(node);
    setRenaming(node.id);
  }

  async function addFolder(c: ApiCollectionRec, folderId: string | null) {
    const id = newId();
    await saveColl(c, insertNode(collData(c).items, folderId, { type: "folder", id, name: "New folder", items: [] }));
    setOpen((o) => ({ ...o, [c.id]: true, [id]: true, ...(folderId ? { [folderId]: true } : {}) }));
    setRenaming(id);
  }

  async function renameNode(c: ApiCollectionRec, id: string, name: string) {
    await saveColl(c, mapTree(collData(c).items, (n) => (n.id === id ? { ...n, name } : n)));
  }

  async function deleteNode(c: ApiCollectionRec, n: ApiNode) {
    const what = n.type === "folder" ? `folder "${n.name}" and everything in it` : `request "${n.name}"`;
    if (!(await confirm(`Delete ${what}?`, { kind: "warning" }))) return;
    await saveColl(c, mapTree(collData(c).items, (x) => (x.id === n.id ? null : x)));
  }

  async function duplicate(c: ApiCollectionRec, n: ApiRequestNode) {
    const copy: ApiRequestNode = { ...n, id: newId(), name: `${n.name} copy` };
    const items: ApiNode[] = [];
    const place = (list: ApiNode[]): ApiNode[] =>
      list.flatMap((x) => (x.id === n.id ? [x, copy] : x.type === "folder" ? [{ ...x, items: place(x.items) }] : [x]));
    items.push(...place(collData(c).items));
    await saveColl(c, items);
  }

  // ---- Drag & drop (pointer-based so it also works with touch: long-press
  // on phones/iPad, plain drag with a mouse). Drop on a folder/collection to
  // move into it; on the upper/lower edge of a row to place before/after.
  type DropPos = "into" | "before" | "after";
  type Over = { collId: string; id: string; pos: DropPos };
  const [dnd, setDnd] = useState<{ label: string; method?: string; x: number; y: number; over: Over | null } | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const suppressClickUntil = useRef(0);
  const dragCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanup.current?.(), []);

  function subtreeIds(n: ApiNode, out = new Set<string>()): Set<string> {
    out.add(n.id);
    if (n.type === "folder") n.items.forEach((x) => subtreeIds(x, out));
    return out;
  }

  function hitTest(x: number, y: number, src: ApiCollectionRec, node: ApiNode, blocked: Set<string>): Over | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-dnd-id]");
    if (!el) return null;
    const collId = el.dataset.dndColl!;
    const id = el.dataset.dndId!;
    const kind = el.dataset.dndKind;
    if (collId === src.id && blocked.has(id)) return null;
    const r = el.getBoundingClientRect();
    const f = (y - r.top) / r.height;
    let pos: DropPos;
    if (kind === "coll") pos = "into";
    else if (kind === "folder") pos = f < 0.25 ? "before" : f > 0.75 ? "after" : "into";
    else pos = f < 0.5 ? "before" : "after";
    if (pos === "into" && collId === src.id && (kind === "coll" ? false : id === node.id)) return null;
    return { collId, id, pos };
  }

  function startDrag(e: React.PointerEvent, c: ApiCollectionRec, n: ApiNode) {
    if (e.button !== 0 || renaming) return;
    if ((e.target as HTMLElement).closest("button, input, select")) return;
    dragCleanup.current?.();
    const touch = e.pointerType !== "mouse";
    const sx = e.clientX;
    const sy = e.clientY;
    const blocked = subtreeIds(n);
    const label = n.name;
    const method = n.type === "request" ? n.draft.method : undefined;
    let active = false;
    let over: Over | null = null;
    let timer = 0;
    const show = (x: number, y: number) => setDnd({ label, method, x, y, over });
    const activate = () => {
      active = true;
      navigator.vibrate?.(10);
      show(sx, sy);
    };
    if (touch) timer = window.setTimeout(activate, 350);
    const autoScroll = (y: number) => {
      const t = treeRef.current;
      if (!t) return;
      const r = t.getBoundingClientRect();
      if (y < r.top + 28) t.scrollTop -= 10;
      else if (y > r.bottom - 28) t.scrollTop += 10;
    };
    const onMove = (ev: PointerEvent) => {
      if (!active) {
        const dist = Math.hypot(ev.clientX - sx, ev.clientY - sy);
        if (touch) {
          if (dist > 8) cleanup(); // the finger is scrolling, not dragging
          return;
        }
        if (dist < 5) return;
        activate();
      }
      ev.preventDefault();
      autoScroll(ev.clientY);
      over = hitTest(ev.clientX, ev.clientY, c, n, blocked);
      show(ev.clientX, ev.clientY);
    };
    // While dragging by touch, stop the list from scrolling under the finger.
    const onTouchMove = (ev: TouchEvent) => {
      if (active) ev.preventDefault();
    };
    const onUp = () => {
      const target = active ? over : null;
      if (active) suppressClickUntil.current = Date.now() + 400;
      cleanup();
      if (target) void moveNode(c, n, target);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      // The pointerup that follows still produces a click; don't let it open/toggle a row.
      if (active) suppressClickUntil.current = Date.now() + 400;
      cleanup();
    };
    function cleanup() {
      window.clearTimeout(timer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKey);
      dragCleanup.current = null;
      setDnd(null);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("keydown", onKey);
    dragCleanup.current = cleanup;
  }

  async function moveNode(src: ApiCollectionRec, node: ApiNode, to: Over) {
    const place = (items: ApiNode[]): ApiNode[] => {
      if (to.pos === "into") return to.id === to.collId ? [...items, node] : insertNode(items, to.id, node);
      const walk = (list: ApiNode[]): ApiNode[] =>
        list.flatMap((x) =>
          x.id === to.id ? (to.pos === "before" ? [node, x] : [x, node]) : x.type === "folder" ? [{ ...x, items: walk(x.items) }] : [x],
        );
      return walk(items);
    };
    const removed = mapTree(collData(src).items, (x) => (x.id === node.id ? null : x));
    if (to.collId === src.id) {
      await saveColl(src, place(removed));
    } else {
      const dst = collections.find((x) => x.id === to.collId);
      if (!dst) return;
      await api.apiCollectionSave({ ...dst, data: { ...collData(dst), items: place(collData(dst).items) }, updated_at: Date.now() });
      await saveColl(src, removed);
    }
    if (to.pos === "into") setOpen((o) => ({ ...o, [to.id]: true }));
  }

  const dropCls = (collId: string, id: string) =>
    dnd?.over && dnd.over.collId === collId && dnd.over.id === id ? " drop-" + dnd.over.pos : "";
  const dndProps = (c: ApiCollectionRec, n: ApiNode | null) => ({
    "data-dnd-coll": c.id,
    "data-dnd-id": n ? n.id : c.id,
    "data-dnd-kind": n ? n.type : "coll",
    ...(n ? { onPointerDown: (e: React.PointerEvent) => startDrag(e, c, n) } : {}),
  });

  const q = filter.trim().toLowerCase();
  const matches = (n: ApiNode): boolean =>
    !q ||
    n.name.toLowerCase().includes(q) ||
    (n.type === "request" && n.draft.url.toLowerCase().includes(q)) ||
    (n.type === "folder" && n.items.some(matches));

  function renderNodes(c: ApiCollectionRec, items: ApiNode[], depth: number) {
    return items.filter(matches).map((n) => {
      const pad = { paddingLeft: 8 + depth * 14 };
      if (n.type === "folder") {
        const isOpen = !!open[n.id] || !!q;
        return (
          <div key={n.id}>
            <div className={"api-tree-row" + dropCls(c.id, n.id)} style={pad} onClick={() => toggle(n.id)} {...dndProps(c, n)}>
              <Icon name={isOpen ? "chevronDown" : "chevronRight"} size={12} />
              <Icon name="folder" size={13} />
              {renaming === n.id ? (
                <RenameInput
                  value={n.name}
                  onDone={(v) => {
                    setRenaming(null);
                    if (v && v !== n.name) void renameNode(c, n.id, v);
                  }}
                />
              ) : (
                <span className="api-tree-name">{maskText(n.name)}</span>
              )}
              <span className="api-tree-acts" onClick={(e) => e.stopPropagation()}>
                <button className="icon" title="New request here" onClick={() => setNewReq({ coll: c, folderId: n.id })}>
                  <Icon name="plus" size={12} />
                </button>
                <button className="icon" title="New folder here" onClick={() => addFolder(c, n.id)}>
                  <Icon name="folder" size={12} />
                </button>
                <button
                  className={"icon" + (n.auth && n.auth.type !== "inherit" ? " on" : "")}
                  title="Auth for requests in this folder"
                  onClick={() => setAuthFor({ coll: c, folderId: n.id, name: `folder "${n.name}"`, auth: n.auth ?? { type: "inherit" } })}
                >
                  <Icon name="lock" size={12} />
                </button>
                {onRunCollection && (
                  <button className="icon" title="Run folder" onClick={() => onRunCollection(c, n.id)}>
                    <Icon name="play" size={12} />
                  </button>
                )}
                <button className="icon" title="Rename" onClick={() => setRenaming(n.id)}>
                  <Icon name="edit" size={12} />
                </button>
                <button className="icon" title="Delete" onClick={() => deleteNode(c, n)}>
                  <Icon name="trash" size={12} />
                </button>
              </span>
            </div>
            {isOpen && renderNodes(c, n.items, depth + 1)}
          </div>
        );
      }
      return (
        <div
          key={n.id}
          className={"api-tree-row req" + (activeId === n.id ? " on" : "") + dropCls(c.id, n.id)}
          style={pad}
          {...dndProps(c, n)}
          onClick={() => onOpen(n)}
          title={redactEndpoint(n.draft.url)}
        >
          <MethodTag m={n.draft.method} />
          {renaming === n.id ? (
            <RenameInput
              value={n.name}
              onDone={(v) => {
                setRenaming(null);
                if (v && v !== n.name) void renameNode(c, n.id, v);
              }}
            />
          ) : (
            <span className="api-tree-name">{maskText(n.name)}</span>
          )}
          <span className="api-tree-acts" onClick={(e) => e.stopPropagation()}>
            <button className="icon" title="Rename" onClick={() => setRenaming(n.id)}>
              <Icon name="edit" size={12} />
            </button>
            <button className="icon" title="Duplicate" onClick={() => duplicate(c, n)}>
              <Icon name="copy" size={12} />
            </button>
            <button className="icon" title="Delete" onClick={() => deleteNode(c, n)}>
              <Icon name="trash" size={12} />
            </button>
          </span>
        </div>
      );
    });
  }

  return (
    <div className="api-side">
      {newReq && (
        <NewRequestModal
          onClose={() => setNewReq(null)}
          onBlank={() => {
            const t = newReq;
            setNewReq(null);
            void addRequest(t.coll, t.folderId);
          }}
          onImport={async (p) => {
            await importInto(newReq.coll, newReq.folderId, p);
            setNewReq(null);
          }}
        />
      )}
      {authFor && (
        <AuthModal
          title={`Auth — ${authFor.name}`}
          auth={authFor.auth}
          allowInherit={!!authFor.folderId}
          collections={collections}
          onClose={() => setAuthFor(null)}
          onSave={saveAuth}
        />
      )}
      <div className="seg api-side-tabs">
        <button className={tab === "collections" ? "on" : ""} onClick={() => setTab("collections")}>
          Collections
        </button>
        <button className={tab === "history" ? "on" : ""} onClick={() => setTab("history")}>
          History
        </button>
      </div>
      {tab === "collections" ? (
        <>
          <div className="api-side-tools">
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter…"
              spellCheck={false}
              autoCapitalize="off"
            />
            {!scoped && (
              <button className="icon" title="New collection" onClick={newCollection}>
                <Icon name="plus" size={14} />
              </button>
            )}
          </div>
          <div
            className={"api-tree" + (dnd ? " dragging" : "")}
            ref={treeRef}
            onClickCapture={(e) => {
              if (Date.now() < suppressClickUntil.current) e.stopPropagation();
            }}
          >
            {dnd && (
              <div className="api-drag-ghost" style={{ left: dnd.x + 12, top: dnd.y + 8 }}>
                {dnd.method ? <MethodTag m={dnd.method} /> : <Icon name="folder" size={12} />}
                <span>{maskText(dnd.label)}</span>
              </div>
            )}
            {collections.length === 0 && (
              <p className="empty">No collections yet. Create one with +, or save the current request (⌘S).</p>
            )}
            {collections.map((c) => {
              const isOpen = (scoped ? open[c.id] !== false : !!open[c.id]) || !!q;
              return (
                <div key={c.id}>
                  <div
                    className={"api-tree-row coll" + dropCls(c.id, c.id)}
                    {...dndProps(c, null)}
                    onClick={() => (scoped ? setOpen((o) => ({ ...o, [c.id]: !isOpen })) : toggle(c.id))}
                  >
                    <Icon name={isOpen ? "chevronDown" : "chevronRight"} size={12} />
                    <Icon name="layers" size={13} />
                    {renaming === c.id ? (
                      <RenameInput
                        value={c.name}
                        onDone={(v) => {
                          setRenaming(null);
                          if (v && v !== c.name)
                            void api.apiCollectionSave({ ...c, name: v, updated_at: Date.now() }).then(onChanged);
                        }}
                      />
                    ) : (
                      <span className="api-tree-name">{maskText(c.name)}</span>
                    )}
                    <span className="api-tree-acts" onClick={(e) => e.stopPropagation()}>
                      <button className="icon" title="New request" onClick={() => setNewReq({ coll: c, folderId: null })}>
                        <Icon name="plus" size={12} />
                      </button>
                      <button className="icon" title="New folder" onClick={() => addFolder(c, null)}>
                        <Icon name="folder" size={12} />
                      </button>
                      <button
                        className={"icon" + (collData(c).auth && collData(c).auth!.type !== "inherit" ? " on" : "")}
                        title="Auth for requests in this collection"
                        onClick={() =>
                          setAuthFor({ coll: c, folderId: null, name: `collection "${c.name}"`, auth: collData(c).auth ?? { type: "none" } })
                        }
                      >
                        <Icon name="lock" size={12} />
                      </button>
                      {onRunCollection && (
                        <button className="icon" title="Run collection" onClick={() => onRunCollection(c, null)}>
                          <Icon name="play" size={12} />
                        </button>
                      )}
                      <button className="icon" title="Rename" onClick={() => setRenaming(c.id)}>
                        <Icon name="edit" size={12} />
                      </button>
                      <button
                        className="icon"
                        title="Delete collection"
                        onClick={async () => {
                          if (await confirm(`Delete collection "${c.name}" and all its requests?`, { kind: "warning" })) {
                            await api.apiCollectionDelete(c.id);
                            await onChanged();
                          }
                        }}
                      >
                        <Icon name="trash" size={12} />
                      </button>
                    </span>
                  </div>
                  {isOpen && renderNodes(c, collData(c).items, 1)}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <div className="api-tree">
          {history.length === 0 && <p className="empty">Requests you send appear here.</p>}
          {history.map((h) => (
            <div key={h.id} className="api-tree-row req hist" onClick={() => onOpenHistory(h)} title={redactEndpoint(h.url)}>
              <MethodTag m={h.method} />
              <span className="api-tree-name">{maskEndpoint(h.url.replace(/^https?:\/\//, ""))}</span>
              {h.status !== null ? (
                <span className={"api-hstatus " + statusClass(h.status)}>{h.status}</span>
              ) : (
                <span className="api-hstatus err">ERR</span>
              )}
            </div>
          ))}
          {history.length > 0 && (
            <button
              className="ghost small api-hclear"
              onClick={() => {
                clearHistory();
                onHistoryCleared();
              }}
            >
              Clear history
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** "+" on a collection/folder: blank request, or import cURL (one or several)
 *  / Postman collection JSON / a single request JSON. */
function NewRequestModal({
  onClose,
  onBlank,
  onImport,
}: {
  onClose: () => void;
  onBlank: () => void;
  onImport: (p: Parsed) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [parsed, setParsed] = useState<Parsed | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  function load(t: string) {
    setText(t);
    if (!t.trim()) {
      setParsed(null);
      setErr("");
      return;
    }
    try {
      const p = parseRequestSource(t);
      setParsed(p);
      setErr("");
    } catch (e) {
      setParsed(null);
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function pick() {
    const f = await openFile({ multiple: false, filters: [{ name: "JSON / cURL", extensions: ["json", "txt", "sh", "curl"] }] });
    if (typeof f !== "string") return;
    try {
      load(await api.readTextFile(f));
    } catch (e) {
      setErr(String(e));
    }
  }

  async function doImport() {
    if (!parsed) return;
    setBusy(true);
    try {
      await onImport(parsed);
    } catch (e) {
      setErr(String(e));
      setBusy(false);
    }
  }

  return (
    <div className="pane-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>New request</h3>
        <div className="form-row">
          <button onClick={onBlank}>
            <Icon name="plus" size={13} /> Blank request
          </button>
          <button className="ghost" onClick={pick}>
            Load file…
          </button>
        </div>
        <textarea
          className="api-conn-paste"
          value={text}
          autoFocus
          onChange={(e) => load(e.target.value)}
          placeholder={
            "…or paste to import:\n\ncurl -X POST https://api.example.com/v1/items -H 'Content-Type: application/json' -d '{\"a\":1}'\n\nSeveral curl commands, a Postman collection JSON, or one request as JSON ({\"method\":\"GET\",\"url\":\"…\"})"
          }
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        {parsed && (
          <div className="api-conn-preview">
            <div>✓ {parsed.summary}</div>
            {parsed.warnings.map((w) => (
              <div key={w} className="warn">
                ⚠ {w}
              </div>
            ))}
          </div>
        )}
        {err && <div className="error">{err}</div>}
        <p className="settings-hint">Secrets found in auth are moved to the Keychain.</p>
        <div className="form-row end">
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button onClick={doImport} disabled={!parsed || busy}>
            Import
          </button>
        </div>
      </div>
    </div>
  );
}

/** cURL / Postman via the connection importer, plus a bare request object. */
function parseRequestSource(text: string): Parsed {
  const t = text.trim();
  if (t.startsWith("{")) {
    try {
      const v = JSON.parse(t) as Record<string, unknown>;
      if (v && typeof v.url === "string" && !("info" in v) && !("item" in v)) {
        const req = (v.draft as Record<string, unknown> | undefined) ?? v;
        const draft = { ...emptyDraft(), ...(req as object), method: String(req.method ?? "GET").toUpperCase() };
        const name = typeof v.name === "string" && v.name ? v.name : `${draft.method} ${String(draft.url)}`.slice(0, 80);
        return {
          items: [{ type: "request", id: newId(), name, draft } as ApiRequestNode],
          warnings: [],
          summary: `1 request (${draft.method})`,
        };
      }
    } catch {
      /* fall through to the general parser for a clear error */
    }
  }
  const p = parseSource(t);
  if (p.env) throw new Error("That's a Postman environment — add it from Environments instead.");
  if (!p.items.length) throw new Error("No requests found");
  const extra: string[] = [];
  if (p.auth && p.auth.type !== "none" && p.auth.type !== "inherit")
    extra.push("The collection's own auth isn't copied — set it on this collection/folder (lock icon) if needed.");
  if (p.vars?.length) extra.push(`${p.vars.length} collection variable(s) not imported — add them to an environment.`);
  return { ...p, warnings: [...p.warnings, ...extra] };
}
