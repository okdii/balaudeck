// HTTP API client model: the editable request (draft) shared by the API pane,
// and the conversion to the backend's `http_send` wire format.

import { invoke } from "@tauri-apps/api/core";

export interface KV {
  key: string;
  value: string;
  enabled: boolean;
}
export interface FormField extends KV {
  /** Multipart only: `value` is a local file path. */
  isFile?: boolean;
}

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

export type BodyMode = "none" | "json" | "text" | "xml" | "form" | "multipart" | "binary";

export const BODY_MODES: { id: BodyMode; label: string }[] = [
  { id: "none", label: "None" },
  { id: "json", label: "JSON" },
  { id: "text", label: "Text" },
  { id: "xml", label: "XML" },
  { id: "form", label: "Form URL-encoded" },
  { id: "multipart", label: "Multipart" },
  { id: "binary", label: "Binary file" },
];

const RAW_TYPES: Partial<Record<BodyMode, string>> = {
  json: "application/json",
  text: "text/plain",
  xml: "application/xml",
};

/** After a response: store a value from it into an environment variable. */
export interface ExtractRule {
  enabled: boolean;
  /** Variable to set. */
  key: string;
  /** JSONPath into the JSON body (`$.access_token`) or `header:Name`. */
  value: string;
}

export interface ApiDraft {
  method: string;
  url: string;
  params: KV[];
  headers: KV[];
  bodyMode: BodyMode;
  bodyText: string;
  form: KV[];
  multipart: FormField[];
  binaryPath: string;
  timeoutSecs: number;
  followRedirects: boolean;
  insecure: boolean;
  extracts: ExtractRule[];
  /** Environment whose `{{variables}}` fill this request (pane-level choice). */
  envId?: string;
  /** The saved collection request this draft was opened from. */
  savedId?: string;
}

export function emptyDraft(): ApiDraft {
  return {
    method: "GET",
    url: "",
    params: [],
    headers: [],
    bodyMode: "none",
    bodyText: "",
    form: [],
    multipart: [],
    binaryPath: "",
    timeoutSecs: 30,
    followRedirects: true,
    insecure: false,
    extracts: [],
  };
}

/** The request itself, without pane-level state — what a collection stores
 *  and what "unsaved changes" compares. */
export function requestPart(d: ApiDraft): ApiDraft {
  const { envId: _e, savedId: _s, ...rest } = d;
  return { ...emptyDraft(), ...rest };
}

export interface ApiResponse {
  status: number;
  status_text: string;
  http_version: string;
  url: string;
  headers: [string, string][];
  body_text: string | null;
  body_base64: string | null;
  size: number;
  truncated: boolean;
  time_ms: number;
}

/** The backend `HttpRequest` (serde snake_case field names). */
function toWire(d: ApiDraft) {
  let body: Record<string, unknown>;
  switch (d.bodyMode) {
    case "json":
    case "text":
    case "xml":
      body = { kind: "raw", text: d.bodyText, content_type: RAW_TYPES[d.bodyMode] };
      break;
    case "form":
      body = { kind: "form", fields: d.form };
      break;
    case "multipart":
      body = { kind: "multipart", fields: d.multipart.map((f) => ({ ...f, is_file: !!f.isFile })) };
      break;
    case "binary":
      body = { kind: "binary", path: d.binaryPath };
      break;
    default:
      body = { kind: "none" };
  }
  return {
    method: d.method,
    url: d.url,
    params: d.params,
    headers: d.headers,
    body,
    timeout_secs: Math.max(0, Math.round(d.timeoutSecs || 0)),
    follow_redirects: d.followRedirects,
    insecure: d.insecure,
  };
}

export const httpSend = (id: string, d: ApiDraft) =>
  invoke<ApiResponse>("http_send", { id, request: toWire(d), envId: d.envId || null });
export const httpCancel = (id: string) => invoke<void>("http_cancel", { id });

/** Split a pasted URL's query string out into param rows (decoded, `+` = space),
 *  so long queries (e.g. a SOQL `q=`) are editable. Returns null when there's
 *  no query to move. */
export function splitQuery(url: string): { url: string; params: KV[] } | null {
  const q = url.indexOf("?");
  if (q < 0) return null;
  const hash = url.indexOf("#", q);
  const query = url.slice(q + 1, hash < 0 ? undefined : hash);
  if (!query) return { url: url.slice(0, q), params: [] };
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, " "));
    } catch {
      return s;
    }
  };
  const params = query
    .split("&")
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      return { key: dec(i < 0 ? p : p.slice(0, i)), value: i < 0 ? "" : dec(p.slice(i + 1)), enabled: true };
    });
  return { url: url.slice(0, q), params };
}

/** Header names whose values are credentials — never written to the persisted
 *  draft (the workspace lives in localStorage, not the keychain). */
const SECRET_HEADER = /authorization|token|secret|api[-_]?key|password|cookie/i;

export function stripSecrets(d: ApiDraft): ApiDraft {
  const blank = (rows: KV[]) => rows.map((r) => (SECRET_HEADER.test(r.key) ? { ...r, value: "" } : r));
  return { ...d, headers: blank(d.headers), params: blank(d.params), form: blank(d.form) };
}

export function statusClass(s: number): string {
  if (s >= 500) return "s5";
  if (s >= 400) return "s4";
  if (s >= 300) return "s3";
  return "s2";
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** `name=value` pairs from every Set-Cookie response header. */
export function parseSetCookies(headers: [string, string][]) {
  return headers
    .filter(([k]) => k.toLowerCase() === "set-cookie")
    .map(([, v]) => {
      const [pair, ...attrs] = v.split(";").map((s) => s.trim());
      const i = pair.indexOf("=");
      return { name: pair.slice(0, i < 0 ? undefined : i), value: i < 0 ? "" : pair.slice(i + 1), attrs: attrs.join("; ") };
    });
}
