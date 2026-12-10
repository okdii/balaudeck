// HTTP API pane: compose a request (method, URL, params, headers, body), send
// it from the Rust side (no CORS, optional self-signed TLS), and inspect the
// response (pretty body, headers, cookies, timing).

import { useEffect, useMemo, useRef, useState } from "react";
import CodeMirror, { EditorView } from "@uiw/react-codemirror";
import { json } from "@codemirror/lang-json";
import { xml } from "@codemirror/lang-xml";
import { html } from "@codemirror/lang-html";
import { open } from "@tauri-apps/plugin-dialog";
import { Icon, Spinner } from "./Icon";
import { isDark } from "./settings";
import { maskText } from "./privacy";
import {
  BODY_MODES,
  METHODS,
  emptyDraft,
  fmtBytes,
  httpCancel,
  httpSend,
  parseSetCookies,
  splitQuery,
  statusClass,
  stripSecrets,
  type ApiDraft,
  type ApiResponse,
  type BodyMode,
  type FormField,
  type KV,
} from "./apiClient";

const draftKey = (paneId: string) => `balaudeck.api.draft.${paneId}`;

function loadDraft(paneId: string): ApiDraft {
  try {
    const raw = localStorage.getItem(draftKey(paneId));
    if (raw) return { ...emptyDraft(), ...JSON.parse(raw) };
  } catch {
    /* corrupt/blocked — start fresh */
  }
  return emptyDraft();
}

type ReqTab = "params" | "headers" | "body" | "settings";
type ResTab = "body" | "headers" | "cookies";

/** Editable key/value rows with an always-present blank row at the end. */
function KvTable<T extends KV>({
  rows,
  onChange,
  keyHint,
  valueHint,
  fileToggle,
}: {
  rows: T[];
  onChange: (rows: T[]) => void;
  keyHint: string;
  valueHint: string;
  /** Multipart: allow each row to be a file. */
  fileToggle?: boolean;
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
                  if (typeof p === "string") set(i, { value: p } as Partial<T>);
                }}
                title={r.value}
              >
                <Icon name="upload" size={13} /> {r.value ? r.value.split(/[\\/]/).pop() : "Choose file…"}
              </button>
            ) : (
              <input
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
            <button className="icon" onClick={() => remove(i)} disabled={last} title="Remove" aria-label="Remove">
              <Icon name="x" size={13} />
            </button>
          </div>
        );
      })}
    </div>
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

export function ApiPanel({ paneId, onTitle }: { paneId: string; onTitle?: (t: string) => void }) {
  const [d, setD] = useState<ApiDraft>(() => loadDraft(paneId));
  const [reqTab, setReqTab] = useState<ReqTab>("params");
  const [resTab, setResTab] = useState<ResTab>("body");
  const [pretty, setPretty] = useState(true);
  const [res, setRes] = useState<ApiResponse | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState<string | null>(null);
  const sendRef = useRef<() => void>(() => {});

  const update = (patch: Partial<ApiDraft>) => setD((p) => ({ ...p, ...patch }));

  // Persist the draft (credential-looking values blanked) so it survives a relaunch.
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        localStorage.setItem(draftKey(paneId), JSON.stringify(stripSecrets(d)));
      } catch {
        /* quota/private mode */
      }
    }, 400);
    return () => clearTimeout(t);
  }, [d, paneId]);

  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;
  useEffect(() => {
    const onTitle = onTitleRef.current;
    if (!onTitle) return;
    let label = d.url.trim();
    try {
      const u = new URL(label.includes("://") ? label : `http://${label}`);
      label = u.host + (u.pathname === "/" ? "" : u.pathname);
    } catch {
      /* keep raw */
    }
    onTitle(label ? `${d.method} ${label}`.slice(0, 60) : "HTTP API");
  }, [d.method, d.url]);

  async function send() {
    if (sending) return;
    if (!d.url.trim()) {
      setError("Enter a URL first.");
      return;
    }
    const id = crypto.randomUUID();
    setSending(id);
    setError("");
    try {
      const r = await httpSend(id, d);
      setRes(r);
    } catch (e) {
      setRes(null);
      setError(String(e));
    } finally {
      setSending(null);
    }
  }
  sendRef.current = send;

  // ⌘/Ctrl+Enter sends from anywhere in the pane.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        sendRef.current();
      }
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, []);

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

  return (
    <div className="api-pane" ref={rootRef}>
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
        </select>
        <input
          className="api-url"
          value={d.url}
          placeholder="https://api.example.com/v1/items"
          onChange={(e) => update({ url: e.target.value })}
          onBlur={moveQueryToParams}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              moveQueryToParams();
              setTimeout(() => sendRef.current(), 0);
            }
          }}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label="URL"
        />
        {sending ? (
          <button className="ghost" onClick={() => httpCancel(sending)}>
            <Spinner size={13} /> Cancel
          </button>
        ) : (
          <button className="api-send" onClick={send} title="Send (⌘↵)">
            <Icon name="play" size={13} /> Send
          </button>
        )}
      </div>

      <div className="seg api-tabs" role="tablist">
        {(
          [
            ["params", `Params${count(d.params) ? ` ${count(d.params)}` : ""}`],
            ["headers", `Headers${count(d.headers) ? ` ${count(d.headers)}` : ""}`],
            ["body", `Body${d.bodyMode !== "none" ? " •" : ""}`],
            ["settings", "Settings"],
          ] as [ReqTab, string][]
        ).map(([id, label]) => (
          <button key={id} className={reqTab === id ? "on" : ""} onClick={() => setReqTab(id)} role="tab">
            {label}
          </button>
        ))}
      </div>

      <div className="api-req">
        {reqTab === "params" && (
          <KvTable rows={d.params} onChange={(params) => update({ params })} keyHint="Param" valueHint="Value" />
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
                    name={`body-${paneId}`}
                    checked={d.bodyMode === m.id}
                    onChange={() => update({ bodyMode: m.id as BodyMode })}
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
            </div>
            {(d.bodyMode === "json" || d.bodyMode === "text" || d.bodyMode === "xml") && (
              <div className="api-editor">
                <CodeMirror
                  value={d.bodyText}
                  onChange={(v) => update({ bodyText: v })}
                  theme={dark ? "dark" : "light"}
                  height="100%"
                  basicSetup={{ foldGutter: true, highlightActiveLine: true }}
                  extensions={[...bodyLang, EditorView.lineWrapping]}
                />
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
                  if (typeof p === "string") update({ binaryPath: p });
                }}
              >
                <Icon name="upload" size={14} /> {d.binaryPath ? d.binaryPath.split(/[\\/]/).pop() : "Choose file…"}
              </button>
            )}
            {d.bodyMode === "none" && <p className="settings-hint">This request has no body.</p>}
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

      {error && <pre className="error">{error}</pre>}

      <div className="api-res">
        {!res && !sending && <p className="empty">Send a request to see the response here. ⌘↵ sends.</p>}
        {sending && !res && (
          <p className="empty">
            <Spinner size={14} /> Sending…
          </p>
        )}
        {res && (
          <>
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
              {sending && <Spinner size={13} />}
            </div>
            <div className="seg api-tabs">
              {(
                [
                  ["body", "Body"],
                  ["headers", `Headers ${res.headers.length}`],
                  ["cookies", `Cookies${cookies.length ? ` ${cookies.length}` : ""}`],
                ] as [ResTab, string][]
              ).map(([id, label]) => (
                <button key={id} className={resTab === id ? "on" : ""} onClick={() => setResTab(id)}>
                  {label}
                </button>
              ))}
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
                        height="100%"
                        basicSetup={{ foldGutter: true, highlightActiveLine: false }}
                        extensions={[...resLang, EditorView.lineWrapping]}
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
            {resTab === "headers" && (
              <table className="api-htable">
                <tbody>
                  {res.headers.map(([k, v], i) => (
                    <tr key={i}>
                      <td>{k}</td>
                      <td>{maskText(v)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {resTab === "cookies" &&
              (cookies.length ? (
                <table className="api-htable">
                  <tbody>
                    {cookies.map((c, i) => (
                      <tr key={i}>
                        <td>{c.name}</td>
                        <td>
                          {maskText(c.value)}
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
  );
}
