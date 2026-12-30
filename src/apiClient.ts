// HTTP API client model: the editable request (draft) shared by the API pane,
// and the conversion to the backend's `http_send` wire format.

import type { TestRule } from "./apiTests";
import { Channel, invoke } from "@tauri-apps/api/core";

export interface KV {
  key: string;
  value: string;
  enabled: boolean;
  /** Path variables only: put "/" in the URL as is instead of as %2F. */
  rawSlash?: boolean;
}
export interface FormField extends KV {
  /** Multipart only: `value` is a local file path. */
  isFile?: boolean;
}

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

export type BodyMode = "none" | "json" | "text" | "xml" | "form" | "multipart" | "binary" | "graphql";

export const BODY_MODES: { id: BodyMode; label: string }[] = [
  { id: "none", label: "None" },
  { id: "json", label: "JSON" },
  { id: "text", label: "Text" },
  { id: "xml", label: "XML" },
  { id: "form", label: "Form URL-encoded" },
  { id: "multipart", label: "Multipart" },
  { id: "binary", label: "Binary file" },
  { id: "graphql", label: "GraphQL" },
];

const RAW_TYPES: Partial<Record<BodyMode, string>> = {
  json: "application/json",
  text: "text/plain",
  xml: "application/xml",
};

// ---- Auth (wire shape = Rust `http_auth::Auth`, snake_case) ----------------

export interface JwtCfg {
  alg: string;
  secret: string;
  secret_base64: boolean;
  header: string;
  payload: string;
  iat: boolean;
  exp_secs: number;
  jti: boolean;
}
export interface OAuth2Cfg {
  grant: "client_credentials" | "password" | "authorization_code" | "jwt_bearer";
  token_url: string;
  auth_url: string;
  redirect_uri: string;
  pkce: boolean;
  client_id: string;
  client_secret: string;
  client_auth: "body" | "basic" | "private_key_jwt";
  scope: string;
  audience: string;
  username: string;
  password: string;
  assertion: JwtCfg;
  extra: KV[];
  prefix: string;
  save_fields: string;
}
export type ApiAuth =
  | { type: "inherit" }
  | { type: "none" }
  | { type: "basic"; username: string; password: string }
  | { type: "bearer"; token: string; prefix: string }
  | { type: "api_key"; key: string; value: string; location: "header" | "query" }
  | { type: "jwt"; jwt: JwtCfg; location: "header" | "query"; param: string }
  | ({ type: "oauth2" } & OAuth2Cfg)
  /** Bearer token taken from another saved request's response (a login call). */
  | { type: "login"; request_id: string; path: string; prefix: string };

export type AuthType = ApiAuth["type"];

export const AUTH_TYPES: { type: AuthType; label: string }[] = [
  { type: "inherit", label: "Inherit from folder/collection" },
  { type: "none", label: "No auth" },
  { type: "bearer", label: "Bearer token" },
  { type: "login", label: "Bearer from login request" },
  { type: "api_key", label: "API key" },
  { type: "basic", label: "Basic" },
  { type: "oauth2", label: "OAuth 2.0" },
  { type: "jwt", label: "JWT (sign it here)" },
];

export const emptyJwt = (): JwtCfg => ({
  alg: "HS256",
  secret: "",
  secret_base64: false,
  header: "",
  payload: '{\n  "sub": ""\n}',
  iat: true,
  exp_secs: 300,
  jti: false,
});

export function defaultAuth(type: AuthType): ApiAuth {
  switch (type) {
    case "basic":
      return { type, username: "", password: "" };
    case "bearer":
      return { type, token: "", prefix: "" };
    case "api_key":
      return { type, key: "X-API-Key", value: "", location: "header" };
    case "jwt":
      return { type, jwt: emptyJwt(), location: "header", param: "" };
    case "login":
      return { type, request_id: "", path: "$.token", prefix: "" };
    case "oauth2":
      return {
        type,
        grant: "client_credentials",
        token_url: "",
        auth_url: "",
        redirect_uri: "",
        pkce: true,
        client_id: "",
        client_secret: "",
        client_auth: "body",
        scope: "",
        audience: "",
        username: "",
        password: "",
        assertion: { ...emptyJwt(), alg: "RS256", payload: "" },
        extra: [],
        prefix: "",
        save_fields: "",
      };
    default:
      return { type } as ApiAuth;
  }
}

/** Secret-bearing fields of an auth config, as [path, get, set]. */
export function secretFields(a: ApiAuth): { field: string; get: () => string; set: (v: string) => ApiAuth }[] {
  switch (a.type) {
    case "basic":
      return [{ field: "password", get: () => a.password, set: (v) => ({ ...a, password: v }) }];
    case "bearer":
      return [{ field: "token", get: () => a.token, set: (v) => ({ ...a, token: v }) }];
    case "api_key":
      return [{ field: "value", get: () => a.value, set: (v) => ({ ...a, value: v }) }];
    case "jwt":
      return [{ field: "jwt_secret", get: () => a.jwt.secret, set: (v) => ({ ...a, jwt: { ...a.jwt, secret: v } }) }];
    case "oauth2":
      return [
        { field: "client_secret", get: () => a.client_secret, set: (v) => ({ ...a, client_secret: v }) },
        { field: "password", get: () => a.password, set: (v) => ({ ...a, password: v }) },
        { field: "assertion_key", get: () => a.assertion.secret, set: (v) => ({ ...a, assertion: { ...a.assertion, secret: v } }) },
      ];
    default:
      return [];
  }
}

/** A value that is only a `{{var}}` / keychain reference — safe to persist. */
export const isRef = (v: string) => /^\s*\{\{[^{}]+\}\}\s*$/.test(v);
export const isKcRef = (v: string) => /^\{\{\$kc:[^{}]+\}\}$/.test(v.trim());

/** Move literal secrets into the keychain under `owner`, keeping references. */
export async function vaultSecrets(a: ApiAuth, owner: string): Promise<ApiAuth> {
  let out = a;
  for (const f of secretFields(a)) {
    const v = f.get();
    if (!v || isRef(v)) continue;
    const ref = await invoke<string>("api_secret_set", { owner, field: f.field, value: v });
    out = secretFields(out).find((x) => x.field === f.field)!.set(ref);
  }
  return out;
}

/** Blank literal secrets (keep references) — for localStorage drafts/history. */
export function blankAuthSecrets(a: ApiAuth): ApiAuth {
  let out = a;
  for (const f of secretFields(a)) {
    const v = f.get();
    if (v && !isRef(v)) out = secretFields(out).find((x) => x.field === f.field)!.set("");
  }
  return out;
}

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
  /** For GraphQL: the query document. */
  bodyText: string;
  /** GraphQL variables (JSON text; may hold {{vars}}). */
  gqlVars?: string;
  form: KV[];
  multipart: FormField[];
  binaryPath: string;
  timeoutSecs: number;
  followRedirects: boolean;
  insecure: boolean;
  extracts: ExtractRule[];
  /** Assertions checked after each response. */
  tests: TestRule[];
  auth: ApiAuth;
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
    tests: [],
    auth: { type: "inherit" },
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
  auth_info?: string | null;
  /** SSH connection the request went through. */
  via?: string | null;
  /** What was actually sent (secrets already redacted in Rust). */
  request?: SentRequest | null;
}

export interface SentRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body_text: string | null;
  body_note: string | null;
}

/** GraphQL POST body. Built as text (not JSON.stringify of parsed variables)
 *  so `{{vars}}` inside the variables still get substituted when sent. */
export function gqlBody(d: Pick<ApiDraft, "bodyText" | "gqlVars">): string {
  const vars = (d.gqlVars ?? "").trim();
  return `{"query":${JSON.stringify(d.bodyText)}${vars ? `,"variables":${vars}` : ""}}`;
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
    case "graphql":
      body = { kind: "raw", text: gqlBody(d), content_type: "application/json" };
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
    params: wireParams(d.params),
    headers: d.headers,
    body,
    timeout_secs: Math.max(0, Math.round(d.timeoutSecs || 0)),
    follow_redirects: d.followRedirects,
    insecure: d.insecure,
  };
}

const wireParams = (rows: KV[]) => rows.map(({ rawSlash, ...r }) => ({ ...r, raw_slash: !!rawSlash }));

/** Does a param with this key fill a {{key}} / :key in the URL's path (as
 *  http.rs apply_path_params does) rather than go in the query string? */
export function isPathParam(url: string, key: string): boolean {
  const k = key.trim();
  if (!k) return false;
  const base = url.trim().replace(/[?#].*$/, "");
  const from = base.includes("://") ? base.indexOf("://") + 3 : 0;
  const slash = base.indexOf("/", from);
  if (slash < 0) return false;
  const path = base.slice(slash);
  if ([...path.matchAll(/\{\{([^{}]*)\}\}/g)].some((m) => m[1].trim() === k)) return true;
  return /^[A-Za-z_]/.test(k) && path.split("/").includes(`:${k}`);
}

/** How a collection's requests reach the network. */
export interface Route {
  /** SSH profile id to tunnel through. */
  viaSsh: string | null;
  proxy?: string;
  caPem?: string;
  certPem?: string;
  keyPem?: string;
}

/** Live events of an event-stream response or a WebSocket (http.rs StreamEvent). */
export type StreamEvent =
  | { kind: "open"; status: number; headers: [string, string][] }
  | { kind: "chunk"; text: string }
  | { kind: "message"; text: string | null; data: string | null; size: number; outgoing: boolean }
  | { kind: "error"; message: string }
  | { kind: "closed"; code: number | null; reason: string };

const wireAuthOf = (a?: ApiAuth) =>
  !a || a.type === "inherit" || a.type === "none" || a.type === "login" ? null : a;
const tlsOf = (route?: Route | null) =>
  route && (route.caPem?.trim() || route.certPem?.trim())
    ? { ca_pem: route.caPem ?? "", cert_pem: route.certPem ?? "", key_pem: route.keyPem ?? "" }
    : null;

/** Send `d` with an already-resolved auth (inherit/login handled by the caller).
 *  With `onEvent`, a text/event-stream response is reported live and runs
 *  until the server ends it or `httpCancel(id)` stops it. */
export const httpSend = (
  id: string,
  d: ApiDraft,
  auth?: ApiAuth,
  route?: Route | null,
  onEvent?: (e: StreamEvent) => void,
) => {
  const args = {
    id,
    request: { ...toWire(d), auth: wireAuthOf(auth ?? d.auth), proxy_url: route?.proxy?.trim() || null, tls: tlsOf(route) },
    envId: d.envId || null,
    viaSsh: route?.viaSsh || null,
  };
  if (!onEvent) return invoke<ApiResponse>("http_send", args);
  const ch = new Channel<StreamEvent>();
  ch.onmessage = onEvent;
  return invoke<ApiResponse>("http_stream", { ...args, onEvent: ch });
};

/** Open a WebSocket for draft `d` (URL, params, headers, auth, route). */
export const wsConnect = (id: string, d: ApiDraft, auth: ApiAuth | undefined, route: Route | null, onEvent: (e: StreamEvent) => void) => {
  const ch = new Channel<StreamEvent>();
  ch.onmessage = onEvent;
  return invoke<void>("ws_connect", {
    id,
    open: {
      url: d.url,
      params: wireParams(d.params),
      headers: d.headers,
      insecure: d.insecure,
      auth: wireAuthOf(auth ?? d.auth),
      proxy_url: route?.proxy?.trim() || null,
      tls: tlsOf(route),
    },
    envId: d.envId || null,
    viaSsh: route?.viaSsh || null,
    onEvent: ch,
  });
};
export const wsSend = (id: string, text: string) => invoke<void>("ws_send", { id, text });
export const wsClose = (id: string) => invoke<void>("ws_close", { id });
export const httpAuthClear = () => invoke<void>("http_auth_clear");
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
  return {
    ...d,
    headers: blank(d.headers),
    params: blank(d.params),
    form: blank(d.form),
    auth: blankAuthSecrets(d.auth ?? { type: "inherit" }),
  };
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
