// HTTP API pane: compose a request (method, URL, params, headers, body), send
// it from the Rust side (no CORS, optional self-signed TLS), and inspect the
// response (pretty body, headers, cookies, timing).

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject, type RefObject, type ChangeEvent, type ClipboardEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import CodeMirror, { EditorView } from "@uiw/react-codemirror";
import { json } from "@codemirror/lang-json";
import { xml } from "@codemirror/lang-xml";
import { html } from "@codemirror/lang-html";
import { open } from "@tauri-apps/plugin-dialog";
import { Icon, Spinner } from "./Icon";
import { api } from "./api";
import { ApiSidebar } from "./ApiSidebar";
import { ApiEnvModal } from "./ApiEnvModal";
import { AuthEditor, JwtInspector } from "./ApiAuth";
import type { ApiCollectionRec, ApiEnv, DbProfile, SshProfile } from "./types";
import {
  collData,
  findRequest,
  folderList,
  inheritedAuth,
  insertNode,
  loadHistory,
  mapTree,
  newId,
  pushHistory,
  type ApiRequestNode,
  type ApiNode,
  type HistoryEntry,
} from "./apiStore";
import { isDark } from "./settings";
import { authFromTokenRequest, looksLikeCurl, parseCurl, toCurl } from "./apiImport";
import { hasEndpoint, hasSecret, maskSecrets, maskText, redactEndpoint, redactSecrets } from "./privacy";
import { privacyExtension } from "./cmPrivacy";
import { explainFailure, generateBody } from "./apiAi";
import { renderMarkdown } from "./ai/markdown";
import { getSettings, subscribeSettings } from "./settings";
import { LOGIN_TOKENS, applyExtracts, effectiveAuth as effAuth, fillDbTemplate, routeOf, sendDraft } from "./apiRun";
import { TEST_OPS, newTest, runTests, type TestOp, type TestResult, type TestRule } from "./apiTests";
import { ApiRunner, TestResults } from "./ApiRunner";
import { SseCollector, SseView, WsView, type SseEvent } from "./ApiLive";
import {
  BODY_MODES,
  METHODS,
  emptyDraft,
  fmtBytes,
  httpAuthClear,
  httpCancel,
  isPathParam,
  vaultSecrets,
  parseSetCookies,
  requestPart,
  splitQuery,
  statusClass,
  stripSecrets,
  type ApiAuth,
  type ApiDraft,
  type ApiResponse,
  type StreamEvent,
  type BodyMode,
  type FormField,
  type KV,
  type SentRequest,
} from "./apiClient";

/** Where one tab's draft is kept. The first tab keeps the pre-tabs key. */
const FIRST_TAB = "main";
const draftKey = (paneId: string, tabId: string) =>
  `balaudeck.api.draft.${paneId}${tabId === FIRST_TAB ? "" : `.${tabId}`}`;
const tabsKey = (paneId: string) => `balaudeck.api.tabs.${paneId}`;

/** Last result per saved request / history entry, kept for this app session
 *  (memory only — responses can hold secrets, so they never touch disk). */
interface ResultSnap {
  res: ApiResponse | null;
  error: string;
  tested: TestResult[];
  extracted: { key: string; ok: boolean; note: string }[];
  sse: { events: SseEvent[]; live: boolean } | null;
  authNote: string;
  resTab: ResTab;
}
const RESULTS = new Map<string, ResultSnap>();
const SIDE_W_KEY = "balaudeck.api.sideWidth";
const SIDE_W_MIN = 180;
const SIDE_W_MAX = 560;
const REQ_H_KEY = "balaudeck.api.reqHeight";
const REQ_HIDE_KEY = "balaudeck.api.reqHidden";
const RESULTS_MAX = 60;
function keepResult(keys: string[], snap: ResultSnap) {
  for (const k of keys) {
    RESULTS.delete(k);
    RESULTS.set(k, snap);
  }
  while (RESULTS.size > RESULTS_MAX) RESULTS.delete(RESULTS.keys().next().value as string);
}

function loadDraft(storageKey: string): ApiDraft {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw) return { ...emptyDraft(), ...JSON.parse(raw) };
  } catch {
    /* corrupt/blocked — start fresh */
  }
  return emptyDraft();
}

/** What a new tab starts with. */
interface TabSeed {
  draft: ApiDraft;
  savedId?: string;
  historyId?: string;
}
/** What the tab bar needs to know about a tab. */
interface TabMeta {
  method: string;
  url: string;
  /** Saved request's name, if it is one. */
  name?: string;
  savedId?: string;
  historyId?: string;
  /** Differs from the saved request. */
  dirty: boolean;
  /** Closing it would lose something typed. */
  risky: boolean;
  /** Nothing entered yet: the next request opened can take its place. */
  blank: boolean;
  sending: boolean;
}
interface TabHandle {
  send: () => void;
  save: () => void;
  draft: () => ApiDraft;
  /** Stop a request still in flight. */
  cancel: () => void;
}

type ReqTab = "params" | "auth" | "headers" | "body" | "extract" | "tests" | "settings";

type ResTab = "body" | "headers" | "cookies" | "request" | "tests" | "events";

/** Editable key/value rows with an always-present blank row at the end. */
function KvTable<T extends KV>({
  rows,
  onChange,
  keyHint,
  valueHint,
  fileToggle,
  pathUrl,
}: {
  rows: T[];
  onChange: (rows: T[]) => void;
  keyHint: string;
  valueHint: string;
  /** Multipart: allow each row to be a file. */
  fileToggle?: boolean;
  /** Params: the request URL, to offer how a "/" in a path variable is sent. */
  pathUrl?: string;
}) {
  const all = [...rows, { key: "", value: "", enabled: true } as T];
  const set = (i: number, patch: Partial<T>) => {
    const next = all.map((r, j) => (j === i ? { ...r, ...patch } : r));
    onChange(next.filter((r, j) => j < next.length - 1 || r.key || r.value) as T[]);
  };
  const remove = (i: number) => onChange(rows.filter((_, j) => j !== i));
  return (
    <div className="api-kv">
      {all.map((r, i) => {
        const last = i === all.length - 1;
        const isFile = fileToggle && (r as FormField).isFile;
        return (
          <div key={i} className={"api-kv-row" + (r.enabled ? "" : " off")}>
            <input
              type="checkbox"
              checked={r.enabled}
              disabled={last}
              onChange={(e) => set(i, { enabled: e.target.checked } as Partial<T>)}
              aria-label="Enabled"
            />
            <input
              value={r.key}
              placeholder={keyHint}
              onChange={(e) => set(i, { key: e.target.value } as Partial<T>)}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
            {isFile ? (
              <button
                className="ghost small api-file"
                onClick={async () => {
                  const p = await open({ multiple: false });
                  if (typeof p === "string") set(i, { value: await api.localPath(p) } as Partial<T>);
                }}
                title={r.value}
              >
                <Icon name="upload" size={13} /> {r.value ? r.value.split(/[\\/]/).pop() : "Choose file…"}
              </button>
            ) : (
              <input
                className={hasSecret(r.value, r.key) ? "pv-input" : undefined}
                value={r.value}
                placeholder={valueHint}
                onChange={(e) => set(i, { value: e.target.value } as Partial<T>)}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
            )}
            {fileToggle && !last && (
              <select
                className="api-kv-type"
                value={isFile ? "file" : "text"}
                onChange={(e) => set(i, { isFile: e.target.value === "file", value: "" } as unknown as Partial<T>)}
                aria-label="Field type"
              >
                <option value="text">Text</option>
                <option value="file">File</option>
              </select>
            )}
            {pathUrl !== undefined && !last && r.value.includes("/") && isPathParam(pathUrl, r.key) && (
              <select
                className="api-kv-slash"
                value={r.rawSlash ? "raw" : "enc"}
                onChange={(e) => set(i, { rawSlash: e.target.value === "raw" || undefined } as Partial<T>)}
                aria-label="How / is sent in the URL"
                title={'How "/" in this value goes into the URL. %2F keeps it one path segment (the standard); some servers only understand a plain /.'}
              >
                <option value="enc">/ as %2F</option>
                <option value="raw">/ as is</option>
              </select>
            )}
            <button className="icon" onClick={() => remove(i)} disabled={last} title="Remove" aria-label="Remove">
              <Icon name="x" size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** Assertion rows: source, operator, expected — with an always-present add button. */
function TestsEditor({ rules, onChange }: { rules: TestRule[]; onChange: (r: TestRule[]) => void }) {
  const set = (i: number, patch: Partial<TestRule>) => onChange(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <>
      <div className="api-kv">
        {rules.map((r, i) => {
          const op = TEST_OPS.find((o) => o.id === r.op);
          return (
            <div key={i} className={"api-kv-row api-test-row" + (r.enabled ? "" : " off")}>
              <input
                type="checkbox"
                checked={r.enabled}
                onChange={(e) => set(i, { enabled: e.target.checked })}
                aria-label="Enabled"
              />
              <input
                value={r.source}
                placeholder="status, $.id, header:Name"
                list="api-test-sources"
                onChange={(e) => set(i, { source: e.target.value })}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
              <select value={r.op} onChange={(e) => set(i, { op: e.target.value as TestOp })} aria-label="Operator">
                {TEST_OPS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
              <input
                value={op?.needsValue ? r.expected : ""}
                disabled={!op?.needsValue}
                placeholder={op?.needsValue ? "expected" : ""}
                onChange={(e) => set(i, { expected: e.target.value })}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
              <button className="icon" onClick={() => onChange(rules.filter((_, j) => j !== i))} title="Remove" aria-label="Remove">
                <Icon name="x" size={13} />
              </button>
            </div>
          );
        })}
      </div>
      <datalist id="api-test-sources">
        <option value="status" />
        <option value="time" />
        <option value="size" />
        <option value="body" />
        <option value="header:Content-Type" />
        <option value="$." />
      </datalist>
      <div className="form-row">
        <button className="ghost small" onClick={() => onChange([...rules, newTest()])}>
          <Icon name="plus" size={12} /> Add test
        </button>
      </div>
      <p className="settings-hint">
        Checked after every send and by the collection runner (▶ on a collection or folder). Sources:{" "}
        <code>status</code> (<code>2xx</code> works with “equals”), <code>time</code> in ms, <code>size</code> in bytes,{" "}
        <code>body</code>, <code>header:Name</code>, or JSONPath like <code>$.data[0].id</code>.
      </p>
    </>
  );
}

function prettyBody(res: ApiResponse, contentType: string): { text: string; lang: "json" | "xml" | "html" | null } {
  const text = res.body_text ?? "";
  if (/json/i.test(contentType) || /^\s*[[{]/.test(text)) {
    try {
      return { text: JSON.stringify(JSON.parse(text), null, 2), lang: "json" };
    } catch {
      /* not valid JSON — show as-is */
    }
  }
  if (/html/i.test(contentType)) return { text, lang: "html" };
  if (/xml/i.test(contentType)) return { text, lang: "xml" };
  return { text, lang: null };
}

/** One tab: a request, its editor and its last response. Every open tab stays
 *  mounted, so requests and sockets keep running while another one is shown. */
function RequestTab({
  tabId,
  storageKey,
  active,
  seed,
  openFirst,
  envId,
  onEnvId,
  onMeta,
  handles,
  overlayRoot,
  sideOpen,
  setSideOpen,
  reqH,
  setReqH,
  reqHidden,
  hideReq,
  onHistory,
  collections,
  collectionId,
  sshProfiles,
  envs,
  onStoreChanged,
  dbProfiles,
  onOpenDb,
}: {
  tabId: string;
  storageKey: string;
  active: boolean;
  seed?: TabSeed;
  /** Fresh pane of a sidebar connection: start on its first request. */
  openFirst: boolean;
  /** The environment is the pane's, not the tab's: a login in one tab stores
   *  its token where the others read it. */
  envId?: string;
  onEnvId: (id: string | undefined) => void;
  onMeta: (tabId: string, m: TabMeta) => void;
  handles: MutableRefObject<Map<string, TabHandle>>;
  /** Dialogs go here, over the whole pane. */
  overlayRoot: RefObject<HTMLDivElement | null>;
  sideOpen: boolean;
  setSideOpen: (v: boolean) => void;
  reqH: number | null;
  setReqH: (h: number | null) => void;
  reqHidden: boolean;
  hideReq: (v: boolean) => void;
  onHistory: (h: HistoryEntry[]) => void;
  collections: ApiCollectionRec[];
  /** Pane opened from a sidebar connection: only this collection is shown. */
  collectionId?: string;
  /** For naming the SSH connection a collection routes through. */
  sshProfiles?: SshProfile[];
  envs: ApiEnv[];
  /** Reload the profile store after a collection/environment change. */
  onStoreChanged: () => Promise<void> | void;
  /** "Check in DB": the collection's linked DB connection, opened with SQL. */
  dbProfiles?: DbProfile[];
  onOpenDb?: (profileId: string, sql: string) => void;
}) {
  const [stored, setD] = useState<ApiDraft>(() =>
    seed ? { ...emptyDraft(), ...seed.draft, savedId: seed.savedId } : loadDraft(storageKey),
  );
  const d = useMemo<ApiDraft>(() => ({ ...stored, envId }), [stored, envId]);
  // The last result of this request / history entry, if there is one.
  const firstKey = seed?.historyId ?? stored.savedId;
  const [snap] = useState(() => (firstKey ? RESULTS.get(firstKey) : undefined));
  const [copied, setCopiedRaw] = useState<string | null>(null);
  const copiedTimer = useRef<number | undefined>(undefined);
  const setCopied = (m: string) => {
    setCopiedRaw(m);
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopiedRaw(null), 1600);
  };
  const visColls = collectionId ? collections.filter((c) => c.id === collectionId) : collections;
  const [reqTab, setReqTab] = useState<ReqTab>("params");
  const [resTab, setResTab] = useState<ResTab>(snap?.resTab ?? "body");
  const [pretty, setPretty] = useState(true);
  const [res, setRes] = useState<ApiResponse | null>(snap?.res ?? null);
  const [error, setError] = useState(snap?.error ?? "");
  const [sending, setSending] = useState<string | null>(null);
  const sendRef = useRef<() => void>(() => {});
  // Phones: the URL box wraps and grows so a long endpoint is editable
  // without scrolling sideways inside a one-line field.
  const [narrowUrl, setNarrowUrl] = useState(() => window.matchMedia("(max-width: 600px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 600px)");
    const on = () => setNarrowUrl(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const urlArea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = urlArea.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + 2 + "px";
  });
  const saveRef = useRef<() => void>(() => {});
  // Request/response split: request section height in px (null = automatic).
  const reqRef = useRef<HTMLDivElement>(null);
  const [reqDrag, setReqDrag] = useState(false);
  function startReqResize(e: ReactPointerEvent) {
    e.preventDefault();
    const el = reqRef.current;
    const pane = el?.parentElement;
    if (!el || !pane) return;
    const startY = e.clientY;
    const startH = el.getBoundingClientRect().height;
    // Leave the response at least ~140px.
    const maxH = Math.max(120, pane.getBoundingClientRect().height - 220);
    let h = startH;
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    setReqDrag(true);
    document.body.style.cursor = "row-resize";
    const onMove = (ev: PointerEvent) => {
      h = Math.round(Math.min(maxH, Math.max(60, startH + ev.clientY - startY)));
      setReqH(h);
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = "";
      setReqDrag(false);
      localStorage.setItem(REQ_H_KEY, String(h));
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  }
  const [envModal, setEnvModal] = useState(false);
  const [saveAs, setSaveAs] = useState<{ name: string; collId: string; folderId: string } | null>(null);
  const [extracted, setExtracted] = useState<{ key: string; ok: boolean; note: string }[]>(snap?.extracted ?? []);
  const [jwtOpen, setJwtOpen] = useState<string | null>(null);
  const [authNote, setAuthNote] = useState(snap?.authNote ?? "");
  const [tested, setTested] = useState<TestResult[]>(snap?.tested ?? []);
  // Server-sent events of the last response (text/event-stream), live while sending.
  const [sse, setSse] = useState<{ events: SseEvent[]; live: boolean } | null>(snap?.sse ?? null);
  const isWs = d.method === "WS";
  // Which saved request / history entry the result on screen belongs to.
  const [resKeys, setResKeys] = useState<string[]>(() => (firstKey ? [firstKey] : []));
  useEffect(() => {
    if (!resKeys.length || sending) return;
    if (!res && !error && !sse) return;
    keepResult(resKeys, { res, error, tested, extracted, sse, authNote, resTab });
  }, [resKeys, res, error, tested, extracted, sse, authNote, resTab, sending]);
  // AI: explanation of a failure, and the body generator bar.
  const [explain, setExplain] = useState<{ busy: boolean; text: string; err: string } | null>(null);
  const [gen, setGen] = useState<{ text: string; busy: boolean; err: string; undo: string | null } | null>(null);
  const aiOn = getSettings().ai.enabled;
  // Privacy mode blurs secrets in the editors; rebuild when settings change.
  const [pvRev, setPvRev] = useState(0);
  useEffect(() => subscribeSettings(() => setPvRev((n) => n + 1)), []);
  const pvExt = useMemo(() => privacyExtension(), [pvRev]);

  const saved = d.savedId ? findRequest(collections, d.savedId) : null;
  // A collection may route its requests through an SSH connection.
  const routeColl = saved?.coll ?? (collectionId ? visColls[0] : undefined);
  const viaSsh = routeColl?.via_ssh_profile_id || null;
  const viaProfile = viaSsh ? sshProfiles?.find((p) => p.id === viaSsh) : undefined;
  const viaName = viaSsh ? viaProfile?.name || (viaProfile ? `${viaProfile.user}@${viaProfile.host}` : "missing SSH") : null;
  const dbLinkId = routeColl ? collData(routeColl).dbProfileId ?? null : null;
  const dbLink = dbLinkId ? dbProfiles?.find((p) => p.id === dbLinkId) : undefined;
  const [dbNote, setDbNote] = useState("");
  function checkInDb() {
    if (!res || !dbLink || !onOpenDb || !routeColl) return;
    const tpl = collData(routeColl).dbQuery?.trim() || "SELECT 1;";
    const vars: Record<string, string> = {};
    for (const v of env?.vars ?? []) if (v.enabled && !v.secret) vars[v.key] = v.value;
    const { sql, missing } = fillDbTemplate(tpl, res, vars);
    setDbNote(missing.length ? `Not filled: ${missing.map((m) => `{{${m}}}`).join(", ")}` : "");
    onOpenDb(dbLink.id, sql);
  }
  // Key order differs after a round-trip through the backend (serde sorts
  // object keys), so compare with sorted keys or Save never clears the dot.
  const dirty = !!saved && stableJson(requestPart(saved.node.draft)) !== stableJson(requestPart(d));
  const env = envs.find((e) => e.id === d.envId) ?? null;

  const update = (patch: Partial<ApiDraft>) => setD((p) => ({ ...p, ...patch }));

  // A relaunched pane restores its draft with secrets blanked. If that is the
  // saved request unchanged apart from those blanks, take the saved copy back
  // (secrets included) so it sends as-is and doesn't show as modified.
  const savedDraft = saved?.node.draft;
  const reconciled = useRef<string | null>(null);
  useEffect(() => {
    if (!savedDraft || !d.savedId || reconciled.current === d.savedId) return;
    reconciled.current = d.savedId;
    if (!dirty) return;
    if (stableJson(requestPart(stripSecrets(savedDraft))) !== stableJson(requestPart(stripSecrets(d)))) return;
    setD((p) => ({ ...requestPart(savedDraft), envId: p.envId, savedId: p.savedId }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedDraft, d.savedId]);

  // The saved request changed elsewhere (another tab saved it, "Use as auth"
  // reset it): a tab without its own edits follows, instead of showing the old
  // version as an unsaved change.
  const prevSaved = useRef(savedDraft);
  useEffect(() => {
    const prev = prevSaved.current;
    prevSaved.current = savedDraft;
    if (!prev || !savedDraft || prev === savedDraft) return;
    if (stableJson(requestPart(prev)) !== stableJson(requestPart(d))) return;
    setD((p) => ({ ...requestPart(savedDraft), envId: p.envId, savedId: p.savedId }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedDraft]);

  // Persist the draft (credential-looking values blanked) so it survives a relaunch.
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(stripSecrets(d)));
      } catch {
        /* quota/private mode */
      }
    }, 400);
    return () => clearTimeout(t);
  }, [d, storageKey]);

  // Opening a connection with a fresh pane: start on its first request.
  const firstOpened = useRef(false);
  useEffect(() => {
    if (!openFirst || firstOpened.current || !collectionId || !visColls[0]) return;
    firstOpened.current = true;
    if (d.savedId || d.url.trim()) return;
    const first = (function find(items: ApiNode[]): ApiRequestNode | null {
      for (const n of items) {
        if (n.type === "request") return n;
        const f = find(n.items);
        if (f) return f;
      }
      return null;
    })(collData(visColls[0]).items);
    if (first) setD({ ...emptyDraft(), ...first.draft, envId: d.envId, savedId: first.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectionId, visColls[0]?.id]);

  async function send() {
    if (sending || isWs) return;
    if (!d.url.trim()) {
      setError("Enter a URL first.");
      return;
    }
    const id = crypto.randomUUID();
    setKept(now); // it goes to the history, so closing the tab loses nothing
    setSending(id);
    setError("");
    setExtracted([]);
    setTested([]);
    setExplain(null);
    setDbNote("");
    setAuthNote("");
    setSse(null);
    const col = new SseCollector();
    let streamed = false;
    try {
      const r = await sendWithAuth(id, (e) => {
        if (e.kind === "open") {
          streamed = true;
          setRes(null);
          setSse({ events: [], live: true });
          setResTab("events");
        } else if (e.kind === "chunk") {
          col.push(e.text);
          setSse({ events: [...col.events], live: true });
        } else if (e.kind === "closed") {
          setSse({ events: [...col.events], live: false });
        }
      });
      if (streamed) setSse({ events: [...col.events], live: false });
      setRes(r);
      const t = runTests(d.tests, r);
      setTested(t);
      if (t.length && t.some((x) => !x.ok)) setResTab("tests");
      const hist = pushHistory({ method: d.method, url: d.url, status: r.status, ms: r.time_ms, draft: d });
      onHistory(hist);
      setResKeys([...(d.savedId ? [d.savedId] : []), hist[0].id]);
      await runExtracts(r);
    } catch (e) {
      setRes(null);
      setError(String(e));
      const hist = pushHistory({ method: d.method, url: d.url, status: null, ms: null, draft: d });
      onHistory(hist);
      setResKeys([...(d.savedId ? [d.savedId] : []), hist[0].id]);
    } finally {
      setSending(null);
    }
  }
  sendRef.current = send;

  // Tell the tab bar about this tab, and take its shortcuts.
  const now = useMemo(() => stableJson(requestPart(d)), [d]);
  const [kept, setKept] = useState(() => (seed ? now : ""));
  const blank = !d.savedId && now === BLANK;
  const risky = saved ? dirty : !blank && now !== kept;
  const savedName = saved?.node.name;
  useEffect(() => {
    onMeta(tabId, {
      method: d.method,
      url: d.url,
      name: savedName,
      savedId: d.savedId,
      historyId: seed?.historyId,
      dirty,
      risky,
      blank,
      sending: !!sending,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, d.method, d.url, savedName, d.savedId, dirty, risky, blank, !!sending]);
  useEffect(() => {
    handles.current.set(tabId, {
      send: () => sendRef.current(),
      save: () => saveRef.current(),
      draft: () => d,
      cancel: () => {
        if (sending) void httpCancel(sending);
      },
    });
  });
  useEffect(() => {
    const map = handles.current;
    return () => void map.delete(tabId);
  }, [handles, tabId]);

  const effectiveAuth = (draft: ApiDraft, savedId?: string) => effAuth(collections, draft, savedId);

  async function sendWithAuth(id: string, onEvent?: (e: StreamEvent) => void): Promise<ApiResponse> {
    const { res: r, note } = await sendDraft(id, d, collections, routeOf(routeColl), onEvent);
    if (note) setAuthNote(note);
    return r;
  }

  async function runExtracts(r: ApiResponse) {
    const out = await applyExtracts(d, r);
    setExtracted(out);
    if (out.some((x) => x.ok)) await onStoreChanged();
  }

  async function runExplain() {
    if (!aiOn) {
      setExplain({ busy: false, text: "", err: "Turn on the AI assistant in Settings → AI first." });
      return;
    }
    setExplain({ busy: true, text: "", err: "" });
    try {
      const text = await explainFailure(d, res, error);
      setExplain({ busy: false, text, err: "" });
    } catch (e) {
      setExplain({ busy: false, text: "", err: String(e) });
    }
  }

  async function runGenerate() {
    if (!gen || !gen.text.trim() || gen.busy) return;
    if (!aiOn) {
      setGen({ ...gen, err: "Turn on the AI assistant in Settings → AI first." });
      return;
    }
    setGen({ ...gen, busy: true, err: "" });
    try {
      const body = await generateBody(d, gen.text, res);
      const before = d.bodyText;
      update({ bodyText: body, bodyMode: d.bodyMode === "text" || d.bodyMode === "xml" ? d.bodyMode : "json" });
      setGen({ text: "", busy: false, err: "", undo: gen.undo ?? before });
    } catch (e) {
      setGen({ ...gen, busy: false, err: String(e) });
    }
  }

  async function save() {
    if (saved) {
      const auth = await vaultSecrets(d.auth ?? { type: "inherit" }, saved.node.id);
      const draft = requestPart({ ...d, auth });
      update({ auth });
      const items = mapTree(collData(saved.coll).items, (n) =>
        n.id === saved.node.id && n.type === "request" ? { ...n, draft } : n,
      );
      await api.apiCollectionSave({ ...saved.coll, data: { ...collData(saved.coll), items }, updated_at: Date.now() });
      await onStoreChanged();
      return;
    }
    openSaveAs();
  }
  saveRef.current = save;

  /** Make this (working) token request the collection's auth, so the other
   *  requests inherit it instead of each carrying their own. */
  async function useAsCollectionAuth() {
    if (!saved) return;
    const { confirm } = await import("@tauri-apps/plugin-dialog");
    const { auth, summary } = authFromTokenRequest(d, saved.node.id, res?.body_text);
    const others = (function count(items: ApiNode[]): number {
      return items.reduce((n, x) => n + (x.type === "folder" ? count(x.items) : x.id === saved.node.id ? 0 : 1), 0);
    })(collData(saved.coll).items);
    const ok = await confirm(
      `Set the auth of collection "${saved.coll.name}" to:\n${summary}\n\n` +
        `The other ${others} request(s) in it will be set to "Inherit" so they all use it. ` +
        `This request itself keeps working without it.`,
      { title: "Use as collection auth", kind: "info", okLabel: "Use as auth" },
    );
    if (!ok) return;
    try {
      const vaulted = await vaultSecrets(auth, saved.coll.id);
      const own = d.auth?.type === "inherit" || !d.auth ? ({ type: "none" } as ApiAuth) : d.auth;
      const items = mapTree(collData(saved.coll).items, (n) =>
        n.type !== "request"
          ? n
          : n.id === saved.node.id
            ? { ...n, draft: { ...n.draft, auth: own } }
            : { ...n, draft: { ...n.draft, auth: { type: "inherit" } } },
      );
      await api.apiCollectionSave({ ...saved.coll, data: { ...collData(saved.coll), auth: vaulted, items }, updated_at: Date.now() });
      if (own !== d.auth) update({ auth: own });
      await onStoreChanged();
      setCopied("Auth set");
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }

  function openSaveAs() {
    let name = "New request";
    try {
      const u = new URL(d.url.includes("://") ? d.url : `http://${d.url}`);
      name = `${d.method} ${u.pathname.split("/").filter(Boolean).pop() ?? u.host}`;
    } catch {
      /* keep default */
    }
    setSaveAs({ name, collId: visColls[0]?.id ?? "__new", folderId: "" });
  }

  async function doSaveAs() {
    if (!saveAs) return;
    let coll = collections.find((c) => c.id === saveAs.collId);
    if (!coll) coll = await api.apiCollectionSave({ id: "", name: "My collection", data: { items: [] }, updated_at: Date.now() });
    const nodeId = newId();
    const auth = await vaultSecrets(d.auth ?? { type: "inherit" }, nodeId);
    const node: ApiRequestNode = { type: "request", id: nodeId, name: saveAs.name.trim() || "Untitled", draft: requestPart({ ...d, auth }) };
    update({ auth });
    const items = insertNode(collData(coll).items, saveAs.folderId || null, node);
    await api.apiCollectionSave({ ...coll, data: { ...collData(coll), items }, updated_at: Date.now() });
    update({ savedId: node.id });
    setSaveAs(null);
    setSideOpen(true);
    await onStoreChanged();
  }

  function moveQueryToParams() {
    const s = splitQuery(d.url);
    if (s && s.params.length) {
      update({ url: s.url, params: [...d.params, ...s.params] });
      setReqTab("params");
    }
  }

  const contentType = useMemo(
    () => res?.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "",
    [res],
  );
  const shown = useMemo(() => (res ? prettyBody(res, contentType) : null), [res, contentType]);
  const cookies = useMemo(() => (res ? parseSetCookies(res.headers) : []), [res]);
  const dark = isDark();
  const count = (rows: KV[]) => rows.filter((r) => r.enabled && r.key).length;

  const bodyLang = d.bodyMode === "json" ? [json()] : d.bodyMode === "xml" ? [xml()] : [];
  const resLang =
    pretty && shown?.lang === "json" ? [json()] : pretty && shown?.lang === "xml" ? [xml()] : pretty && shown?.lang === "html" ? [html()] : [];

  const urlProps = {
    className: "api-url" + (hasSecret(d.url) || hasEndpoint(d.url) ? " pv-input" : ""),
    value: d.url,
    placeholder: isWs ? "wss://echo.example.com/socket" : "https://api.example.com/v1/items",
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => update({ url: e.target.value.replace(/[\r\n]+/g, "") }),
    onPaste: (e: ClipboardEvent<HTMLElement>) => {
      // Pasting a whole curl command fills the request from it.
      const t = e.clipboardData.getData("text");
      if (!looksLikeCurl(t)) return;
      e.preventDefault();
      try {
        const p = parseCurl(t);
        update({ ...p, envId: d.envId, savedId: d.savedId, extracts: d.extracts });
        setCopied("Imported from cURL");
      } catch (err) {
        setError(String(err instanceof Error ? err.message : err));
      }
    },
    onBlur: moveQueryToParams,
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        moveQueryToParams();
        setTimeout(() => sendRef.current(), 0);
      }
    },
    spellCheck: false,
    autoCapitalize: "off",
    autoCorrect: "off",
    "aria-label": "URL",
  };
  return (
    <>
    <div className="api-pane" style={active ? undefined : { display: "none" }}>
      <div className="api-crumbs">
        <button className={"icon" + (sideOpen ? " on" : "")} title="Collections & history" onClick={() => setSideOpen(!sideOpen)}>
          <Icon name="menu" size={14} />
        </button>
        <span className="api-crumb-path">
          {saved ? (
            <>
              {[saved.coll.name, ...saved.path].map((p, i) => (
                <span key={i} className="api-crumb-dim">
                  {maskText(p)} /{" "}
                </span>
              ))}
              {maskText(saved.node.name)}
              {dirty && <span className="api-dirty" title="Unsaved changes"> •</span>}
            </>
          ) : (
            <span className="api-crumb-dim">Unsaved request</span>
          )}
        </span>
        <select
          className="api-env"
          value={d.envId ?? ""}
          onChange={(e) => (e.target.value === "__manage" ? setEnvModal(true) : onEnvId(e.target.value || undefined))}
          aria-label="Environment"
          title="Environment for {{variables}}"
        >
          <option value="">No environment</option>
          {envs.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
          <option value="__manage">Manage environments…</option>
        </select>
        {viaName && (
          <span className="api-via" title="Requests go through this SSH connection (set in Edit HTTP API)">
            <Icon name="tunnel" size={12} /> {maskText(viaName)}
          </span>
        )}
        <div className="api-actions" role="group" aria-label="Request actions">
          <button onClick={() => setJwtOpen("")} title="Decode a JWT">
            <Icon name="lock" size={13} />
            <span className="api-act-label">JWT</span>
          </button>
          <button
            className={copied ? "done" : undefined}
            title="Copy as cURL (paste a curl command into the URL box to import one)"
            onClick={() => {
              void navigator.clipboard.writeText(toCurl(d, effectiveAuth(d, d.savedId))).then(() => setCopied("Copied"));
            }}
          >
            <Icon name={copied ? "check" : "terminal"} size={13} />
            <span className="api-act-label">{copied ?? "cURL"}</span>
          </button>
          {saved && (
            <button onClick={() => void useAsCollectionAuth()} title="Use this token request as the collection's auth (other requests inherit it)">
              <Icon name="layers" size={13} />
              <span className="api-act-label">Use as auth</span>
            </button>
          )}
          <button className={"save" + (dirty || !saved ? " hot" : "")} onClick={save} title="Save (⌘S)">
            <Icon name="save" size={13} />
            <span className="api-act-label">{saved ? "Save" : "Save…"}</span>
          </button>
          {saved && (
            <button onClick={openSaveAs} title="Save a copy">
              <Icon name="copy" size={13} />
              <span className="api-act-label">Save as…</span>
            </button>
          )}
        </div>
      </div>
      <div className="api-urlbar">
        <select
          className={"api-method m-" + d.method.toLowerCase()}
          value={d.method}
          onChange={(e) => update({ method: e.target.value })}
          aria-label="Method"
        >
          {METHODS.map((m) => (
            <option key={m}>{m}</option>
          ))}
          <option value="WS">WS</option>
        </select>
        {narrowUrl ? (
          <textarea ref={urlArea} rows={1} enterKeyHint="send" {...urlProps} />
        ) : (
          <input {...urlProps} />
        )}
        {isWs ? null : sending ? (
          <button className="ghost" onClick={() => httpCancel(sending)}>
            <Spinner size={13} /> {sse?.live ? "Stop" : "Cancel"}
          </button>
        ) : (
          <button className="primary api-send" onClick={send} title="Send (⌘↵)">
            <Icon name="play" size={13} /> Send
          </button>
        )}
      </div>

      <div className="api-req-head">
      <div className="seg api-tabs" role="tablist">
        {(
          [
            ["params", `Params${count(d.params) ? ` ${count(d.params)}` : ""}`],
            ["auth", `Auth${d.auth && d.auth.type !== "inherit" && d.auth.type !== "none" ? " •" : ""}`],
            ["headers", `Headers${count(d.headers) ? ` ${count(d.headers)}` : ""}`],
            ["body", `Body${d.bodyMode !== "none" ? " •" : ""}`],
            ["extract", `Extract${d.extracts.filter((x) => x.enabled && x.key).length ? ` ${d.extracts.filter((x) => x.enabled && x.key).length}` : ""}`],
            ["tests", `Tests${(d.tests ?? []).filter((t) => t.enabled).length ? ` ${(d.tests ?? []).filter((t) => t.enabled).length}` : ""}`],
            ["settings", "Settings"],
          ] as [ReqTab, string][]
        ).map(([id, label]) => (
          <button
            key={id}
            className={reqTab === id && !reqHidden ? "on" : ""}
            onClick={() => {
              setReqTab(id);
              if (reqHidden) hideReq(false);
            }}
            role="tab"
          >
            {label}
          </button>
        ))}
      </div>
        <button
          className="icon api-req-toggle"
          onClick={() => hideReq(!reqHidden)}
          title={reqHidden ? "Show request details" : "Hide request details (more room for the response)"}
          aria-expanded={!reqHidden}
        >
          <Icon name={reqHidden ? "chevronDown" : "chevronUp"} size={16} />
        </button>
      </div>

      {!reqHidden && (
      <>
      <div
        className="api-req"
        ref={reqRef}
        style={reqH ? { height: reqH, maxHeight: "none", flex: "0 0 auto" } : undefined}
      >
        {reqTab === "params" && (
          <KvTable
            rows={d.params}
            onChange={(params) => update({ params })}
            keyHint="Param"
            valueHint="Value"
            pathUrl={d.url}
          />
        )}
        {reqTab === "headers" && (
          <KvTable rows={d.headers} onChange={(headers) => update({ headers })} keyHint="Header" valueHint="Value" />
        )}
        {reqTab === "body" && (
          <>
            <div className="api-body-modes">
              {BODY_MODES.map((m) => (
                <label key={m.id} className={"api-chip" + (d.bodyMode === m.id ? " on" : "")}>
                  <input
                    type="radio"
                    name={`body-${storageKey}`}
                    checked={d.bodyMode === m.id}
                    onChange={() =>
                      update({
                        bodyMode: m.id as BodyMode,
                        // GraphQL goes over POST.
                        ...(m.id === "graphql" && (d.method === "GET" || d.method === "HEAD") ? { method: "POST" } : {}),
                      })
                    }
                  />
                  {m.label}
                </label>
              ))}
              {d.bodyMode === "json" && (
                <button
                  className="ghost small"
                  onClick={() => {
                    try {
                      update({ bodyText: JSON.stringify(JSON.parse(d.bodyText), null, 2) });
                    } catch (e) {
                      setError(`Body isn't valid JSON: ${(e as Error).message}`);
                    }
                  }}
                >
                  Beautify
                </button>
              )}
              {(d.bodyMode === "json" || d.bodyMode === "text" || d.bodyMode === "xml" || d.bodyMode === "none") && !gen && (
                <button className="ghost small" onClick={() => setGen({ text: "", busy: false, err: "", undo: null })} title="Write the body with AI">
                  <Icon name="sparkles" size={12} /> Generate
                </button>
              )}
            </div>
            {gen && (
              <div className="sql-ai-bar api-ai-bar">
                <Icon name="sparkles" size={13} />
                <input
                  autoFocus
                  value={gen.text}
                  disabled={gen.busy}
                  placeholder={d.bodyText.trim() ? "Change it, e.g. “add an address object”…" : "Describe the body, e.g. “create a customer with 2 orders”…"}
                  onChange={(e) => setGen({ ...gen, text: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void runGenerate();
                    } else if (e.key === "Escape") setGen(null);
                  }}
                  spellCheck={false}
                />
                {gen.busy && <Spinner size={13} />}
                {gen.undo !== null && !gen.busy && (
                  <button
                    className="ghost small"
                    title="Put the previous body back"
                    onClick={() => {
                      update({ bodyText: gen.undo ?? "" });
                      setGen({ ...gen, undo: null });
                    }}
                  >
                    Undo
                  </button>
                )}
                <button className="icon" onClick={() => setGen(null)} title="Close (Esc)">
                  <Icon name="x" size={13} />
                </button>
                {gen.err && <span className="sql-ai-err">{gen.err}</span>}
                <span className="api-ai-note">Secrets and tokens are replaced with &lt;redacted&gt; before anything is sent to the AI.</span>
              </div>
            )}
            {(d.bodyMode === "json" || d.bodyMode === "text" || d.bodyMode === "xml") && (
              <div className="api-editor">
                <CodeMirror
                  value={d.bodyText}
                  onChange={(v) => update({ bodyText: v })}
                  theme={dark ? "dark" : "light"}
                  height="100%"
                  basicSetup={{ foldGutter: true, highlightActiveLine: true }}
                  extensions={[...bodyLang, EditorView.lineWrapping, pvExt]}
                />
              </div>
            )}
            {d.bodyMode === "graphql" && (
              <div className="api-gql">
                <div className="api-gql-col">
                  <span className="api-gql-label">Query</span>
                  <div className="api-editor">
                    <CodeMirror
                      value={d.bodyText}
                      onChange={(v) => update({ bodyText: v })}
                      theme={dark ? "dark" : "light"}
                      height="100%"
                      placeholder={"query GetItem($id: ID!) {\n  item(id: $id) { id name }\n}"}
                      basicSetup={{ foldGutter: true, highlightActiveLine: true }}
                      extensions={[EditorView.lineWrapping, pvExt]}
                    />
                  </div>
                </div>
                <div className="api-gql-col">
                  <span className="api-gql-label">Variables (JSON)</span>
                  <div className="api-editor">
                    <CodeMirror
                      value={d.gqlVars ?? ""}
                      onChange={(v) => update({ gqlVars: v })}
                      theme={dark ? "dark" : "light"}
                      height="100%"
                      placeholder={'{ "id": "{{item_id}}" }'}
                      basicSetup={{ foldGutter: true, highlightActiveLine: true }}
                      extensions={[json(), EditorView.lineWrapping, pvExt]}
                    />
                  </div>
                </div>
              </div>
            )}
            {d.bodyMode === "form" && (
              <KvTable rows={d.form} onChange={(form) => update({ form })} keyHint="Key" valueHint="Value" />
            )}
            {d.bodyMode === "multipart" && (
              <KvTable
                rows={d.multipart}
                onChange={(multipart) => update({ multipart })}
                keyHint="Field"
                valueHint="Value"
                fileToggle
              />
            )}
            {d.bodyMode === "binary" && (
              <button
                className="ghost"
                onClick={async () => {
                  const p = await open({ multiple: false });
                  if (typeof p === "string") update({ binaryPath: await api.localPath(p) });
                }}
              >
                <Icon name="upload" size={14} /> {d.binaryPath ? d.binaryPath.split(/[\\/]/).pop() : "Choose file…"}
              </button>
            )}
            {d.bodyMode === "none" && <p className="settings-hint">This request has no body.</p>}
          </>
        )}
        {reqTab === "extract" && (
          <>
            <KvTable
              rows={d.extracts}
              onChange={(extracts) => update({ extracts })}
              keyHint="variable"
              valueHint="$.access_token  or  header:X-Request-Id"
            />
            <p className="settings-hint">
              After each response, store a value into the selected environment
              {env ? (
                <>
                  {" "}(<b>{maskText(env.name)}</b>)
                </>
              ) : (
                " (pick one above)"
              )}
              , then use it as <code>{"{{variable}}"}</code> in other requests. JSONPath like{" "}
              <code>$.data.items[0].id</code>, or <code>header:Name</code> for a response header.
            </p>
          </>
        )}
        {reqTab === "tests" && <TestsEditor rules={d.tests ?? []} onChange={(tests) => update({ tests })} />}
        {reqTab === "auth" && (
          <>
            <AuthEditor
              auth={d.auth ?? { type: "inherit" }}
              onChange={(auth) => update({ auth })}
              collections={collections}
              selfId={d.savedId}
              inheritedFrom={(() => {
                const h = inheritedAuth(collections, d.savedId);
                return h ? `the ${h.from} auth (${h.auth.type.replace("_", " ")})` : undefined;
              })()}
            />
            {["oauth2", "login", "inherit"].includes(effectiveAuth(d, d.savedId).type) && (
              <button
                className="ghost small"
                onClick={async () => {
                  await httpAuthClear();
                  LOGIN_TOKENS.clear();
                  setAuthNote("Cached tokens cleared — the next send gets a new one");
                }}
              >
                <Icon name="refresh" size={12} /> Forget cached tokens
              </button>
            )}
          </>
        )}
        {reqTab === "settings" && (
          <div className="api-settings">
            <label>
              Timeout (seconds, 0 = none)
              <input
                type="number"
                min={0}
                value={d.timeoutSecs}
                onChange={(e) => update({ timeoutSecs: Number(e.target.value) })}
              />
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={d.followRedirects}
                onChange={(e) => update({ followRedirects: e.target.checked })}
              />
              Follow redirects
            </label>
            <label className="check-row">
              <input type="checkbox" checked={d.insecure} onChange={(e) => update({ insecure: e.target.checked })} />
              Allow self-signed / invalid TLS certificates
            </label>
          </div>
        )}
      </div>
      <div
        className={"api-split-resizer" + (reqDrag ? " dragging" : "")}
        onPointerDown={startReqResize}
        onDoubleClick={() => {
          setReqH(null);
          localStorage.removeItem(REQ_H_KEY);
        }}
        title="Drag to resize · double-click to reset"
      />
      </>
      )}

      {error && <pre className="error">{maskSecrets(error)}</pre>}
      {error && !explain && (
        <div className="form-row">
          <button className="ghost small" onClick={runExplain}>
            <Icon name="sparkles" size={12} /> Explain this error
          </button>
        </div>
      )}
      {explain && (
        <div className="api-ai-explain">
          <div className="api-ai-explain-head">
            <Icon name="sparkles" size={13} /> AI explanation
            {explain.busy && <Spinner size={12} />}
            <button className="icon" onClick={() => setExplain(null)} title="Close">
              <Icon name="x" size={12} />
            </button>
          </div>
          {explain.err && <p className="sql-ai-err">{explain.err}</p>}
          {explain.text && <div className="api-ai-explain-body">{renderMarkdown(explain.text)}</div>}
          {!explain.busy && !explain.err && (
            <p className="api-ai-note">Sent with secrets and tokens replaced by &lt;redacted&gt;.</p>
          )}
        </div>
      )}

      {isWs && (
        <div className="api-res">
          <WsView key={tabId + (d.savedId ?? "")} draft={d} collections={collections} route={routeOf(routeColl)} viaName={viaName} />
        </div>
      )}
      <div className="api-res" style={isWs ? { display: "none" } : undefined}>
        {!res && !sending && !sse && <p className="empty">Send a request to see the response here. ⌘↵ sends.</p>}
        {!res && sse && <SseView events={sse.events} live={sse.live} />}
        {sending && !res && !sse && (
          <p className="empty">
            <Spinner size={14} /> Sending…
          </p>
        )}
        {res && (
          <>
            {res.via && (
              <div className="api-extracted">
                <span className="api-chip on" title="Sent through an SSH tunnel; the address was resolved on that server">
                  <Icon name="tunnel" size={11} /> via {maskText(res.via)}
                </span>
              </div>
            )}
            {dbNote && (
              <div className="api-extracted">
                <span className="api-chip" title="Check in DB: placeholders the response / environment didn't have">
                  <Icon name="database" size={11} /> {dbNote}
                </span>
              </div>
            )}
            {extracted.length > 0 && (
              <div className="api-extracted">
                {extracted.map((x, i) => (
                  <span key={i} className={"api-chip" + (x.ok ? " on" : " bad")} title={redactSecrets(x.note)}>
                    {x.ok ? "✓" : "✗"} {x.key} {x.ok ? "set" : `— ${x.note}`}
                  </span>
                ))}
              </div>
            )}
            <div className="api-res-head">
            <div className="api-res-meta">
              <span className={"api-status " + statusClass(res.status)}>
                {res.status} {res.status_text}
              </span>
              <span>{res.time_ms} ms</span>
              <span>
                {fmtBytes(res.size)}
                {res.truncated ? " (truncated)" : ""}
              </span>
              <span className="api-res-ver">{res.http_version.replace("HTTP/", "HTTP ")}</span>
              {(res.auth_info || authNote) && (
                <span className="api-chip on api-auth-chip" title="Auth">
                  <Icon name="lock" size={11} /> {authNote || res.auth_info}
                </span>
              )}
              {tested.length > 0 && (
                <button
                  className={"api-test-badge " + (tested.every((t) => t.ok) ? "ok" : "bad")}
                  onClick={() => setResTab("tests")}
                  title="Test results"
                >
                  {tested.every((t) => t.ok) ? "✓" : "✗"} {tested.filter((t) => t.ok).length}/{tested.length} tests
                </button>
              )}
              {sending && <Spinner size={13} />}
              {dbLink && onOpenDb && (
                <button
                  className="ghost small"
                  onClick={checkInDb}
                  title={`Open ${dbLink.name || dbLink.host} with the collection's query, filled from this response`}
                >
                  <Icon name="database" size={12} /> Check in DB
                </button>
              )}
              {res.status >= 400 && !explain && (
                <button className="ghost small" onClick={runExplain} title="Ask the AI why this failed">
                  <Icon name="sparkles" size={12} /> Explain
                </button>
              )}
            </div>
            <div className="seg api-tabs">
              {(
                [
                  ["body", "Body"],
                  ["headers", `Headers ${res.headers.length}`],
                  ["cookies", `Cookies${cookies.length ? ` ${cookies.length}` : ""}`],
                  ...(res.request ? ([["request", "Request"]] as [ResTab, string][]) : []),
                  ...(tested.length
                    ? ([["tests", `Tests ${tested.filter((t) => t.ok).length}/${tested.length}`]] as [ResTab, string][])
                    : []),
                  ...(sse ? ([["events", `Events ${sse.events.length}`]] as [ResTab, string][]) : []),
                ] as [ResTab, string][]
              ).map(([id, label]) => (
                <button key={id} className={resTab === id ? "on" : ""} onClick={() => setResTab(id)}>
                  {label}
                </button>
              ))}
            </div>
            </div>
            {resTab === "body" && (
              <>
                {res.body_text !== null ? (
                  <>
                    <div className="api-body-modes">
                      <label className={"api-chip" + (pretty ? " on" : "")}>
                        <input type="radio" checked={pretty} onChange={() => setPretty(true)} />
                        Pretty
                      </label>
                      <label className={"api-chip" + (!pretty ? " on" : "")}>
                        <input type="radio" checked={!pretty} onChange={() => setPretty(false)} />
                        Raw
                      </label>
                      <button
                        className="ghost small"
                        onClick={() => navigator.clipboard.writeText(pretty ? shown!.text : res.body_text ?? "")}
                      >
                        <Icon name="copy" size={13} /> Copy
                      </button>
                    </div>
                    <div className="api-editor api-res-body">
                      <CodeMirror
                        value={pretty ? shown!.text : res.body_text}
                        readOnly
                        editable={false}
                        theme={dark ? "dark" : "light"}
                        height={narrowUrl ? "auto" : "100%"}
                        basicSetup={{ foldGutter: true, highlightActiveLine: false }}
                        extensions={[...resLang, EditorView.lineWrapping, pvExt]}
                      />
                    </div>
                  </>
                ) : /^image\//i.test(contentType) ? (
                  <img className="api-img" alt="Response" src={`data:${contentType};base64,${res.body_base64}`} />
                ) : (
                  <p className="empty">Binary response ({fmtBytes(res.size)}, {contentType || "unknown type"}).</p>
                )}
              </>
            )}
            {resTab === "events" && sse && <SseView events={sse.events} live={sse.live} />}
            {resTab === "headers" && (
              <table className="api-htable">
                <tbody>
                  {res.headers.map(([k, v], i) => (
                    <tr key={i}>
                      <td>{k}</td>
                      <td>{maskSecrets(v, k)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {resTab === "tests" && (
              <TestResults results={tested} />
            )}
            {resTab === "request" && res.request && <SentRequestView req={res.request} />}
            {resTab === "cookies" &&
              (cookies.length ? (
                <table className="api-htable">
                  <tbody>
                    {cookies.map((c, i) => (
                      <tr key={i}>
                        <td>{c.name}</td>
                        <td>
                          {maskSecrets(c.value, "cookie")}
                          {c.attrs && <div className="api-cookie-attrs">{c.attrs}</div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="empty">No cookies set by this response.</p>
              ))}
          </>
        )}
      </div>
    </div>
      {overlayRoot.current &&
        createPortal(
          <>
            {jwtOpen !== null && <JwtInspector initial={jwtOpen} onClose={() => setJwtOpen(null)} />}
            {envModal && (
              <ApiEnvModal
                envs={envs}
                initialId={d.envId}
                onClose={() => setEnvModal(false)}
                onChanged={async (selectId) => {
                  await onStoreChanged();
                  if (selectId) onEnvId(selectId);
                }}
              />
            )}
            {saveAs && (
              <div className="pane-overlay" onClick={() => setSaveAs(null)}>
                <div className="modal" onClick={(e) => e.stopPropagation()}>
                  <h3>Save request</h3>
                  <label className="api-form-row">
                    Name
                    <input autoFocus value={saveAs.name} onChange={(e) => setSaveAs({ ...saveAs, name: e.target.value })} />
                  </label>
                  <label className="api-form-row">
                    Collection
                    <select value={saveAs.collId} onChange={(e) => setSaveAs({ ...saveAs, collId: e.target.value, folderId: "" })}>
                      {visColls.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                      {!collectionId && <option value="__new">+ New collection</option>}
                    </select>
                  </label>
                  {(() => {
                    const c = collections.find((x) => x.id === saveAs.collId);
                    const folders = c ? folderList(collData(c).items) : [];
                    return folders.length ? (
                      <label className="api-form-row">
                        Folder
                        <select value={saveAs.folderId} onChange={(e) => setSaveAs({ ...saveAs, folderId: e.target.value })}>
                          <option value="">(top level)</option>
                          {folders.map((f) => (
                            <option key={f.id} value={f.id}>
                              {"\u00a0\u00a0".repeat(f.depth)}
                              {f.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null;
                  })()}
                  <p className="settings-hint">
                    Saved requests are stored with your connections (and in encrypted backups). Put tokens and passwords in
                    an environment's <Icon name="lock" size={11} /> secret variables instead of typing them here.
                  </p>
                  <div className="form-row end">
                    <button className="ghost" onClick={() => setSaveAs(null)}>
                      Cancel
                    </button>
                    <button onClick={doSaveAs}>
                      <Icon name="save" size={13} /> Save
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>,
          overlayRoot.current,
        )}
    </>
  );
}

/** JSON with object keys sorted (arrays keep their order). */
function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x as Record<string, unknown>).sort().map((k) => [k, (x as Record<string, unknown>)[k]]))
      : x,
  );
}

const BLANK = stableJson(requestPart(emptyDraft()));

interface TabsState {
  ids: string[];
  active: string;
}
function loadTabs(paneId: string): TabsState | null {
  try {
    const v = JSON.parse(localStorage.getItem(tabsKey(paneId)) || "null") as TabsState | null;
    if (v && Array.isArray(v.ids) && v.ids.length) return { ids: v.ids, active: v.ids.includes(v.active) ? v.active : v.ids[0] };
  } catch {
    /* corrupt/blocked: one tab */
  }
  return null;
}

/** Short tab title: the saved name, else the end of the URL. */
function tabLabel(m: TabMeta | undefined): string {
  if (!m) return "Request";
  if (m.name) return m.name;
  const url = m.url.trim();
  if (!url) return "New request";
  const path = url.replace(/^[a-z]+:\/\//i, "").replace(/[?#].*$/, "");
  return path.split("/").filter(Boolean).pop() ?? url;
}

/** The HTTP API pane: collections on the left, open requests as tabs. */
export function ApiPanel({
  paneId,
  onTitle,
  collections,
  collectionId,
  sshProfiles,
  envs,
  onStoreChanged,
  dbProfiles,
  onOpenDb,
}: {
  paneId: string;
  onTitle?: (t: string) => void;
  collections: ApiCollectionRec[];
  /** Pane opened from a sidebar connection: only this collection is shown. */
  collectionId?: string;
  /** For naming the SSH connection a collection routes through. */
  sshProfiles?: SshProfile[];
  envs: ApiEnv[];
  /** Reload the profile store after a collection/environment change. */
  onStoreChanged: () => Promise<void> | void;
  /** "Check in DB": the collection's linked DB connection, opened with SQL. */
  dbProfiles?: DbProfile[];
  onOpenDb?: (profileId: string, sql: string) => void;
}) {
  const visColls = collectionId ? collections.filter((c) => c.id === collectionId) : collections;
  const [restored] = useState(() => loadTabs(paneId));
  const [tabs, setTabsRaw] = useState<TabsState>(restored ?? { ids: [FIRST_TAB], active: FIRST_TAB });
  // Mirrors `tabs` synchronously, for handlers that run after an await.
  const tabsRef = useRef(tabs);
  const setTabs = (next: TabsState) => {
    tabsRef.current = next;
    setTabsRaw(next);
    try {
      localStorage.setItem(tabsKey(paneId), JSON.stringify(next));
    } catch {
      /* quota/private mode */
    }
  };
  const [envId, setEnvId] = useState(() => loadDraft(draftKey(paneId, tabs.active)).envId);
  const seeds = useRef(new Map<string, TabSeed>());
  const handles = useRef(new Map<string, TabHandle>());
  const metaRef = useRef<Record<string, TabMeta>>({});
  const [metas, setMetas] = useState<Record<string, TabMeta>>({});
  const onMeta = (id: string, m: TabMeta) => {
    metaRef.current = { ...metaRef.current, [id]: m };
    setMetas(metaRef.current);
  };
  const [tabMenu, setTabMenu] = useState<{ id: string; top: number; left: number } | null>(null);
  const [sideOpen, setSideOpen] = useState(() => window.innerWidth > 760);
  // Collections sidebar width (drag the divider); remembered across sessions.
  const [sideW, setSideW] = useState(() => {
    const v = Number(localStorage.getItem(SIDE_W_KEY));
    return v >= SIDE_W_MIN && v <= SIDE_W_MAX ? v : 250;
  });
  const [sideDrag, setSideDrag] = useState(false);
  const [reqH, setReqH] = useState<number | null>(() => {
    const v = Number(localStorage.getItem(REQ_H_KEY));
    return v >= 60 ? v : null;
  });
  // Hide the request editor (Params/Auth/…) to give the response the room.
  const [reqHidden, setReqHidden] = useState(() => localStorage.getItem(REQ_HIDE_KEY) === "1");
  const hideReq = (v: boolean) => {
    setReqHidden(v);
    if (v) localStorage.setItem(REQ_HIDE_KEY, "1");
    else localStorage.removeItem(REQ_HIDE_KEY);
  };
  function startSideResize(e: ReactPointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sideW;
    let w = startW;
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    setSideDrag(true);
    document.body.style.cursor = "col-resize";
    const onMove = (ev: PointerEvent) => {
      w = Math.min(SIDE_W_MAX, Math.max(SIDE_W_MIN, startW + ev.clientX - startX));
      setSideW(w);
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = "";
      setSideDrag(false);
      localStorage.setItem(SIDE_W_KEY, String(w));
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  }
  const [history, setHistory] = useState<HistoryEntry[]>(loadHistory);
  const [runner, setRunner] = useState<{ collId: string; folderId: string | null } | null>(null);

  function dropTab(id: string) {
    seeds.current.delete(id);
    const { [id]: _gone, ...rest } = metaRef.current;
    metaRef.current = rest;
    setMetas(rest);
    try {
      localStorage.removeItem(draftKey(paneId, id));
    } catch {
      /* ignore */
    }
  }

  function activate(id: string) {
    if (tabsRef.current.active !== id) setTabs({ ...tabsRef.current, active: id });
  }

  function addTab(seed?: TabSeed, after?: string) {
    const id = newId().slice(0, 8);
    if (seed) {
      seeds.current.set(id, seed);
      // Known before the tab has rendered, so a double-click opens it once.
      metaRef.current = {
        ...metaRef.current,
        [id]: {
          method: seed.draft.method,
          url: seed.draft.url,
          savedId: seed.savedId,
          historyId: seed.historyId,
          dirty: false,
          risky: false,
          blank: false,
          sending: false,
        },
      };
    }
    const { ids, active } = tabsRef.current;
    // An untouched "New request" gives its place to the request opened.
    if (seed && !after && metaRef.current[active]?.blank) {
      setTabs({ ids: ids.map((x) => (x === active ? id : x)), active: id });
      dropTab(active);
      return;
    }
    const at = after ? ids.indexOf(after) + 1 : ids.length;
    setTabs({ ids: [...ids.slice(0, at), id, ...ids.slice(at)], active: id });
  }

  /** Open a saved request (or history entry): its tab if it has one, else a new one. */
  function openRequest(draft: ApiDraft, savedId?: string, historyId?: string) {
    const open = tabsRef.current.ids.find((id) => {
      const m = metaRef.current[id];
      return !!m && (savedId ? m.savedId === savedId : !!historyId && m.historyId === historyId && !m.risky);
    });
    if (open) activate(open);
    else addTab({ draft, savedId, historyId });
  }

  async function closeTabs(want: string[]) {
    const risky = want.filter((id) => metaRef.current[id]?.risky);
    if (risky.length) {
      const { confirm } = await import("@tauri-apps/plugin-dialog");
      const ok = await confirm(
        risky.length === 1
          ? `"${tabLabel(metaRef.current[risky[0]])}" has unsaved changes. Close it and discard them?`
          : `${risky.length} tabs have unsaved changes. Close them and discard them?`,
        { kind: "warning" },
      );
      if (!ok) return;
    }
    const { ids, active } = tabsRef.current;
    const closing = new Set(want.filter((id) => ids.includes(id)));
    if (!closing.size) return;
    const left = ids.filter((id) => !closing.has(id));
    for (const id of closing) handles.current.get(id)?.cancel();
    if (!left.length) {
      const id = newId().slice(0, 8);
      setTabs({ ids: [id], active: id });
    } else {
      // Nearest tab to the left that stays, else the first one.
      const near = ids.slice(0, ids.indexOf(active) + 1).reverse().find((id) => !closing.has(id));
      setTabs({ ids: left, active: near ?? left[0] });
    }
    closing.forEach(dropTab);
  }

  function duplicateTab(id: string) {
    const draft = handles.current.get(id)?.draft();
    if (draft) addTab({ draft, savedId: draft.savedId }, id);
  }

  const cur = metas[tabs.active];
  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;
  const url = cur?.url ?? "";
  const method = cur?.method ?? "GET";
  const scopedName = collectionId ? visColls[0]?.name : undefined;
  useEffect(() => {
    const onTitle = onTitleRef.current;
    if (!onTitle) return;
    // A sidebar connection's pane is titled like the connection.
    if (collectionId) {
      onTitle(scopedName || "HTTP API");
      return;
    }
    let label = url.trim();
    try {
      const u = new URL(label.includes("://") ? label : `http://${label}`);
      label = u.host + (u.pathname === "/" ? "" : u.pathname);
    } catch {
      /* keep raw */
    }
    onTitle(label ? `${method} ${label}`.slice(0, 60) : "HTTP API");
  }, [method, url, collectionId, scopedName]);

  // ⌘/Ctrl+Enter sends from anywhere in the pane.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handles.current.get(tabsRef.current.active)?.send();
      }
      if (e.key.toLowerCase() === "s" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handles.current.get(tabsRef.current.active)?.save();
      }
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, []);

  // Keep the active tab in sight when the bar scrolls.
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    barRef.current?.querySelector(".query-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tabs]);

  return (
    <div
      className={"api-layout" + (sideOpen ? " side-open" : "")}
      ref={rootRef}
      style={{ "--api-side-w": `${sideW}px` } as CSSProperties}
    >
      {sideOpen && (
        <ApiSidebar
          collections={visColls}
          scoped={!!collectionId}
          history={history}
          activeId={cur?.savedId}
          onOpen={(n) => {
            openRequest(n.draft, n.id);
            if (window.innerWidth <= 760) setSideOpen(false);
          }}
          onOpenHistory={(h) => {
            openRequest(h.draft, undefined, h.id);
            if (window.innerWidth <= 760) setSideOpen(false);
          }}
          onHistoryCleared={() => setHistory([])}
          onChanged={onStoreChanged}
          onRunCollection={(c, folderId) => {
            setRunner({ collId: c.id, folderId });
            if (window.innerWidth <= 760) setSideOpen(false);
          }}
        />
      )}
      {sideOpen && (
        <div
          className={"api-side-resizer" + (sideDrag ? " dragging" : "")}
          onPointerDown={startSideResize}
          onDoubleClick={() => {
            setSideW(250);
            localStorage.setItem(SIDE_W_KEY, "250");
          }}
          title="Drag to resize · double-click to reset"
        />
      )}
      <div className="api-main">
        <div className="query-tabs api-req-tabs" role="tablist" ref={barRef}>
          {tabs.ids.map((id) => {
            const m = metas[id];
            const label = tabLabel(m);
            const on = id === tabs.active;
            return (
              <div
                key={id}
                className={"query-tab" + (on ? " active" : "")}
                role="tab"
                aria-selected={on}
                tabIndex={0}
                title={m?.url ? redactEndpoint(m.url) : label}
                onClick={() => activate(id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && e.target === e.currentTarget) activate(id);
                }}
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) void closeTabs([id]);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  const left = Math.min(e.clientX, window.innerWidth - 198);
                  setTabMenu({ id, top: e.clientY, left: Math.max(8, left) });
                }}
              >
                {m?.sending ? (
                  <Spinner size={11} />
                ) : (
                  <span className={"api-mtag m-" + (m?.method ?? "GET").toLowerCase()}>
                    {m?.method === "DELETE" ? "DEL" : (m?.method ?? "GET")}
                  </span>
                )}
                <span className="qt-label">{maskText(label)}</span>
                {m?.dirty && <span className="api-dirty" title="Unsaved changes">•</span>}
                {(tabs.ids.length > 1 || (m && !m.blank)) && (
                  <button
                    className="qt-close"
                    title="Close tab"
                    aria-label={`Close ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void closeTabs([id]);
                    }}
                  >
                    <Icon name="x" size={11} />
                  </button>
                )}
              </div>
            );
          })}
          <button className="qt-add" title="New request tab" aria-label="New request tab" onClick={() => addTab()}>
            <Icon name="plus" size={13} />
          </button>
        </div>
        {tabs.ids.map((id) => (
          <RequestTab
            key={id}
            tabId={id}
            storageKey={draftKey(paneId, id)}
            active={id === tabs.active}
            seed={seeds.current.get(id)}
            openFirst={!restored && id === FIRST_TAB}
            envId={envId}
            onEnvId={setEnvId}
            onMeta={onMeta}
            handles={handles}
            overlayRoot={rootRef}
            sideOpen={sideOpen}
            setSideOpen={setSideOpen}
            reqH={reqH}
            setReqH={setReqH}
            reqHidden={reqHidden}
            hideReq={hideReq}
            onHistory={setHistory}
            collections={collections}
            collectionId={collectionId}
            sshProfiles={sshProfiles}
            envs={envs}
            onStoreChanged={onStoreChanged}
            dbProfiles={dbProfiles}
            onOpenDb={onOpenDb}
          />
        ))}
      </div>
      {tabMenu && tabs.ids.includes(tabMenu.id) &&
        (() => {
          const { ids } = tabs;
          const idx = ids.indexOf(tabMenu.id);
          const act = (fn: () => unknown) => () => {
            setTabMenu(null);
            void fn();
          };
          return (
            <>
              <div
                className="menu-backdrop"
                onClick={() => setTabMenu(null)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabMenu(null);
                }}
              />
              <div className="tab-menu tab-menu-fixed" style={{ top: tabMenu.top, left: tabMenu.left }}>
                <button onClick={act(() => closeTabs([tabMenu.id]))}>
                  <Icon name="x" size={14} /> Close
                </button>
                <button disabled={ids.length < 2} onClick={act(() => closeTabs(ids.filter((x) => x !== tabMenu.id)))}>
                  Close others
                </button>
                <button disabled={idx >= ids.length - 1} onClick={act(() => closeTabs(ids.slice(idx + 1)))}>
                  Close to the right
                </button>
                <button onClick={act(() => closeTabs(ids))}>Close all</button>
                <div className="tab-menu-sep" />
                <button onClick={act(() => duplicateTab(tabMenu.id))}>
                  <Icon name="copy" size={14} /> Duplicate
                </button>
              </div>
            </>
          );
        })()}
      {runner && (() => {
        const c = collections.find((x) => x.id === runner.collId);
        return c ? (
          <ApiRunner
            coll={c}
            folderId={runner.folderId}
            collections={collections}
            envs={envs}
            initialEnvId={envId}
            onClose={() => setRunner(null)}
            onStoreChanged={onStoreChanged}
            onOpenRequest={(n) => {
              setRunner(null);
              openRequest(n.draft, n.id);
            }}
          />
        ) : null;
      })()}
    </div>
  );
}

/** The request as it went out: final URL, headers (incl. auth, redacted) and payload. */
function SentRequestView({ req }: { req: SentRequest }) {
  const body = useMemo(() => {
    const t = req.body_text;
    if (!t) return t;
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      return t;
    }
  }, [req.body_text]);
  return (
    <div className="api-sent">
      <div className="api-sent-line">
        <span className={"api-mtag m-" + req.method.toLowerCase()}>{req.method}</span>
        <span className="api-sent-url">{maskSecrets(req.url)}</span>
        <button className="ghost small" onClick={() => void navigator.clipboard.writeText(req.url)} title="Copy URL">
          <Icon name="copy" size={12} />
        </button>
      </div>
      <h4>Headers</h4>
      <table className="api-htable">
        <tbody>
          {req.headers.map(([k, v], i) => (
            <tr key={i}>
              <td>{k}</td>
              <td>{maskSecrets(v, k)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>Payload</h4>
      {body ? (
        <pre className="api-sent-body">{maskSecrets(body)}</pre>
      ) : (
        <p className="empty">{req.body_note ?? "No payload."}</p>
      )}
      {body && req.body_note && <p className="empty">{req.body_note}</p>}
    </div>
  );
}
