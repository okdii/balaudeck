// Folder sync dialog: pick a direction, compare the local and remote folders,
// review the planned changes (each row can be unticked), then run them.

import { useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Icon, Spinner } from "./Icon";
import { maskText } from "./privacy";
import { plan, runPlan, scan, type FileInfo, type RunProgress, type SyncAction, type SyncMode } from "./folderSync";

const EXCLUDE_KEY = "balaudeck.sync.exclude";
const DEFAULT_EXCLUDE = ".DS_Store, Thumbs.db, .git, node_modules, *.bd-sync";

const KIND_LABEL: Record<SyncAction["kind"], string> = {
  upload: "Upload",
  download: "Download",
  "mkdir-remote": "Create on server",
  "mkdir-local": "Create locally",
  "delete-remote": "Delete on server",
  "delete-local": "Delete locally",
  conflict: "Skip (conflict)",
};

const pad2 = (n: number) => String(n).padStart(2, "0");
function fmtDate(f?: FileInfo): string {
  if (!f || f.isDir || !f.mtime) return "";
  const d = new Date(f.mtime * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtSize(f?: FileInfo): string {
  if (!f || f.isDir) return "";
  const n = f.size;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

export function FolderSyncModal({
  sessionId,
  isFtp,
  localPath,
  localRoot,
  remotePath,
  canPickFolder,
  onLocalPath,
  onClose,
  onDone,
}: {
  sessionId: string;
  isFtp: boolean;
  localPath: string;
  /** Shown as "~" in the path. */
  localRoot?: string;
  remotePath: string;
  canPickFolder: boolean;
  onLocalPath: (p: string) => void;
  onClose: () => void;
  /** Refresh both panes after a run. */
  onDone: () => void;
}) {
  const [mode, setMode] = useState<SyncMode>("up");
  const [mirror, setMirror] = useState(false);
  const [exclude, setExclude] = useState(() => {
    try {
      return localStorage.getItem(EXCLUDE_KEY) ?? DEFAULT_EXCLUDE;
    } catch {
      return DEFAULT_EXCLUDE;
    }
  });
  const [scanning, setScanning] = useState<number | null>(null);
  const [acts, setActs] = useState<SyncAction[] | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<RunProgress | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const nameMismatch = baseName(localPath) !== baseName(remotePath);
  const signal = useRef({ cancelled: false });

  const actKey = (a: SyncAction) => `${a.kind}:${a.rel}`;
  const chosen = useMemo(() => (acts ?? []).filter((a) => a.kind !== "conflict" && !off.has(actKey(a))), [acts, off]);
  const counts = useMemo(() => {
    const c: Partial<Record<SyncAction["kind"], number>> = {};
    for (const a of chosen) c[a.kind] = (c[a.kind] ?? 0) + 1;
    return c;
  }, [chosen]);
  const deletes = (counts["delete-local"] ?? 0) + (counts["delete-remote"] ?? 0);

  function changed() {
    setActs(null);
    setProgress(null);
  }

  async function compare() {
    setError("");
    setActs(null);
    setProgress(null);
    setOff(new Set());
    try {
      localStorage.setItem(EXCLUDE_KEY, exclude);
    } catch {
      /* per-device convenience only */
    }
    signal.current = { cancelled: false };
    setScanning(0);
    try {
      const { local, remote } = await scan(sessionId, localPath, remotePath, exclude, setScanning, signal.current);
      // FTP LIST times can be minute-precision and in server-local time.
      setActs(plan(local, remote, { mode, mirrorDelete: mode !== "both" && mirror, tolerance: isFtp ? 60 : 2 }));
    } catch (e) {
      setError(String(e));
    } finally {
      setScanning(null);
    }
  }

  async function run() {
    if (chosen.length === 0) return;
    signal.current = { cancelled: false };
    setRunning(true);
    setError("");
    try {
      const p = await runPlan(sessionId, localPath, remotePath, chosen, setProgress, signal.current);
      setProgress(p);
      onDone();
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(false);
    }
  }

  async function chooseLocal() {
    const d = await open({ directory: true, defaultPath: localPath });
    if (d && !Array.isArray(d)) {
      onLocalPath(d);
      changed();
    }
  }

  const finished = progress && !running && progress.done >= progress.total;

  return (
    <div className="modal-backdrop" onClick={() => !running && onClose()}>
      <div className="modal fsync-modal" onClick={(e) => e.stopPropagation()}>
        <h3>
          <Icon name="arrowUpDown" size={16} /> Sync folder
        </h3>
        <div className="sync-ends">
          <div>
            <span className="sync-end-label">This device</span>
            <code title={localPath}>
              {maskText(localRoot && localPath.startsWith(localRoot) ? "~" + localPath.slice(localRoot.length) : localPath)}
            </code>
            {canPickFolder && (
              <button className="ghost small" onClick={chooseLocal} disabled={running || scanning !== null}>
                Change…
              </button>
            )}
          </div>
          <div>
            <span className="sync-end-label">Server</span>
            <code title={remotePath}>{maskText(remotePath)}</code>
          </div>
        </div>
        <div className="sync-modes" role="radiogroup" aria-label="Direction">
          {(
            [
              ["up", "Upload", "local → server"],
              ["down", "Download", "server → local"],
              ["both", "Both ways", "newer file wins"],
            ] as const
          ).map(([v, t, d]) => (
            <label key={v} className={"sync-mode" + (mode === v ? " on" : "")}>
              <input
                type="radio"
                name="sync-mode"
                checked={mode === v}
                disabled={running}
                onChange={() => {
                  setMode(v);
                  changed();
                }}
              />
              <b>{t}</b>
              <span>{d}</span>
            </label>
          ))}
        </div>
        {mode !== "both" && (
          <label className="check-row">
            <input
              type="checkbox"
              checked={mirror}
              disabled={running}
              onChange={(e) => {
                setMirror(e.target.checked);
                changed();
              }}
            />
            Mirror — delete files {mode === "up" ? "on the server" : "on this device"} that aren't in the source
          </label>
        )}
        {nameMismatch && (
          <div className="sync-warn">
            The folders have different names ({maskText(baseName(localPath))} vs {maskText(baseName(remotePath))}) — check
            they are the same project{mode !== "both" && mirror ? ", Mirror will delete what the other side lacks" : ""}.
          </div>
        )}
        <label className="sync-exclude">
          Skip names
          <input
            value={exclude}
            disabled={running}
            onChange={(e) => {
              setExclude(e.target.value);
              changed();
            }}
            placeholder="comma separated, * and ? allowed"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        {error && <pre className="error">{error}</pre>}

        {scanning !== null && (
          <div className="mongo-meta">
            <Spinner size={13} /> Comparing… {scanning} items scanned{" "}
            <button className="ghost small" onClick={() => (signal.current.cancelled = true)}>
              Cancel
            </button>
          </div>
        )}

        {acts && (
          <>
            <div className="sync-summary">
              {acts.length === 0 ? (
                <span>✓ Already in sync — nothing to do.</span>
              ) : (
                <>
                  {Object.entries(counts).map(([k, n]) => (
                    <span key={k} className={"sync-chip " + k}>
                      {KIND_LABEL[k as SyncAction["kind"]]}: {n}
                    </span>
                  ))}
                  {acts.some((a) => a.kind === "conflict") && (
                    <span className="sync-chip conflict">
                      Conflicts: {acts.filter((a) => a.kind === "conflict").length}
                    </span>
                  )}
                </>
              )}
            </div>
            {acts.length > 0 && (
              <div className="grid-wrap sync-list">
                <table className="grid">
                  <thead>
                    <tr>
                      <th className="sync-sel">
                        <input
                          type="checkbox"
                          checked={off.size === 0}
                          disabled={running}
                          onChange={() =>
                            setOff(off.size === 0 ? new Set(acts.filter((a) => a.kind !== "conflict").map(actKey)) : new Set())
                          }
                        />
                      </th>
                      <th>Action</th>
                      <th>Path</th>
                      <th className="sync-sizes">Local</th>
                      <th className="sync-sizes">Server</th>
                    </tr>
                  </thead>
                  <tbody>
                    {acts.map((a) => (
                      <tr key={actKey(a)} className={a.kind === "conflict" || off.has(actKey(a)) ? "sync-off" : undefined}>
                        <td className="sync-sel">
                          {a.kind !== "conflict" && (
                            <input
                              type="checkbox"
                              checked={!off.has(actKey(a))}
                              disabled={running}
                              onChange={() =>
                                setOff((s) => {
                                  const n = new Set(s);
                                  if (n.has(actKey(a))) n.delete(actKey(a));
                                  else n.add(actKey(a));
                                  return n;
                                })
                              }
                            />
                          )}
                        </td>
                        <td className={"sync-kind " + a.kind} title={a.note}>
                          {KIND_LABEL[a.kind]}
                        </td>
                        <td className="sync-path">
                          {maskText(a.rel)}
                          {a.isDir ? "/" : ""}
                          {a.note && <div className="sync-note">{a.note}</div>}
                        </td>
                        <td className="date-cell sync-sizes">
                          {fmtSize(a.local)} {fmtDate(a.local)}
                        </td>
                        <td className="date-cell sync-sizes">
                          {fmtSize(a.remote)} {fmtDate(a.remote)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        {progress && (
          <div className="mongo-meta">
            {running && <Spinner size={13} />} {progress.done} / {progress.total} done
            {progress.failed.length > 0 && `, ${progress.failed.length} failed`}
            {finished && progress.failed.length === 0 && " — ✓ sync complete"}
          </div>
        )}
        {progress && progress.failed.length > 0 && (
          <pre className="error">{progress.failed.slice(0, 8).join("\n") + (progress.failed.length > 8 ? `\n… +${progress.failed.length - 8} more` : "")}</pre>
        )}

        <div className="form-row end">
          {running ? (
            <button className="ghost" onClick={() => (signal.current.cancelled = true)}>
              Stop after current files
            </button>
          ) : (
            <button className="ghost" onClick={onClose}>
              Close
            </button>
          )}
          <button className="ghost" onClick={compare} disabled={running || scanning !== null}>
            <Icon name="refresh" size={14} /> {acts ? "Compare again" : "Compare"}
          </button>
          {acts && acts.length > 0 && !finished && (
            <button className={deletes > 0 ? "danger-btn" : undefined} onClick={run} disabled={running || chosen.length === 0}>
              <Icon name="play" size={14} /> Sync {chosen.length} item{chosen.length === 1 ? "" : "s"}
              {deletes > 0 && ` (${deletes} delete${deletes === 1 ? "" : "s"})`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
