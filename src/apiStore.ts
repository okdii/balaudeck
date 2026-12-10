// HTTP API collections (folder/request tree), request history, and a small
// JSONPath reader for "Extract" rules.

import type { ApiCollectionRec } from "./types";
import { stripSecrets, type ApiAuth, type ApiDraft } from "./apiClient";

export interface ApiFolderNode {
  type: "folder";
  id: string;
  name: string;
  items: ApiNode[];
  /** Auth inherited by requests inside (absent = inherit from parent). */
  auth?: ApiAuth;
}
export interface ApiRequestNode {
  type: "request";
  id: string;
  name: string;
  draft: ApiDraft;
}
export type ApiNode = ApiFolderNode | ApiRequestNode;

/** A collection's network settings. `keyPem` is a keychain reference
 *  (`{{$kc:<collection id>:tls_key}}`) once saved. */
export interface NetCfg {
  proxy?: string;
  caPem?: string;
  certPem?: string;
  keyPem?: string;
}

export interface CollectionData {
  items: ApiNode[];
  auth?: ApiAuth;
  net?: NetCfg;
  /** DB connection to check results in ("Check in DB"). */
  dbProfileId?: string | null;
  /** SQL opened there; {{vars}} and {{res.$.path}} filled from the response. */
  dbQuery?: string;
}

export function collData(c: ApiCollectionRec): CollectionData {
  const d = c.data as CollectionData | null;
  return d && Array.isArray(d.items) ? d : { items: [] };
}

export const newId = () => crypto.randomUUID();

/** Saved request + where it lives. */
export function findRequest(
  colls: ApiCollectionRec[],
  requestId: string,
): { coll: ApiCollectionRec; node: ApiRequestNode; path: string[] } | null {
  const walk = (items: ApiNode[], path: string[]): { node: ApiRequestNode; path: string[] } | null => {
    for (const n of items) {
      if (n.type === "request" && n.id === requestId) return { node: n, path };
      if (n.type === "folder") {
        const hit = walk(n.items, [...path, n.name]);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (const coll of colls) {
    const hit = walk(collData(coll).items, []);
    if (hit) return { coll, ...hit };
  }
  return null;
}

/** Deep map over a tree: `fn` may replace a node (return it) or drop it (null). */
export function mapTree(items: ApiNode[], fn: (n: ApiNode) => ApiNode | null): ApiNode[] {
  const out: ApiNode[] = [];
  for (const n of items) {
    const m = fn(n);
    if (!m) continue;
    out.push(m.type === "folder" ? { ...m, items: mapTree(m.items, fn) } : m);
  }
  return out;
}

/** Insert `node` into folder `folderId` (null = collection root). */
export function insertNode(items: ApiNode[], folderId: string | null, node: ApiNode): ApiNode[] {
  if (!folderId) return [...items, node];
  return mapTree(items, (n) => (n.type === "folder" && n.id === folderId ? { ...n, items: [...n.items, node] } : n));
}

/** Every folder in a collection, depth-first, with its depth (for pickers). */
export function folderList(items: ApiNode[], depth = 0): { id: string; name: string; depth: number }[] {
  return items.flatMap((n) =>
    n.type === "folder" ? [{ id: n.id, name: n.name, depth }, ...folderList(n.items, depth + 1)] : [],
  );
}

// ---- History ---------------------------------------------------------------

export interface HistoryEntry {
  id: string;
  at: number;
  method: string;
  url: string;
  status: number | null;
  ms: number | null;
  draft: ApiDraft;
}

const HISTORY_KEY = "balaudeck.api.history";
const HISTORY_MAX = 100;

export function loadHistory(): HistoryEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function pushHistory(e: Omit<HistoryEntry, "id" | "at" | "draft"> & { draft: ApiDraft }): HistoryEntry[] {
  const entry: HistoryEntry = { ...e, id: newId(), at: Date.now(), draft: stripSecrets(e.draft) };
  const next = [entry, ...loadHistory()].slice(0, HISTORY_MAX);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    /* quota — history is best-effort */
  }
  return next;
}

export function clearHistory() {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    /* ignore */
  }
}

// ---- JSONPath (subset) -----------------------------------------------------

/** Read `$.a.b[0]['c d'].e` (leading `$` optional) from a parsed JSON value.
 *  Returns undefined when any step is missing. */
export function jsonPath(root: unknown, path: string): unknown {
  let p = path.trim();
  if (p.startsWith("$")) p = p.slice(1);
  const steps: (string | number)[] = [];
  const re = /\.([^.[\]]+)|\[(\d+)\]|\[\s*['"]([^'"]*)['"]\s*\]|^([^.[\]]+)/g;
  let m: RegExpExecArray | null;
  let consumed = 0;
  while ((m = re.exec(p))) {
    if (m.index !== consumed) return undefined;
    consumed = re.lastIndex;
    if (m[1] !== undefined) steps.push(m[1]);
    else if (m[2] !== undefined) steps.push(Number(m[2]));
    else if (m[3] !== undefined) steps.push(m[3]);
    else if (m[4] !== undefined) steps.push(m[4]);
  }
  if (consumed !== p.length) return undefined;
  let cur: unknown = root;
  for (const s of steps) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[s];
    if (cur === undefined) return undefined;
  }
  return cur;
}

/** Value for an extract rule: `header:Name` reads a response header, anything
 *  else is a JSONPath into the JSON body. Objects are re-serialised. */
export function extractValue(
  source: string,
  body: string | null,
  headers: [string, string][],
): string | undefined {
  const s = source.trim();
  if (/^header:/i.test(s)) {
    const name = s.slice(7).trim().toLowerCase();
    return headers.find(([k]) => k.toLowerCase() === name)?.[1];
  }
  if (body === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const v = jsonPath(parsed, s);
  if (v === undefined) return undefined;
  return typeof v === "string" ? v : JSON.stringify(v);
}

/** The auth a saved request inherits: nearest folder, then the collection.
 *  Returns null when nothing up the chain sets one. */
export function inheritedAuth(
  colls: ApiCollectionRec[],
  requestId: string | undefined,
): { auth: ApiAuth; from: string } | null {
  if (!requestId) return null;
  for (const coll of colls) {
    const data = collData(coll);
    const chain: { auth?: ApiAuth; name: string }[] = [{ auth: data.auth, name: `collection "${coll.name}"` }];
    const walk = (items: ApiNode[]): boolean => {
      for (const n of items) {
        if (n.type === "request" && n.id === requestId) return true;
        if (n.type === "folder") {
          chain.push({ auth: n.auth, name: `folder "${n.name}"` });
          if (walk(n.items)) return true;
          chain.pop();
        }
      }
      return false;
    };
    if (!walk(data.items)) continue;
    for (let i = chain.length - 1; i >= 0; i--) {
      const a = chain[i].auth;
      if (a && a.type !== "inherit") return { auth: a, from: chain[i].name };
    }
    return null;
  }
  return null;
}
