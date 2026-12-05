// Folder sync between a local folder and a remote (SFTP/FTP) folder.
//
// 1. walk both trees (remote through the panel's sftpList, so FTP works too),
// 2. plan(): compare by relative path — size + modified time — into actions,
// 3. runPlan(): create folders, copy files (each a transfer-queue row), stamp
//    every copy with its source's modified time so the next compare sees the
//    pair as equal, then delete extras when mirroring.
//
// Copies never overwrite in place: the existing transfers resume a partial
// destination by size, which would corrupt a changed file of a different
// length, so each file goes to a temporary name first and is then swapped in.

import { api } from "./api";
import { newJobId } from "./transfers";
import type { SftpEntry } from "./types";

export type SyncMode = "up" | "down" | "both";

export interface FileInfo {
  rel: string;
  isDir: boolean;
  size: number;
  mtime: number;
}

export type ActionKind = "upload" | "download" | "mkdir-remote" | "mkdir-local" | "delete-remote" | "delete-local" | "conflict";

export interface SyncAction {
  kind: ActionKind;
  rel: string;
  isDir: boolean;
  local?: FileInfo;
  remote?: FileInfo;
  /** Why (for conflicts and the review table). */
  note?: string;
}

export interface SyncOptions {
  mode: SyncMode;
  /** One-way only: delete what exists on the target but not the source. */
  mirrorDelete: boolean;
  /** Seconds of clock slop under which two times count as equal. */
  tolerance: number;
}

const MAX_ENTRIES = 50_000;

/** Exclude patterns: plain names ("node_modules") or simple globs ("*.log"). */
export function excludeMatcher(spec: string): (name: string) => boolean {
  const pats = spec
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$"));
  return (name) => pats.some((re) => re.test(name));
}

const join = (dir: string, name: string, sep = "/") =>
  dir === "/" && sep === "/" ? `/${name}` : `${dir.replace(/[\\/]+$/, "")}${sep}${name}`;

/** Path separator of a local folder path (Windows paths keep backslashes). */
export const localSep = (dir: string) => (dir.includes("\\") && !dir.includes("/") ? "\\" : "/");

/** Walk a tree breadth-first with a few listings in flight at once. */
async function walk(
  root: string,
  list: (dir: string) => Promise<SftpEntry[]>,
  sep: string,
  excluded: (name: string) => boolean,
  onProgress?: (n: number) => void,
  signal?: { cancelled: boolean },
): Promise<Map<string, FileInfo>> {
  const out = new Map<string, FileInfo>();
  let queue: string[] = [""];
  while (queue.length > 0) {
    if (signal?.cancelled) throw new Error("Cancelled");
    const batch = queue.splice(0, 4);
    const lists = await Promise.all(
      batch.map(async (rel) => ({ rel, entries: await list(rel ? join(root, rel.split("/").join(sep), sep) : root) })),
    );
    for (const { rel, entries } of lists) {
      for (const e of entries) {
        if (e.name === "." || e.name === ".." || excluded(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        out.set(r, { rel: r, isDir: e.is_dir, size: e.is_dir ? 0 : e.size, mtime: e.mtime });
        if (e.is_dir && r.split("/").length < 64) queue.push(r);
      }
    }
    if (out.size > MAX_ENTRIES) throw new Error(`More than ${MAX_ENTRIES} entries — pick a smaller folder.`);
    onProgress?.(out.size);
  }
  return out;
}

export async function scan(
  sessionId: string,
  localRoot: string,
  remoteRoot: string,
  exclude: string,
  onProgress?: (n: number) => void,
  signal?: { cancelled: boolean },
): Promise<{ local: Map<string, FileInfo>; remote: Map<string, FileInfo> }> {
  const excluded = excludeMatcher(exclude);
  let ln = 0;
  let rn = 0;
  const [local, remote] = await Promise.all([
    walk(localRoot, api.localList, localSep(localRoot), excluded, (n) => onProgress?.((ln = n) + rn), signal),
    walk(remoteRoot, (d) => api.sftpList(sessionId, d), "/", excluded, (n) => onProgress?.(ln + (rn = n)), signal),
  ]);
  return { local, remote };
}

/** Compare two scanned trees into the actions that make the target match. */
export function plan(local: Map<string, FileInfo>, remote: Map<string, FileInfo>, o: SyncOptions): SyncAction[] {
  const acts: SyncAction[] = [];
  const up = o.mode === "up" || o.mode === "both";
  const down = o.mode === "down" || o.mode === "both";
  // A folder being deleted takes its contents with it — don't list them too.
  const deletedDirs: string[] = [];
  const underDeleted = (rel: string) => deletedDirs.some((d) => rel.startsWith(d + "/"));
  const rels = [...new Set([...local.keys(), ...remote.keys()])].sort();
  for (const rel of rels) {
    if (underDeleted(rel)) continue;
    const l = local.get(rel);
    const r = remote.get(rel);
    if (l && r) {
      if (l.isDir !== r.isDir) {
        acts.push({ kind: "conflict", rel, isDir: l.isDir, local: l, remote: r, note: "a file on one side, a folder on the other" });
        if (l.isDir) deletedDirs.push(rel);
        else if (r.isDir) deletedDirs.push(rel);
        continue;
      }
      if (l.isDir) continue;
      const sameSize = l.size === r.size;
      const dt = l.mtime - r.mtime;
      const lNewer = dt > o.tolerance;
      const rNewer = dt < -o.tolerance;
      if (sameSize && !lNewer && !rNewer) continue;
      if (o.mode === "up") {
        // Only copy what changed on the source: a newer or resized file. A
        // target that's merely newer with the same size (a server that
        // couldn't take our time stamp) is left alone.
        if (lNewer || !sameSize) acts.push({ kind: "upload", rel, isDir: false, local: l, remote: r });
      } else if (o.mode === "down") {
        if (rNewer || !sameSize) acts.push({ kind: "download", rel, isDir: false, local: l, remote: r });
      } else if (lNewer) {
        acts.push({ kind: "upload", rel, isDir: false, local: l, remote: r });
      } else if (rNewer) {
        acts.push({ kind: "download", rel, isDir: false, local: l, remote: r });
      } else {
        acts.push({ kind: "conflict", rel, isDir: false, local: l, remote: r, note: "same time, different size" });
      }
    } else if (l) {
      if (up) acts.push({ kind: l.isDir ? "mkdir-remote" : "upload", rel, isDir: l.isDir, local: l });
      else if (o.mirrorDelete) {
        acts.push({ kind: "delete-local", rel, isDir: l.isDir, local: l });
        if (l.isDir) deletedDirs.push(rel);
      }
    } else if (r) {
      if (down) acts.push({ kind: r.isDir ? "mkdir-local" : "download", rel, isDir: r.isDir, remote: r });
      else if (o.mirrorDelete) {
        acts.push({ kind: "delete-remote", rel, isDir: r.isDir, remote: r });
        if (r.isDir) deletedDirs.push(rel);
      }
    }
  }
  return acts;
}

export interface RunProgress {
  done: number;
  total: number;
  failed: string[];
}

/** Apply the chosen actions. Folders first (shallowest first), then copies a
 *  few at a time, then deletions (deepest first). Failures are collected and
 *  reported; the rest of the plan still runs. */
export async function runPlan(
  sessionId: string,
  localRoot: string,
  remoteRoot: string,
  acts: SyncAction[],
  onProgress: (p: RunProgress) => void,
  signal: { cancelled: boolean },
): Promise<RunProgress> {
  const sep = localSep(localRoot);
  const lp = (rel: string) => join(localRoot, rel.split("/").join(sep), sep);
  const rp = (rel: string) => join(remoteRoot, rel);
  const work = acts.filter((a) => a.kind !== "conflict");
  const p: RunProgress = { done: 0, total: work.length, failed: [] };
  const step = async (a: SyncAction, f: () => Promise<void>) => {
    if (signal.cancelled) return;
    try {
      await f();
    } catch (e) {
      p.failed.push(`${a.rel}: ${String(e)}`);
    }
    p.done++;
    onProgress({ ...p, failed: p.failed.slice() });
  };
  const depth = (a: SyncAction) => a.rel.split("/").length;

  const dirs = work.filter((a) => a.kind === "mkdir-remote" || a.kind === "mkdir-local").sort((a, b) => depth(a) - depth(b));
  for (const a of dirs)
    await step(a, () => (a.kind === "mkdir-remote" ? api.sftpMkdir(sessionId, rp(a.rel)) : api.localMkdir(lp(a.rel))));

  const parentOf = (rel: string) => rel.split("/").slice(0, -1).join("/");
  const tmpName = (rel: string) => {
    const parts = rel.split("/");
    const name = parts.pop()!;
    return [...parts, `.${name}.bd-sync`].join("/");
  };
  const copy = async (a: SyncAction) => {
    if (a.kind === "upload") {
      const src = a.local!;
      const tmp = rp(tmpName(a.rel));
      await api.sftpRemove(sessionId, tmp, false).catch(() => {});
      await api.sftpUpload(sessionId, lp(a.rel), tmp, newJobId());
      if (a.remote) await api.sftpRemove(sessionId, rp(a.rel), false);
      await api.sftpRename(sessionId, tmp, rp(a.rel));
      // Best effort: a server that refuses time stamps still got the file.
      await api.sftpSetMtime(sessionId, rp(a.rel), src.mtime).catch(() => {});
    } else {
      const src = a.remote!;
      const tmp = lp(tmpName(a.rel));
      if (parentOf(a.rel)) await api.localMkdir(lp(parentOf(a.rel))).catch(() => {});
      await api.localRemove(tmp, false).catch(() => {});
      await api.sftpDownload(sessionId, rp(a.rel), tmp, newJobId());
      await api.localRename(tmp, lp(a.rel));
      await api.localSetMtime(lp(a.rel), src.mtime).catch(() => {});
    }
  };
  const copies = work.filter((a) => a.kind === "upload" || a.kind === "download");
  let next = 0;
  const lane = async () => {
    while (next < copies.length && !signal.cancelled) {
      const a = copies[next++];
      await step(a, () => copy(a));
    }
  };
  await Promise.all([lane(), lane(), lane()]);

  const dels = work.filter((a) => a.kind === "delete-remote" || a.kind === "delete-local").sort((a, b) => depth(b) - depth(a));
  for (const a of dels)
    await step(a, () =>
      a.kind === "delete-remote" ? api.sftpRemove(sessionId, rp(a.rel), a.isDir) : api.localRemove(lp(a.rel), a.isDir),
    );
  return p;
}
