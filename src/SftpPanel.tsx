import { useEffect, useMemo, useRef, useState } from "react";
import type { StoreAiCtx } from "./ai/tools/stores";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { useFileDrop, stageDrop, cleanupStage, fmtBytes, type DropTree } from "./dropUpload";
import { resolveJump, type S3Preview, type SftpEntry, type SftpProfile, type SshProfile } from "./types";
import { AuthFields, type AuthValue, emptyAuth } from "./AuthFields";
import { Icon, Spinner } from "./Icon";
import { FilePreview } from "./FilePreview";
import { ConnectLauncher } from "./SessionUI";
import { PreConnectFields, cleanPre, knockError, preFrom, spaError, useSpaSaved } from "./PreConnectFields";
import type { FtpSecurity, PreConnect, SpaKeys } from "./types";
import { AskModal, type AskOptions } from "./AskModal";
import { maskText } from "./privacy";
import { subscribeSettings } from "./settings";
import { newJobId } from "./transfers";
import { TransferList } from "./TransferList";
import { BridgeMenu } from "./BridgeMenu";
import { setBridgeTarget, type BridgeTarget } from "./bridge";
import { isIos, pickDownloadDir, saveVia } from "./saveFile";
import { FtpFields } from "./FtpFields";
import { LocalFiles, ljoin } from "./LocalFiles";
import { FolderSyncModal } from "./FolderSyncModal";

const DUAL_KEY = "balaudeck.sftp.dual";
function loadDual(): boolean {
  try {
    return localStorage.getItem(DUAL_KEY) === "1";
  } catch {
    return false;
  }
}

/** The user the SFTP server effectively runs as: the sudo target (a `-u` user,
 *  or root) when an elevated command is set, otherwise the SSH login user. */
function effectiveSftpUser(loginUser: string, sftpCommand?: string | null): string {
  const cmd = (sftpCommand ?? "").trim();
  if (!cmd) return loginUser;
  const dashU = cmd.match(/\bsudo\b.*?\s-u\s+(\S+)/);
  if (dashU) return dashU[1];
  if (/^sudo(\s|$)/.test(cmd)) return "root";
  return loginUser;
}

/** chmod rows: octal bits for each who × permission. */
const PERM_ROWS = [
  { who: "Owner", r: 0o400, w: 0o200, x: 0o100 },
  { who: "Group", r: 0o040, w: 0o020, x: 0o010 },
  { who: "Others", r: 0o004, w: 0o002, x: 0o001 },
] as const;

function joinPath(dir: string, name: string): string {
  if (dir === "/") return `/${name}`;
  return `${dir.replace(/\/$/, "")}/${name}`;
}

function parentPath(dir: string): string {
  if (dir === "/" || !dir.includes("/")) return "/";
  const p = dir.replace(/\/$/, "").split("/").slice(0, -1).join("/");
  return p === "" ? "/" : p;
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** "report.txt" → "report copy.txt", then "report copy 2.txt", … until free. */
function copyName(name: string, isDir: boolean, taken: Set<string>): string {
  const m = isDir ? null : name.match(/^(.+?)((?:\.tar)?\.[^.]+)$/);
  const [stem, ext] = m ? [m[1], m[2]] : [name, ""];
  for (let n = 1; ; n++) {
    const next = `${stem} copy${n > 1 ? ` ${n}` : ""}${ext}`;
    if (!taken.has(next)) return next;
  }
}

/** Join a local destination directory with a filename, honouring the host's
 *  path separator (inferred from the directory the OS dialog returned) — so a
 *  Windows destination keeps its backslashes. */
function localJoin(dir: string, name: string): string {
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return `${dir.replace(/[\\/]+$/, "")}${sep}${name}`;
}

export function SftpPanel({
  prefill,
  sftpProfiles = [],
  sshProfiles = [],
  autoConnect,
  onConnInfo,
  onSession,
  dcSignal,
  onAiCtx,
}: {
  prefill?: SftpProfile | null;
  sftpProfiles?: SftpProfile[];
  sshProfiles?: SshProfile[];
  autoConnect?: boolean;
  onConnInfo?: (info: SshProfile) => void;
  onSession?: (label: string) => void;
  dcSignal?: number;
  /** Live session for the AI chat App hosts beside this pane. */
  onAiCtx?: (c: StoreAiCtx | null) => void;
}) {
  const [host, setHost] = useState("");
  // Manual form's "before connecting" steps; the prefilled profile's keychain
  // SPA keys fill blank key fields.
  const [pre, setPre] = useState<PreConnect>(() => preFrom(null));
  const [spaKeys, setSpaKeys] = useState<SpaKeys>({ key: "", hmac_key: "" });
  const spaSaved = useSpaSaved(prefill?.id || null);
  const [port, setPort] = useState("22");
  // Manual form's file protocol. FTP sessions get "ftp:" ids and the same api
  // calls (api.ts routes them), so only connect + a few SSH-only extras differ.
  const [proto, setProto] = useState<"sftp" | "ftp">("sftp");
  const [ftpSec, setFtpSec] = useState<FtpSecurity>("explicit");
  const [ftpPassive, setFtpPassive] = useState(true);
  const [ftpInsecure, setFtpInsecure] = useState(false);
  const [user, setUser] = useState("");
  const [auth, setAuth] = useState<AuthValue>(emptyAuth());
  const [status, setStatus] = useState("disconnected");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [path, setPath] = useState("/");
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  // Listing view: name filter + column sort (folders always stay on top).
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "name", dir: 1 });
  // Bumped on every refresh so a slow creation-time lookup for an old listing
  // can't paint dates onto the new one.
  const listGen = useRef(0);
  // Names of entries ticked for a batch download. Cleared whenever the listing
  // changes (navigate/refresh/disconnect), since the names it refers to do too.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Files picked with Copy / Cut, waiting for Paste in another folder.
  const [clip, setClip] = useState<{ cut: boolean; dir: string; items: SftpEntry[] } | null>(null);
  const [rowMenu, setRowMenu] = useState<{ entry: SftpEntry; x: number; y: number } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  /** iOS folder downloads land in the app's Documents/Downloads — say where. */
  const noteIosDownload = (name: string) =>
    void isIos().then((ios) => ios && setNotice(`Downloaded ${name} to Files → BalauDeck → Downloads.`));
  const [lastError, setLastError] = useState("");
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [manual, setManual] = useState(false);
  const [connLabel, setConnLabel] = useState("");
  const [ask, setAsk] = useState<AskOptions | null>(null);
  // Permission (chmod) editor target + working mode (octal bits).
  const [chmod, setChmod] = useState<{ entry: SftpEntry; mode: number } | null>(null);
  // In-panel file preview (replaces the grid while shown). Held with the folder
  // it was opened from so the meta line shows the full remote path.
  const [preview, setPreview] = useState<{ entry: SftpEntry; dir: string; data: S3Preview } | null>(
    null,
  );
  const [previewLoading, setPreviewLoading] = useState(false);
  // Dual-pane: this device's files beside the server's. Downloads then land in
  // the local pane's folder instead of asking where to save.
  const [dual, setDual] = useState(loadDual);
  const [localPath, setLocalPath] = useState("");
  const [localHome, setLocalHome] = useState("");
  const [localRev, setLocalRev] = useState(0);
  const [syncOpen, setSyncOpen] = useState(false);
  const [ios, setIos] = useState(false);
  useEffect(() => void isIos().then(setIos), []);
  useEffect(() => {
    if ((dual || syncOpen) && !localPath)
      void api
        .localHome()
        .then((h) => {
          setLocalHome(h);
          setLocalPath(h);
        })
        .catch(() => setLocalPath("/"));
  }, [dual, syncOpen, localPath]);
  function toggleDual() {
    setDual((d) => {
      try {
        localStorage.setItem(DUAL_KEY, d ? "0" : "1");
      } catch {
        /* per-device convenience */
      }
      return !d;
    });
  }
  const bumpLocal = () => setLocalRev((n) => n + 1);
  // Bumped on every preview request AND on navigate/refresh/disconnect, so a
  // slow preview fetch that resolves after the user moved on is dropped instead
  // of clobbering the current view (the grid stays interactive during the read).
  const previewGen = useRef(0);
  // Names/paths render through maskText, so re-render when privacy settings change.
  const [, setPrivacyRev] = useState(0);
  useEffect(() => subscribeSettings(() => setPrivacyRev((n) => n + 1)), []);

  // Live path for async transfer completions: an upload's refresh-on-done
  // must be skipped when the user has navigated elsewhere while it ran.
  const pathRef = useRef(path);
  pathRef.current = path;

  useEffect(() => {
    if (prefill) {
      setHost(prefill.host);
      setPort(String(prefill.port));
      setUser(prefill.user);
      setProto(prefill.protocol === "ftp" ? "ftp" : "sftp");
      setFtpSec(prefill.ftp_security ?? "explicit");
      setFtpPassive(!prefill.ftp_active);
      setFtpInsecure(!!prefill.ftp_insecure_tls);
      setAuth({ ...emptyAuth(), auth: prefill.auth });
      setPre(preFrom(prefill));
      setSpaKeys({ key: "", hmac_key: "" });
      setSelectedProfileId(prefill.id);
      if (!prefill.id) setManual(true);
      else if (autoConnect) connect(prefill);
    } else {
      setManual(sftpProfiles.length === 0 && sshProfiles.length === 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill]);

  useEffect(() => {
    onAiCtx?.(
      sessionId
        ? {
            kind: "sftp",
            ctx: { sessionId, label: connLabel, cwd: path, refresh: () => void refresh(sessionId, path) },
          }
        : null,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, connLabel, path, onAiCtx]);
  useEffect(() => () => onAiCtx?.(null), [onAiCtx]);
  // Announce this pane's folder so S3 panes can "Copy to SFTP" into it.
  const paneKey = useRef(crypto.randomUUID()).current;
  useEffect(() => {
    setBridgeTarget(
      paneKey,
      sessionId && !sessionId.startsWith("ftp:")
        ? {
            kind: "sftp",
            paneId: paneKey,
            label: connLabel,
            sessionId,
            dir: path,
            refresh: () => {
              if (pathRef.current === path) void refresh(sessionId, path);
            },
          }
        : null,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, connLabel, path]);
  useEffect(() => () => setBridgeTarget(paneKey, null), [paneKey]);
  const [bridgeFor, setBridgeFor] = useState<{ entry: SftpEntry; x: number; y: number } | null>(null);
  /** Stream a file/folder from here into an open S3 pane's bucket/folder. */
  function sendToS3(e: SftpEntry, t: BridgeTarget) {
    if (!sessionId || t.kind !== "s3") return;
    void api
      .bridgeSftpToS3(sessionId, joinPath(path, e.name), e.is_dir, t.params, t.bucket, t.prefix, newJobId())
      .then(() => t.refresh())
      .catch((err) => setError(String(err)));
  }

  async function refresh(id: string, p: string) {
    setError("");
    previewGen.current++; // invalidate any in-flight preview fetch
    setPreview(null);
    setPreviewLoading(false);
    setSelected(new Set()); // names are about to change
    const gen = ++listGen.current;
    try {
      const list = await api.sftpList(id, p);
      setEntries(list);
      if (p !== path) setFilter("");
      setPath(p);
      // SFTP has no creation-time attribute: fetch it out of band (best
      // effort, via the server's `stat`) and merge it in when it arrives.
      if (!id.startsWith("ftp:")) {
        api
          .sftpCreated(id, p)
          .then((m) => {
            if (gen !== listGen.current || Object.keys(m).length === 0) return;
            setEntries((cur) => cur.map((e) => (m[e.name] ? { ...e, created: m[e.name] } : e)));
          })
          .catch(() => {});
      }
    } catch (e) {
      setError(String(e));
    }
  }

  async function connect(override?: SftpProfile) {
    setLastError("");
    setStatus("connecting…");
    // Show who the session effectively runs as (user@host), accounting for sudo
    // elevation — e.g. "root@192.168.110.61".
    const loginUser = override ? override.user : user;
    const labelHost = override ? override.host : host;
    const cmd = override ? override.sftp_command : prefill?.sftp_command;
    const isFtp = (override ? override.protocol : proto) === "ftp";
    const label = isFtp
      ? `${loginUser || "anonymous"}@${labelHost}`
      : `${effectiveSftpUser(loginUser, cmd)}@${labelHost}`;
    if (!override) {
      const err = knockError(pre.knock_ports ?? "") || spaError(pre, spaKeys, spaSaved);
      if (err) {
        setStatus("error");
        setLastError(err);
        return;
      }
    }
    try {
      const id = isFtp
        ? await api.ftpConnect(
            override
              ? {
                  host: override.host,
                  port: override.port,
                  user: override.user,
                  profile_id: override.id,
                  security: override.ftp_security ?? "explicit",
                  passive: !override.ftp_active,
                  insecure_tls: !!override.ftp_insecure_tls,
                }
              : {
                  host,
                  port: Number(port) || 21,
                  user,
                  password: auth.password || null,
                  profile_id: prefill?.id || null,
                  security: ftpSec,
                  passive: ftpPassive,
                  insecure_tls: ftpInsecure,
                  pre_connect: cleanPre(pre),
                  spa_keys: pre.spa
                    ? { key: spaKeys.key?.trim() || null, hmac_key: spaKeys.hmac_key?.trim() || null }
                    : null,
                },
          )
        : await api.sftpConnect(
        override
          ? {
              host: override.host,
              port: override.port,
              user: override.user,
              auth: override.auth,
              profile_id: override.id,
              jump: resolveJump(override, sshProfiles),
              sftp_command: override.sftp_command ?? null,
            }
          : {
              host,
              port: Number(port),
              user,
              auth: auth.auth,
              password: auth.password || null,
              key: auth.key || null,
              passphrase: auth.passphrase || null,
              profile_id: prefill?.id || null,
              jump: resolveJump(prefill, sshProfiles),
              sftp_command: prefill?.sftp_command ?? null,
              pre_connect: cleanPre(pre),
              spa_keys: pre.spa
                ? { key: spaKeys.key?.trim() || null, hmac_key: spaKeys.hmac_key?.trim() || null }
                : null,
            },
      );
      setSessionId(id);
      setConnLabel(label);
      setStatus("connected");
      // An FTP host isn't an SSH host: don't offer it to "open SSH here" panes.
      if (!isFtp) onConnInfo?.(
        override ?? {
          id: prefill?.id ?? "",
          name: prefill?.name ?? label,
          host,
          port: Number(port),
          user,
          auth: auth.auth,
        },
      );
      const home = await api.sftpHome(id).catch(() => "/");
      await refresh(id, home || "/");
    } catch (e) {
      setStatus("error");
      setLastError(String(e));
    }
  }

  // SFTP runs over SSH, so saved SSH hosts are valid SFTP targets too. Offer both
  // (secrets for all profile kinds live under the shared "ssh" keychain entry).
  const presetProfiles: SftpProfile[] = [...sftpProfiles, ...sshProfiles];

  function connectPreset() {
    const p = presetProfiles.find((s) => s.id === selectedProfileId);
    if (p) connect(p);
  }

  async function disconnect() {
    if (sessionId) {
      await api.sftpClose(sessionId);
      setSessionId(null);
      setEntries([]);
      setSelected(new Set());
      setClip(null);
      setRowMenu(null);
      previewGen.current++; // drop any in-flight preview
      setPreview(null);
      setPreviewLoading(false);
    }
    setStatus("disconnected");
  }

  async function enter(e: SftpEntry) {
    if (!sessionId) return;
    if (e.is_dir) await refresh(sessionId, joinPath(path, e.name));
    else await openPreview(e);
  }

  async function openPreview(e: SftpEntry) {
    if (!sessionId) return;
    // Snapshot the request identity: a fetch that resolves after the user
    // navigated, deleted, disconnected, or opened a different file must not
    // clobber the current view.
    const gen = ++previewGen.current;
    const dir = path;
    const sid = sessionId;
    setError("");
    setPreviewLoading(true);
    try {
      const data = await api.sftpPreview(sid, joinPath(dir, e.name));
      if (previewGen.current !== gen) return; // stale — dropped
      setPreview({ entry: e, dir, data });
    } catch (err) {
      if (previewGen.current === gen) setError(String(err));
    } finally {
      if (previewGen.current === gen) setPreviewLoading(false);
    }
  }

  async function download(e: SftpEntry, dir: string = path) {
    if (!sessionId) return;
    const sid = sessionId;
    // Resolve against the explicit `dir` (the previewed file's folder), not the
    // live `path` — which may have moved on while a preview was open.
    // Non-blocking: progress (and cancel) live in the transfer queue. On iOS the
    // file downloads into the app first and the save picker opens when it's done.
    if (dual && localPath) {
      const dest = ljoin(localPath, e.name);
      // A same-size file would be "resumed" (skipped), so clear it first —
      // after the user agrees to replace it.
      const go = (replace: boolean) =>
        void (replace ? api.localRemove(dest, false).catch(() => {}) : Promise.resolve())
          .then(() => api.sftpDownload(sid, joinPath(dir, e.name), dest, newJobId()))
          .then(bumpLocal)
          .catch((err) => setError(String(err)));
      void api
        .localList(localPath)
        .then((l) => l.some((x) => x.name === e.name))
        .catch(() => false)
        .then((exists) =>
          exists
            ? setAsk({
                title: "Replace local file",
                label: `"${e.name}" already exists in ${localPath}. Replace it? This cannot be undone.`,
                confirmText: "Replace",
                danger: true,
                run: () => go(true),
              })
            : go(false),
        );
      return;
    }
    void saveVia({ defaultPath: e.name }, (local) => api.sftpDownload(sid, joinPath(dir, e.name), local, newJobId())).catch(
      (err) => setError(String(err)),
    );
  }

  // A folder download finished; if the server refused some files (e.g. root-owned
  // ones), say which — the rest downloaded fine.
  function folderDownloaded(name: string, skipped: string[]) {
    noteIosDownload(name);
    if (skipped.length === 0) return;
    const shown = skipped.slice(0, 5).join("; ");
    const more = skipped.length > 5 ? `; +${skipped.length - 5} more` : "";
    setError(`${name}: downloaded, but skipped ${skipped.length} unreadable: ${shown}${more}`);
  }

  // Recursively download a folder: pick a LOCAL destination directory and the
  // remote tree is mirrored into <dest>/<folder>/… as one cancellable transfer.
  async function downloadDir(e: SftpEntry, dir: string = path) {
    if (!sessionId) return;
    const dest = dual && localPath ? localPath : await pickDownloadDir();
    if (!dest) return;
    void api
      .sftpDownloadDir(sessionId, joinPath(dir, e.name), dest, newJobId())
      .then((skipped) => {
        folderDownloaded(e.name, skipped);
        bumpLocal();
      })
      .catch((err) => setError(String(err)));
  }

  function toggleSelect(name: string) {
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(name)) n.delete(name);
      else n.add(name);
      return n;
    });
  }

  // Header checkbox: select every row when not all are ticked, else clear.
  function toggleSelectAll() {
    const names = view.map((e) => e.name);
    setSelected((s) => (names.length > 0 && names.every((n) => s.has(n)) ? new Set() : new Set(names)));
  }

  const view = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries.slice();
    const val = (e: SftpEntry): number | string => {
      switch (sort.key) {
        case "size":
          return e.is_dir ? -1 : e.size;
        case "created":
          return e.created ?? -1;
        case "modified":
          return e.mtime;
        case "perms":
          return e.permissions & 0o777;
        default:
          return e.name.toLowerCase();
      }
    };
    list.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      const x = val(a);
      const y = val(b);
      // Ties (e.g. every folder's "size") stay A→Z whichever way the column sorts.
      if (x === y) return a.name.localeCompare(b.name);
      return (x < y ? -1 : 1) * sort.dir;
    });
    return list;
  }, [entries, filter, sort]);

  const allViewSelected = view.length > 0 && view.every((e) => selected.has(e.name));
  const someViewSelected = view.some((e) => selected.has(e.name));

  function sortBy(key: SortKey) {
    // Dates and sizes read most usefully newest/largest first.
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "name" || key === "perms" ? 1 : -1 }));
  }

  const sortTh = (key: SortKey, label: string, className?: string) => (
    <th
      className={["sortable", className].filter(Boolean).join(" ")}
      onClick={() => sortBy(key)}
      title="Click to sort"
    >
      {label}
      {sort.key === key && <span className="sort-arrow">{sort.dir === 1 ? " ▲" : " ▼"}</span>}
    </th>
  );

  // Download every ticked entry into one chosen local folder as separate,
  // individually-cancellable transfers (files land directly in it; folders are
  // mirrored into <dest>/<folder>/…, matching the single-folder download).
  async function downloadSelected() {
    if (!sessionId || selected.size === 0) return;
    const dest = dual && localPath ? localPath : await pickDownloadDir();
    if (!dest) return;
    const sid = sessionId;
    const dir = path;
    const chosen = entries.filter((e) => selected.has(e.name));
    for (const e of chosen) {
      const remote = joinPath(dir, e.name);
      const p = e.is_dir
        ? api.sftpDownloadDir(sid, remote, dest, newJobId()).then((skipped) => folderDownloaded(e.name, skipped))
        : api.sftpDownload(sid, remote, localJoin(dest, e.name), newJobId()).then(() => noteIosDownload(e.name));
      if (dual) void p.then(bumpLocal, () => {});
      void p.catch((err) => setError(String(err)));
    }
    setSelected(new Set());
  }

  // Split on both separators so a Windows path (C:\…\file) yields just the name.
  const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() || "upload";

  async function upload() {
    if (!sessionId) return;
    const sel = await open({ multiple: true });
    if (!sel) return;
    let locals: string[];
    try {
      locals = await Promise.all((Array.isArray(sel) ? sel : [sel]).map((p) => api.localPath(p)));
    } catch (e) {
      setError(String(e));
      return;
    }
    if (locals.length === 0) return;
    const sid = sessionId;
    const dir = path;
    // Non-blocking: each file is its own transfer-queue row (progress + cancel);
    // refresh the listing once every upload has settled (if still in this folder).
    const doPut = () => {
      const jobs = locals.map((local) =>
        api
          .sftpUpload(sid, local, joinPath(dir, baseName(local)), newJobId())
          .catch((err) => setError(String(err))),
      );
      void Promise.allSettled(jobs).then(() => {
        if (pathRef.current === dir) return refresh(sid, dir);
      });
    };
    // A PUT silently clobbers, so confirm known collisions first (only the loaded
    // listing is checked — unloaded entries can't be). One prompt covers them all.
    const clashes = locals.filter((l) => entries.some((e) => !e.is_dir && e.name === baseName(l)));
    if (clashes.length > 0) {
      setAsk({
        title: clashes.length === 1 ? "Replace file" : "Replace files",
        label: `${clashes.length} file${clashes.length === 1 ? "" : "s"} already exist here. Replace? This cannot be undone.`,
        confirmText: "Replace",
        danger: true,
        run: doPut,
      });
    } else {
      doPut();
    }
  }

  // Drag-and-drop from Finder/Explorer: stage the dropped files/folders, then
  // upload them like picker uploads (each top-level item its own queue row).
  const [staging, setStaging] = useState<{ done: number; total: number } | null>(null);
  function uploadDropped(tree: DropTree) {
    if (!sessionId || staging) return;
    const sid = sessionId;
    const dir = path;
    const run = async () => {
      setStaging({ done: 0, total: 0 });
      let staged;
      try {
        staged = await stageDrop(tree, (done, total) => setStaging({ done, total }));
      } catch (err) {
        setError(String(err));
        return;
      } finally {
        setStaging(null);
      }
      const jobs = staged.tops.map((t) =>
        (t.isDir
          ? api.sftpUploadDir(sid, t.path, dir, newJobId())
          : api.sftpUpload(sid, t.path, joinPath(dir, t.name), newJobId())
        ).catch((err) => setError(String(err))),
      );
      void Promise.allSettled(jobs).then(() => {
        void cleanupStage(staged.dir);
        if (pathRef.current === dir) return refresh(sid, dir);
      });
    };
    const clashes = tree.tops.filter((t) => entries.some((e) => e.name === t.name));
    if (clashes.length > 0) {
      setAsk({
        title: "Replace or merge",
        label:
          clashes.length === 1
            ? `"${clashes[0].name}" already exists here. Replace / merge it? This cannot be undone.`
            : `${clashes.length} dropped items already exist here. Replace / merge them? This cannot be undone.`,
        confirmText: "Upload",
        danger: true,
        run: () => void run(),
      });
    } else {
      void run();
    }
  }
  const drop = useFileDrop(!!sessionId && !preview, uploadDropped);

  // Recursively upload a local folder: the tree is mirrored into <path>/<folder>/…
  // as one cancellable transfer.
  async function uploadDir() {
    if (!sessionId) return;
    const local = await open({ directory: true });
    if (!local || Array.isArray(local)) return;
    const sid = sessionId;
    const dir = path;
    const folder = baseName(local);
    const doPut = () => {
      void api
        .sftpUploadDir(sid, local, dir, newJobId())
        .then(() => {
          if (pathRef.current === dir) return refresh(sid, dir);
        })
        .catch((err) => setError(String(err)));
    };
    // Uploading into an existing remote entry of the same name may overwrite files
    // inside it — confirm when the loaded listing already shows that name.
    if (entries.some((e) => e.name === folder)) {
      setAsk({
        title: "Merge folder",
        label: `"${folder}" already exists here. Files inside may be overwritten. Continue?`,
        confirmText: "Upload",
        danger: true,
        run: doPut,
      });
    } else {
      doPut();
    }
  }

  function mkdir() {
    if (!sessionId) return;
    setAsk({
      title: "New folder",
      initial: "",
      confirmText: "Create",
      run: async (name) => {
        if (!sessionId || !name.trim()) return;
        try {
          await api.sftpMkdir(sessionId, joinPath(path, name.trim()));
          await refresh(sessionId, path);
        } catch (err) {
          setError(String(err));
        }
      },
    });
  }

  function rename(e: SftpEntry) {
    if (!sessionId) return;
    setAsk({
      title: "Rename",
      initial: e.name,
      confirmText: "Rename",
      run: async (name) => {
        if (!sessionId || !name.trim() || name === e.name) return;
        try {
          await api.sftpRename(sessionId, joinPath(path, e.name), joinPath(path, name.trim()));
          await refresh(sessionId, path);
        } catch (err) {
          setError(String(err));
        }
      },
    });
  }

  function remove(e: SftpEntry) {
    if (!sessionId) return;
    setAsk({
      title: e.is_dir ? `Delete folder ${e.name}?` : `Delete ${e.name}?`,
      label: e.is_dir
        ? "The folder and everything inside it will be deleted. This cannot be undone."
        : "This cannot be undone.",
      confirmText: "Delete",
      danger: true,
      run: async () => {
        if (!sessionId) return;
        try {
          await api.sftpRemove(sessionId, joinPath(path, e.name), e.is_dir);
          await refresh(sessionId, path);
        } catch (err) {
          setError(String(err));
        }
      },
    });
  }

  // ---- copy / move on the server ----

  /** What a row action covers: every ticked row when this one is ticked too. */
  function targets(e: SftpEntry): SftpEntry[] {
    return selected.has(e.name) ? entries.filter((x) => selected.has(x.name)) : [e];
  }

  function pick(items: SftpEntry[], cut: boolean) {
    setClip({ cut, dir: path, items });
    setSelected(new Set());
  }

  /** One after another, each with its own transfer row. */
  async function relocate(items: SftpEntry[], fromDir: string, toDir: string, cut: boolean, taken: Set<string>) {
    if (!sessionId) return;
    const sid = sessionId;
    const failed: string[] = [];
    for (const e of items) {
      const from = joinPath(fromDir, e.name);
      const name = !cut && taken.has(e.name) ? copyName(e.name, e.is_dir, taken) : e.name;
      taken.add(name);
      try {
        await (cut ? api.sftpMove : api.sftpCopy)(sid, from, joinPath(toDir, name), newJobId());
      } catch (err) {
        failed.push(`${e.name}: ${String(err)}`);
      }
    }
    const here = pathRef.current;
    if (here === toDir || here === fromDir) await refresh(sid, here);
    if (failed.length) setError(failed.join("\n"));
  }

  function paste() {
    if (!clip) return;
    if (clip.cut) setClip(null);
    if (clip.cut && clip.dir === path) return;
    void relocate(clip.items, clip.dir, path, clip.cut, new Set(entries.map((e) => e.name)));
  }

  function duplicate(items: SftpEntry[]) {
    setSelected(new Set());
    void relocate(items, path, path, false, new Set(entries.map((e) => e.name)));
  }

  function relocateTo(items: SftpEntry[], cut: boolean) {
    if (!sessionId) return;
    const sid = sessionId;
    const dir = path;
    const what = items.length === 1 ? items[0].name : `${items.length} items`;
    setAsk({
      title: `${cut ? "Move" : "Copy"} ${what}`,
      label: "Destination folder on the server",
      initial: dir,
      confirmText: cut ? "Move" : "Copy",
      run: async (to) => {
        const raw = to.trim();
        if (!raw) return;
        const dest = (raw.startsWith("/") ? raw : joinPath(dir, raw)).replace(/(.)\/+$/, "$1");
        if (cut && dest === dir) return;
        try {
          const there = await api.sftpList(sid, dest);
          setSelected(new Set());
          await relocate(items, dir, dest, cut, new Set(there.map((e) => e.name)));
        } catch (err) {
          setError(String(err));
        }
      },
    });
  }

  useEffect(() => {
    if (!rowMenu) return;
    const close = () => setRowMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [rowMenu]);

  async function applyChmod() {
    if (!sessionId || !chmod) return;
    try {
      await api.sftpChmod(sessionId, joinPath(path, chmod.entry.name), chmod.mode & 0o7777);
      await refresh(sessionId, path);
      setChmod(null);
    } catch (err) {
      setError(String(err));
    }
  }

  const connecting = status === "connecting…";
  const isFtpSession = !!sessionId?.startsWith("ftp:");
  /** Switching protocol moves a default port along with it (22 ⇄ 21/990). */
  function pickProto(p: "sftp" | "ftp") {
    setProto(p);
    if (p === "ftp" && (port === "22" || port === "")) setPort(ftpSec === "implicit" ? "990" : "21");
    if (p === "sftp" && (port === "21" || port === "990" || port === "")) setPort("22");
  }
  function pickFtpSec(v: FtpSecurity) {
    setFtpSec(v);
    if (v === "implicit" && port === "21") setPort("990");
    if (v !== "implicit" && port === "990") setPort("21");
  }

  useEffect(() => {
    onSession?.(sessionId ? connLabel : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, connLabel]);

  useEffect(() => {
    if (dcSignal && dcSignal > 0) disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dcSignal]);

  if (!sessionId) {
    return (
      <div className="panel">
        <ConnectLauncher
          icon="sftp"
          title="Connect SFTP / FTP"
          presets={presetProfiles.map((p) => ({ id: p.id, label: p.name || `${p.user}@${p.host}` }))}
          selectedId={selectedProfileId}
          onSelect={setSelectedProfileId}
          onConnect={connectPreset}
          connecting={connecting}
          manualOpen={manual}
          onToggleManual={() => setManual((v) => !v)}
          error={lastError}
        >
          <div className="form-row">
            <select value={proto} onChange={(e) => pickProto(e.target.value as "sftp" | "ftp")} aria-label="Protocol">
              <option value="sftp">SFTP (SSH)</option>
              <option value="ftp">FTP / FTPS</option>
            </select>
            <input
              placeholder="host"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
            <input className="port" placeholder="port" value={port} onChange={(e) => setPort(e.target.value)} />
            <input
              placeholder={proto === "ftp" ? "user (blank = anonymous)" : "user"}
              value={user}
              onChange={(e) => setUser(e.target.value)}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          {proto === "ftp" ? (
            <FtpFields
              password={auth.password}
              onPassword={(password) => setAuth({ ...auth, password })}
              saved={!!prefill?.id}
              security={ftpSec}
              onSecurity={pickFtpSec}
              passive={ftpPassive}
              onPassive={setFtpPassive}
              insecure={ftpInsecure}
              onInsecure={setFtpInsecure}
            />
          ) : (
            <AuthFields value={auth} onChange={setAuth} saved={!!prefill?.id} />
          )}
          <PreConnectFields
            value={pre}
            onChange={setPre}
            host={host}
            port={Number(port) || (proto === "ftp" ? 21 : 22)}
            user={user}
            spaKeys={spaKeys}
            onSpaKeys={setSpaKeys}
            spaSaved={spaSaved}
            profileId={prefill?.id || null}
          />
          <button onClick={() => connect()} disabled={connecting}>
            <Icon name="play" size={14} /> {connecting ? "Connecting…" : "Connect"}
          </button>
        </ConnectLauncher>
      </div>
    );
  }

  return (
    <div className={"panel drop-host" + (drop.dragging ? " drop-active" : "")} {...drop.handlers}>
      {drop.dragging && (
        <div className="drop-overlay">
          <Icon name="upload" size={28} />
          <b>Drop to upload</b>
          <span>to {maskText(path)}</span>
        </div>
      )}
      {staging && (
        <div className="drop-staging">
          <Spinner size={13} /> Preparing dropped files…{" "}
          {staging.total > 0 && `${fmtBytes(staging.done)} / ${fmtBytes(staging.total)}`}
        </div>
      )}
      <div className={dual ? "dual-pane" : "dual-off"}>
      {dual && sessionId && localPath && (
        <LocalFiles
          path={localPath}
          onPath={setLocalPath}
          rev={localRev}
          sessionId={sessionId}
          remotePath={path}
          remoteEntries={entries}
          onRemoteChanged={() => {
            if (sessionId) void refresh(sessionId, pathRef.current);
          }}
          canPickFolder={!ios}
          root={localHome}
          lockRoot={ios}
        />
      )}
      <div className={dual ? "dual-side dual-remote" : "dual-off"}>
      {dual && (
        <div className="dual-head">
          <Icon name="server" size={13} /> {maskText(connLabel)}
        </div>
      )}
      {sessionId && (
        <>
          <div className="form-row">
            <button
              className="ghost"
              onClick={() => refresh(sessionId, parentPath(path))}
              disabled={path === "/"}
            >
              <Icon name="folderUp" size={14} /> Up
            </button>
            <code className="path">{maskText(path)}</code>
            <button className="ghost" onClick={() => refresh(sessionId, path)}>
              <Icon name="refresh" size={14} /> Refresh
            </button>
            <button onClick={upload}>
              <Icon name="upload" size={14} /> Upload
            </button>
            <button className="ghost" onClick={uploadDir}>
              <Icon name="upload" size={14} /> Upload folder
            </button>
            <button className="ghost" onClick={mkdir}>
              <Icon name="folder" size={14} /> New folder
            </button>
            {clip && (
              <>
                <button
                  onClick={paste}
                  title={`${clip.cut ? "Move" : "Copy"} here, on the server: ${maskText(clip.items.map((i) => i.name).join(", "))}`}
                >
                  <Icon name="paste" size={14} /> {clip.cut ? "Move" : "Paste"} {clip.items.length} here
                </button>
                <button className="ghost" onClick={() => setClip(null)} title="Forget the copied files" aria-label="Forget the copied files">
                  <Icon name="x" size={14} />
                </button>
              </>
            )}
            <button
              className={"ghost" + (dual ? " on" : "")}
              onClick={toggleDual}
              title="Show this device's files beside the server's"
            >
              <Icon name="split" size={14} /> {dual ? "Hide local" : "Local files"}
            </button>
            <button className="ghost" onClick={() => setSyncOpen(true)} title="Compare and sync a local folder with this one">
              <Icon name="arrowUpDown" size={14} /> Sync…
            </button>
          </div>
          {error && <pre className="error">{error}</pre>}
          {notice && (
            <div className="db-notice" onClick={() => setNotice("")} title="Click to dismiss">
              {notice}
            </div>
          )}
          <TransferList />
          {previewLoading && !preview && <div className="mongo-meta">Loading preview…</div>}
          {preview ? (
            <FilePreview
              data={preview.data}
              name={preview.entry.name}
              meta={maskText(joinPath(preview.dir, preview.entry.name))}
              onBack={() => setPreview(null)}
              onDownload={() => download(preview.entry, preview.dir)}
              onSave={async (text) => {
                if (!sessionId) throw new Error("Not connected");
                await api.sftpWriteText(sessionId, joinPath(preview.dir, preview.entry.name), text);
              }}
            />
          ) : (
          <>
          {selected.size > 0 && (
            <div className="form-row sftp-selbar">
              <span className="sftp-selcount">{selected.size} selected</span>
              <button onClick={downloadSelected}>
                <Icon name="download" size={14} /> {dual ? "← Download to local" : "Download selected"}
              </button>
              <button className="ghost" onClick={() => pick(entries.filter((e) => selected.has(e.name)), false)}>
                <Icon name="copy" size={14} /> Copy
              </button>
              <button className="ghost" onClick={() => pick(entries.filter((e) => selected.has(e.name)), true)}>
                Cut
              </button>
              <button className="ghost" onClick={() => relocateTo(entries.filter((e) => selected.has(e.name)), true)}>
                Move to…
              </button>
              <button className="ghost" onClick={() => setSelected(new Set())}>
                Clear
              </button>
            </div>
          )}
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
            {filter.trim() && (
              <span className="sftp-selcount">
                {view.length} of {entries.length}
              </span>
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
                      ref={(el) => {
                        if (el) el.indeterminate = someViewSelected && !allViewSelected;
                      }}
                      checked={allViewSelected}
                      onChange={toggleSelectAll}
                    />
                  </th>
                  {sortTh("name", "Name")}
                  {sortTh("size", "Size")}
                  {sortTh("created", "Created", "date-col")}
                  {sortTh("modified", "Modified", "date-col")}
                  {sortTh("perms", "Perms")}
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {view.length === 0 && (
                  <tr>
                    <td colSpan={7} className="sftp-empty">
                      {filter.trim() ? `No names match “${filter.trim()}”` : "Empty folder"}
                    </td>
                  </tr>
                )}
                {view.map((e) => (
                  <tr
                    key={e.name}
                    className={selected.has(e.name) ? "row-sel" : undefined}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      setRowMenu({ entry: e, x: ev.clientX, y: ev.clientY });
                    }}
                  >
                    <td className="sel-cell">
                      <input
                        type="checkbox"
                        checked={selected.has(e.name)}
                        onChange={() => toggleSelect(e.name)}
                      />
                    </td>
                    <td className="clickable name-cell" onClick={() => enter(e)}>
                      <Icon name={e.is_dir ? "folder" : "table"} size={14} className="file-glyph" />
                      {maskText(e.name)}
                    </td>
                    <td>{e.is_dir ? "" : fmtSize(e.size)}</td>
                    <td className="date-cell" title={fmtDateLong(e.created)}>
                      {fmtDate(e.created)}
                    </td>
                    <td className="date-cell" title={fmtDateLong(e.mtime)}>
                      {fmtDate(e.mtime)}
                    </td>
                    <td
                      className="clickable"
                      title="Change permissions"
                      onClick={() => setChmod({ entry: e, mode: e.permissions & 0o7777 })}
                    >
                      {(e.permissions & 0o777).toString(8)}
                    </td>
                    <td className="row-actions">
                      {!e.is_dir && (
                        <button className="icon" title="Preview" onClick={() => openPreview(e)}>
                          <Icon name="eye" size={14} />
                        </button>
                      )}
                      <button
                        className="icon"
                        title={e.is_dir ? "Download folder" : "Download"}
                        onClick={() => (e.is_dir ? downloadDir(e) : download(e))}
                      >
                        <Icon name="download" size={14} />
                      </button>
                      {!isFtpSession && (
                      <button
                        className="icon"
                        title={e.is_dir ? "Copy folder to S3…" : "Copy to S3…"}
                        onClick={(ev) => {
                          const r = ev.currentTarget.getBoundingClientRect();
                          setBridgeFor({ entry: e, x: r.right, y: r.bottom + 4 });
                        }}
                      >
                        <Icon name="bucket" size={14} />
                      </button>
                      )}
                      <button
                        className="icon"
                        title="Permissions"
                        onClick={() => setChmod({ entry: e, mode: e.permissions & 0o7777 })}
                      >
                        <Icon name="lock" size={14} />
                      </button>
                      <button className="icon" title="Rename" onClick={() => rename(e)}>
                        <Icon name="edit" size={14} />
                      </button>
                      <button className="icon" title="Delete" onClick={() => remove(e)}>
                        <Icon name="trash" size={14} />
                      </button>
                      <button
                        className="icon"
                        title="Copy, move, duplicate…"
                        onClick={(ev) => {
                          const r = ev.currentTarget.getBoundingClientRect();
                          setRowMenu({ entry: e, x: r.right, y: r.bottom + 4 });
                        }}
                      >
                        <Icon name="copy" size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
          )}
        </>
      )}
      </div>
      </div>
      {syncOpen && sessionId && localPath && (
        <FolderSyncModal
          sessionId={sessionId}
          isFtp={isFtpSession}
          localPath={localPath}
          localRoot={localHome}
          remotePath={path}
          canPickFolder={!ios}
          onLocalPath={setLocalPath}
          onClose={() => setSyncOpen(false)}
          onDone={() => {
            bumpLocal();
            if (sessionId) void refresh(sessionId, pathRef.current);
          }}
        />
      )}
      {!sessionId && error && <pre className="error">{error}</pre>}
      {ask && <AskModal ask={ask} onClose={() => setAsk(null)} />}
      {rowMenu && (
        <>
          <div
            style={{ position: "fixed", inset: 0, zIndex: 40 }}
            onClick={() => setRowMenu(null)}
            onContextMenu={(ev) => {
              ev.preventDefault();
              setRowMenu(null);
            }}
          />
          <ul
            className="ctx-menu"
            style={{
              left: Math.max(8, Math.min(rowMenu.x, window.innerWidth - 220)),
              top: Math.max(8, Math.min(rowMenu.y, window.innerHeight - 250)),
              zIndex: 41,
            }}
            onClick={() => setRowMenu(null)}
          >
            <li onClick={() => pick(targets(rowMenu.entry), false)}>Copy{countOf(targets(rowMenu.entry))}</li>
            <li onClick={() => pick(targets(rowMenu.entry), true)}>Cut{countOf(targets(rowMenu.entry))}</li>
            {clip && <li onClick={paste}>{clip.cut ? "Move" : "Paste"} {clip.items.length} here</li>}
            <li onClick={() => duplicate(targets(rowMenu.entry))}>Duplicate{countOf(targets(rowMenu.entry))}</li>
            <li onClick={() => relocateTo(targets(rowMenu.entry), false)}>Copy to…</li>
            <li onClick={() => relocateTo(targets(rowMenu.entry), true)}>Move to…</li>
            <li onClick={() => rename(rowMenu.entry)}>Rename</li>
            <li className="danger" onClick={() => remove(rowMenu.entry)}>Delete</li>
          </ul>
        </>
      )}
      {bridgeFor && (
        <BridgeMenu
          kind="s3"
          x={bridgeFor.x}
          y={bridgeFor.y}
          title={`Copy ${bridgeFor.entry.is_dir ? "folder" : "file"} to S3`}
          onPick={(t) => sendToS3(bridgeFor.entry, t)}
          onClose={() => setBridgeFor(null)}
        />
      )}

      {chmod && (
        <div className="modal-backdrop" onClick={() => setChmod(null)}>
          <div className="modal chmod-modal" onClick={(e) => e.stopPropagation()}>
            <h3>Permissions — {maskText(chmod.entry.name)}</h3>
            <table className="chmod-grid">
              <thead>
                <tr>
                  <th></th>
                  <th>Read</th>
                  <th>Write</th>
                  <th>Execute</th>
                </tr>
              </thead>
              <tbody>
                {PERM_ROWS.map((row) => (
                  <tr key={row.who}>
                    <td>{row.who}</td>
                    {(["r", "w", "x"] as const).map((k) => (
                      <td key={k}>
                        <input
                          type="checkbox"
                          checked={(chmod.mode & row[k]) !== 0}
                          onChange={() =>
                            setChmod((c) =>
                              c
                                ? {
                                    ...c,
                                    mode: c.mode & row[k] ? c.mode & ~row[k] : c.mode | row[k],
                                  }
                                : c,
                            )
                          }
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <label className="chmod-octal">
              Octal
              <input
                value={(chmod.mode & 0o7777).toString(8)}
                onChange={(e) => {
                  const v = e.target.value.trim();
                  if (!/^[0-7]{0,4}$/.test(v)) return;
                  setChmod((c) => (c ? { ...c, mode: v === "" ? 0 : parseInt(v, 8) } : c));
                }}
              />
            </label>
            {error && <pre className="error">{error}</pre>}
            <div className="form-row end">
              <button className="ghost" onClick={() => setChmod(null)}>
                Cancel
              </button>
              <button onClick={applyChmod}>Apply</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const countOf = (l: SftpEntry[]) => (l.length > 1 ? ` ${l.length} items` : "");

type SortKey = "name" | "size" | "created" | "modified" | "perms";

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Compact local date for the listing: "2026-12-03 14:05"; blank when unknown. */
function fmtDate(sec?: number | null): string {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtDateLong(sec?: number | null): string | undefined {
  return sec ? new Date(sec * 1000).toLocaleString() : undefined;
}
