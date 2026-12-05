// The local half of the file panel's dual-pane view: browse this device's
// folders and push files/folders into the remote pane's current folder.
// Downloads from the remote pane land in this pane's folder (SftpPanel wires
// that), so the two panes behave like a classic two-sided file manager.

import { useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { Icon } from "./Icon";
import { AskModal, type AskOptions } from "./AskModal";
import { maskText } from "./privacy";
import { newJobId } from "./transfers";
import { localSep } from "./folderSync";
import type { SftpEntry } from "./types";

const rjoin = (dir: string, name: string) => (dir === "/" ? `/${name}` : `${dir.replace(/\/$/, "")}/${name}`);
export const ljoin = (dir: string, name: string) => {
  const sep = localSep(dir);
  return `${dir.replace(/[\\/]+$/, "")}${sep}${name}`;
};
function lparent(dir: string): string {
  const sep = localSep(dir);
  const parts = dir.replace(/[\\/]+$/, "").split(sep);
  if (parts.length <= 1) return dir;
  parts.pop();
  const p = parts.join(sep);
  if (p === "") return "/";
  return /^[A-Za-z]:$/.test(p) ? p + "\\" : p;
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
const pad2 = (n: number) => String(n).padStart(2, "0");
function fmtDate(sec?: number | null): string {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function LocalFiles({
  path,
  onPath,
  rev,
  sessionId,
  remotePath,
  remoteEntries,
  onRemoteChanged,
  canPickFolder,
  root,
  lockRoot,
}: {
  path: string;
  onPath: (p: string) => void;
  /** Bumped by the parent after something landed here (a download). */
  rev: number;
  sessionId: string;
  remotePath: string;
  remoteEntries: SftpEntry[];
  onRemoteChanged: () => void;
  /** False on iOS: a folder picked in Files can't be listed. */
  canPickFolder: boolean;
  /** Shown as "~" and, when `lockRoot`, not left via Up (the iOS sandbox). */
  root: string;
  lockRoot?: boolean;
}) {
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [ask, setAsk] = useState<AskOptions | null>(null);
  const gen = useRef(0);

  async function load(p: string) {
    const g = ++gen.current;
    setError("");
    try {
      const list = await api.localList(p);
      if (g !== gen.current) return;
      setEntries(list);
      setSelected(new Set());
    } catch (e) {
      if (g === gen.current) setError(String(e));
    }
  }
  useEffect(() => {
    if (path) void load(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, rev]);

  const view = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries.slice();
    return list.sort((a, b) => (a.is_dir !== b.is_dir ? (a.is_dir ? -1 : 1) : a.name.localeCompare(b.name)));
  }, [entries, filter]);

  function go(p: string) {
    setFilter("");
    onPath(p);
  }

  async function chooseFolder() {
    const d = await open({ directory: true });
    if (d && !Array.isArray(d)) go(d);
  }

  /** Copy local entries into the remote pane's folder (one queue row each). */
  function uploadEntries(list: SftpEntry[]) {
    if (list.length === 0) return;
    const sid = sessionId;
    const dir = remotePath;
    const from = path;
    const run = (replace: boolean) => {
      const jobs = list.map(async (e) => {
        const local = ljoin(from, e.name);
        if (e.is_dir) return api.sftpUploadDir(sid, local, dir, newJobId());
        const remote = rjoin(dir, e.name);
        // The transfer resumes/skips by size, so clear a file being replaced.
        if (replace && remoteEntries.some((r) => !r.is_dir && r.name === e.name))
          await api.sftpRemove(sid, remote, false).catch(() => {});
        return api.sftpUpload(sid, local, remote, newJobId());
      });
      void Promise.allSettled(jobs).then((rs) => {
        const bad = rs.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
        if (bad) setError(String(bad.reason));
        onRemoteChanged();
      });
      setSelected(new Set());
    };
    const clashes = list.filter((e) => remoteEntries.some((r) => r.name === e.name));
    if (clashes.length > 0) {
      setAsk({
        title: "Replace on server",
        label:
          clashes.length === 1
            ? `"${clashes[0].name}" already exists in ${remotePath}. Replace / merge it? This cannot be undone.`
            : `${clashes.length} items already exist in ${remotePath}. Replace / merge them? This cannot be undone.`,
        confirmText: "Upload",
        danger: true,
        run: () => run(true),
      });
    } else run(false);
  }

  function mkdir() {
    setAsk({
      title: "New local folder",
      initial: "",
      confirmText: "Create",
      run: async (name) => {
        if (!name.trim()) return;
        try {
          await api.localMkdir(ljoin(path, name.trim()));
          await load(path);
        } catch (e) {
          return String(e);
        }
      },
    });
  }

  function rename(e: SftpEntry) {
    setAsk({
      title: "Rename",
      initial: e.name,
      confirmText: "Rename",
      run: async (name) => {
        if (!name.trim() || name === e.name) return;
        try {
          await api.localRename(ljoin(path, e.name), ljoin(path, name.trim()));
          await load(path);
        } catch (err) {
          return String(err);
        }
      },
    });
  }

  function remove(e: SftpEntry) {
    setAsk({
      title: e.is_dir ? `Delete local folder ${e.name}?` : `Delete ${e.name}?`,
      label: e.is_dir
        ? "The folder and everything inside it will be deleted from this device. This cannot be undone."
        : "The file will be deleted from this device. This cannot be undone.",
      confirmText: "Delete",
      danger: true,
      run: async () => {
        try {
          await api.localRemove(ljoin(path, e.name), e.is_dir);
          await load(path);
        } catch (err) {
          setError(String(err));
        }
      },
    });
  }

  const toggle = (name: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(name)) n.delete(name);
      else n.add(name);
      return n;
    });
  const allSel = view.length > 0 && view.every((e) => selected.has(e.name));

  return (
    <div className="dual-side dual-local">
      <div className="dual-head">
        <Icon name="terminal" size={13} /> This device
      </div>
      <div className="form-row">
        <button
          className="ghost"
          onClick={() => go(lparent(path))}
          title="Up"
          disabled={lockRoot && path.replace(/[\\/]+$/, "") === root.replace(/[\\/]+$/, "")}
        >
          <Icon name="folderUp" size={14} />
        </button>
        <code className="path" title={path}>
          {maskText(root && path.startsWith(root) ? "~" + path.slice(root.length) : path)}
        </code>
        <button className="ghost" onClick={() => load(path)} title="Refresh">
          <Icon name="refresh" size={14} />
        </button>
        {canPickFolder && (
          <button className="ghost" onClick={chooseFolder} title="Choose a folder">
            <Icon name="folder" size={14} /> Choose…
          </button>
        )}
        <button className="ghost" onClick={mkdir} title="New folder">
          <Icon name="plus" size={14} />
        </button>
      </div>
      {error && <pre className="error">{error}</pre>}
      <div className="form-row sftp-filterbar">
        <input
          className="sftp-filter"
          type="search"
          placeholder="Filter by name"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        {selected.size > 0 && (
          <button onClick={() => uploadEntries(entries.filter((e) => selected.has(e.name)))}>
            <Icon name="upload" size={14} /> Upload {selected.size} →
          </button>
        )}
      </div>
      <div className="grid-wrap sftp-wrap">
        <table className="grid sftp">
          <thead>
            <tr>
              <th className="sel-col">
                <input
                  type="checkbox"
                  title="Select all"
                  checked={allSel}
                  onChange={() => setSelected(allSel ? new Set() : new Set(view.map((e) => e.name)))}
                />
              </th>
              <th>Name</th>
              <th>Size</th>
              <th className="date-col">Modified</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {view.length === 0 && (
              <tr>
                <td colSpan={5} className="sftp-empty">
                  {filter.trim() ? `No names match “${filter.trim()}”` : "Empty folder"}
                </td>
              </tr>
            )}
            {view.map((e) => (
              <tr key={e.name} className={selected.has(e.name) ? "row-sel" : undefined}>
                <td className="sel-cell">
                  <input type="checkbox" checked={selected.has(e.name)} onChange={() => toggle(e.name)} />
                </td>
                <td
                  className={"name-cell" + (e.is_dir ? " clickable" : "")}
                  onClick={() => e.is_dir && go(ljoin(path, e.name))}
                >
                  <Icon name={e.is_dir ? "folder" : "table"} size={14} className="file-glyph" />
                  {maskText(e.name)}
                </td>
                <td>{e.is_dir ? "" : fmtSize(e.size)}</td>
                <td className="date-cell">{fmtDate(e.mtime)}</td>
                <td className="row-actions">
                  <button className="icon" title={`Upload to ${remotePath}`} onClick={() => uploadEntries([e])}>
                    <Icon name="upload" size={14} />
                  </button>
                  <button className="icon" title="Rename" onClick={() => rename(e)}>
                    <Icon name="edit" size={14} />
                  </button>
                  <button className="icon" title="Delete" onClick={() => remove(e)}>
                    <Icon name="trash" size={14} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {ask && <AskModal ask={ask} onClose={() => setAsk(null)} />}
    </div>
  );
}
