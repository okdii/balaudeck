// Import into / export from the HTTP API pane: cURL commands (both ways),
// Postman collections (v2.0/v2.1) and Postman environments.

import {
  defaultAuth,
  emptyDraft,
  gqlBody,
  isKcRef,
  splitQuery,
  type ApiAuth,
  type ApiDraft,
  type BodyMode,
  type FormField,
  type KV,
  type OAuth2Cfg,
} from "./apiClient";
import { newId, type ApiFolderNode, type ApiNode, type ApiRequestNode } from "./apiStore";

// ---- cURL → draft ----------------------------------------------------------

/** Split a shell command into words (quotes, escapes, line continuations). */
export function shellWords(cmd: string): string[] {
  const s = cmd.replace(/\\\r?\n/g, " ").replace(/\^\r?\n/g, " ");
  const out: string[] = [];
  let cur = "";
  let has = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      cur += s.slice(i + 1, j < 0 ? s.length : j);
      has = true;
      i = j < 0 ? s.length : j + 1;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\" && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) i++;
        cur += s[i++];
      }
      i++;
      has = true;
    } else if (c === "$" && s[i + 1] === "'") {
      // ANSI-C quoting: $'..\n..'
      i += 2;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === "\\" && i + 1 < s.length) {
          const n = s[i + 1];
          cur += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
          i += 2;
        } else cur += s[i++];
      }
      i++;
      has = true;
    } else if (c === "\\" && i + 1 < s.length) {
      cur += s[i + 1];
      has = true;
      i += 2;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
      i++;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  if (has) out.push(cur);
  return out;
}

export const looksLikeCurl = (t: string) => /^\s*curl(\.exe)?\s/i.test(t);

/** Parse a `curl …` command (as copied from browser devtools or docs). */
const TRANSPORT_HEADERS = /^(host|connection|keep-alive|proxy-connection|transfer-encoding|upgrade|te|content-length)$/i;

/** Split pasted text holding several curl commands (one after another, each
 *  possibly spread over `\`-continued lines) into separate commands. */
export function splitCurls(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let continued = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!continued && /^curl(\.exe)?\s/i.test(t) && cur.some((l) => l.trim())) {
      out.push(cur.join("\n"));
      cur = [];
    }
    cur.push(line);
    continued = /\\\s*$/.test(line) || /\^\s*$/.test(line);
  }
  if (cur.some((l) => l.trim())) out.push(cur.join("\n"));
  return out.map((c) => c.trim()).filter(Boolean);
}

export function parseCurl(cmd: string): ApiDraft {
  const w = shellWords(cmd.trim());
  if (!w.length || !/^curl(\.exe)?$/i.test(w[0])) throw new Error("Not a curl command");
  // No -u / auth header: inherit, so a request pasted into a collection uses
  // the collection's auth (outside a collection inherit means no auth).
  const d = emptyDraft();
  let method = "";
  let url = "";
  const data: string[] = [];
  const form: FormField[] = [];
  let getMode = false;
  let rawBody = false;
  const val = (i: number) => {
    if (i >= w.length) throw new Error(`Missing value after ${w[i - 1]}`);
    return w[i];
  };
  for (let i = 1; i < w.length; i++) {
    let a = w[i];
    let inline: string | null = null;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    if (eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const next = () => (inline !== null ? inline : val(++i));
    switch (a) {
      case "-X":
      case "--request":
        method = next().toUpperCase();
        break;
      case "-H":
      case "--header": {
        const h = next();
        const c = h.indexOf(":");
        // Host/Connection & co. are set by the client; copied verbatim they
        // break HTTP/2 (servers answer 400).
        if (c <= 0) break;
        const name = h.slice(0, c).trim();
        const value = h.slice(c + 1).trim();
        if (TRANSPORT_HEADERS.test(name)) break;
        // Authorization: Bearer … becomes the request's auth, so on save the
        // token moves to the Keychain instead of sitting in a plain header.
        const bearer = /^authorization$/i.test(name) ? /^Bearer\s+(\S+)$/i.exec(value) : null;
        if (bearer && d.auth?.type === "inherit") {
          d.auth = { type: "bearer", token: bearer[1], prefix: "" };
          break;
        }
        d.headers.push({ key: name, value, enabled: true });
        break;
      }
      case "-d":
      case "--data":
      case "--data-ascii":
      case "--data-binary":
      case "--data-raw":
        data.push(next());
        if (a === "--data-raw" || a === "--data-binary") rawBody = true;
        break;
      case "--data-urlencode": {
        const v = next();
        const k = v.indexOf("=");
        data.push(k > 0 ? `${v.slice(0, k)}=${encodeURIComponent(v.slice(k + 1))}` : encodeURIComponent(v));
        break;
      }
      case "--json":
        data.push(next());
        if (!d.headers.some((h) => /^content-type$/i.test(h.key)))
          d.headers.push({ key: "Content-Type", value: "application/json", enabled: true });
        break;
      case "-F":
      case "--form":
      case "--form-string": {
        const v = next();
        const k = v.indexOf("=");
        if (k > 0) {
          const value = v.slice(k + 1);
          const isFile = a !== "--form-string" && value.startsWith("@");
          form.push({ key: v.slice(0, k), value: isFile ? value.slice(1).split(";")[0] : value, enabled: true, isFile });
        }
        break;
      }
      case "-u":
      case "--user": {
        const v = next();
        const c = v.indexOf(":");
        d.auth = { type: "basic", username: c < 0 ? v : v.slice(0, c), password: c < 0 ? "" : v.slice(c + 1) };
        break;
      }
      case "--oauth2-bearer":
        d.auth = { type: "bearer", token: next(), prefix: "" };
        break;
      case "-b":
      case "--cookie":
        d.headers.push({ key: "Cookie", value: next(), enabled: true });
        break;
      case "-A":
      case "--user-agent":
        d.headers.push({ key: "User-Agent", value: next(), enabled: true });
        break;
      case "-e":
      case "--referer":
        d.headers.push({ key: "Referer", value: next(), enabled: true });
        break;
      case "-G":
      case "--get":
        getMode = true;
        break;
      case "-k":
      case "--insecure":
        d.insecure = true;
        break;
      case "-L":
      case "--location":
        d.followRedirects = true;
        break;
      case "-m":
      case "--max-time":
        d.timeoutSecs = Math.ceil(Number(next())) || d.timeoutSecs;
        break;
      case "--url":
        url = next();
        break;
      case "-I":
      case "--head":
        method = "HEAD";
        break;
      default:
        if (a.startsWith("-")) {
          // Flags that take a value we don't model: skip it.
          if (
            inline === null &&
            ["-o", "--output", "-w", "--write-out", "--connect-timeout", "-x", "--proxy", "--cacert", "--cert", "--key", "-T", "--upload-file", "-r", "--range", "--retry", "-c", "--cookie-jar", "--resolve"].includes(a)
          )
            i++;
        } else if (!url) url = a;
    }
  }
  if (!url) throw new Error("No URL found in the curl command");

  // Authorization: Bearer header → Bearer auth (keeps the header list clean).
  const authIdx = d.headers.findIndex((h) => /^authorization$/i.test(h.key) && /^bearer\s+/i.test(h.value));
  if (authIdx >= 0 && d.auth?.type === "inherit") {
    d.auth = { type: "bearer", token: d.headers[authIdx].value.replace(/^bearer\s+/i, ""), prefix: "" };
    d.headers.splice(authIdx, 1);
  }

  const split = splitQuery(url);
  d.url = split ? split.url : url;
  d.params = split ? split.params : [];

  const ct = d.headers.find((h) => /^content-type$/i.test(h.key))?.value.toLowerCase() ?? "";
  if (form.length) {
    d.bodyMode = "multipart";
    d.multipart = form;
    d.headers = d.headers.filter((h) => !/^content-type$/i.test(h.key) || !/multipart/i.test(h.value));
  } else if (data.length && getMode) {
    for (const part of data.join("&").split("&")) {
      if (!part) continue;
      const k = part.indexOf("=");
      const dec = (x: string) => {
        try {
          return decodeURIComponent(x.replace(/\+/g, " "));
        } catch {
          return x;
        }
      };
      d.params.push({ key: dec(k < 0 ? part : part.slice(0, k)), value: k < 0 ? "" : dec(part.slice(k + 1)), enabled: true });
    }
  } else if (data.length) {
    const body = data.join("&");
    const isJson = ct.includes("json") || (!ct && /^\s*[[{]/.test(body) && safeJson(body));
    const gql = isJson ? graphqlOf(body) : null;
    if (gql) {
      d.bodyMode = "graphql";
      d.bodyText = gql.query;
      d.gqlVars = gql.variables;
      d.headers = d.headers.filter((h) => !(/^content-type$/i.test(h.key) && /^application\/json\s*$/i.test(h.value)));
    } else if (isJson) {
      d.bodyMode = "json";
      d.bodyText = safeJson(body) ? JSON.stringify(JSON.parse(body), null, 2) : body;
      d.headers = d.headers.filter((h) => !(/^content-type$/i.test(h.key) && /^application\/json\s*$/i.test(h.value)));
    } else if (ct.includes("xml")) {
      d.bodyMode = "xml";
      d.bodyText = body;
    } else if ((!ct || ct.includes("x-www-form-urlencoded")) && !rawBody || ct.includes("x-www-form-urlencoded")) {
      d.bodyMode = "form";
      d.form = body.split("&").filter(Boolean).map((part) => {
        const k = part.indexOf("=");
        const dec = (x: string) => {
          try {
            return decodeURIComponent(x.replace(/\+/g, " "));
          } catch {
            return x;
          }
        };
        return { key: dec(k < 0 ? part : part.slice(0, k)), value: k < 0 ? "" : dec(part.slice(k + 1)), enabled: true };
      });
      d.headers = d.headers.filter((h) => !/^content-type$/i.test(h.key));
    } else {
      d.bodyMode = "text";
      d.bodyText = body;
    }
  }
  d.method = method || (data.length && !getMode) || form.length ? method || "POST" : "GET";
  return d;
}

function safeJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

// ---- draft → cURL ----------------------------------------------------------

const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const hide = (v: string) => (isKcRef(v) ? "<secret>" : v);

/** A curl command for the draft. `{{variables}}` are left as-is; secrets
 *  saved in the Keychain become `<secret>`. OAuth/JWT/login auth turn into an
 *  Authorization placeholder since the token is obtained at send time. */
export function toCurl(d: ApiDraft, auth: ApiAuth): string {
  const parts: string[] = ["curl"];
  if (d.method !== "GET" || (d.bodyMode !== "none" && d.method === "GET")) parts.push("-X", d.method);
  let url = d.url.trim();
  const qs: string[] = [];
  for (const p of d.params.filter((p) => p.enabled && p.key)) {
    // Path variables ({{key}} / :key in the path) fill the URL, as http.rs does.
    const k = p.key.trim();
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const cut = url.search(/[?#]/);
    let path = cut < 0 ? url : url.slice(0, cut);
    const tail = cut < 0 ? "" : url.slice(cut);
    const val = p.value.includes("{{") ? p.value : p.rawSlash
        ? p.value.split("/").map(encodeURIComponent).join("/")
        : encodeURIComponent(p.value);
    // Only the path part: {{x}} in the host (or a leading {{baseUrl}}) is the environment's.
    const s0 = path.includes("://") ? path.indexOf("://") + 3 : 0;
    const slash = path.indexOf("/", s0);
    const hostEnd = slash < 0 ? path.length : slash;
    const head = path.slice(0, hostEnd);
    let rest = path.slice(hostEnd);
    const before = rest;
    rest = rest.replace(new RegExp(`\\{\\{\\s*${esc}\\s*\\}\\}`, "g"), () => val);
    if (/^[A-Za-z_]/.test(k)) rest = rest.replace(new RegExp(`(?<=/):${esc}(?=/|$)`, "g"), () => val);
    if (rest !== before) {
      url = head + rest + tail;
      continue;
    }
    qs.push(`${encodeURIComponent(p.key)}=${encodeURIComponent(p.value)}`);
  }
  const ap: [string, string][] = [];
  const hdr: [string, string][] = [];
  let userArg = "";
  switch (auth.type) {
    case "basic":
      userArg = q(`${auth.username}:${hide(auth.password)}`);
      break;
    case "bearer":
      hdr.push(["Authorization", `${auth.prefix && auth.prefix !== "-" ? auth.prefix : auth.prefix === "-" ? "" : "Bearer"} ${hide(auth.token)}`.trim()]);
      break;
    case "api_key":
      if (auth.location === "query") ap.push([auth.key, hide(auth.value)]);
      else hdr.push([auth.key, hide(auth.value)]);
      break;
    case "oauth2":
    case "jwt":
    case "login":
      hdr.push(["Authorization", "Bearer <token>"]);
      break;
  }
  for (const [k, v] of ap) qs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  if (qs.length) url += (url.includes("?") ? "&" : "?") + qs.join("&");
  parts.push(q(url));
  const urlAt = parts.length - 1;
  if (userArg) parts.push("-u", userArg);
  for (const h of d.headers.filter((h) => h.enabled && h.key)) hdr.push([h.key, hide(h.value)]);
  const hasCt = hdr.some(([k]) => /^content-type$/i.test(k));
  const ctFor: Partial<Record<BodyMode, string>> = { json: "application/json", xml: "application/xml", text: "text/plain", graphql: "application/json" };
  if (!hasCt && ctFor[d.bodyMode]) hdr.push(["Content-Type", ctFor[d.bodyMode]!]);
  for (const [k, v] of hdr) parts.push("-H", q(`${k}: ${v}`));
  if (d.bodyMode === "json" || d.bodyMode === "xml" || d.bodyMode === "text") parts.push("--data-raw", q(d.bodyText));
  if (d.bodyMode === "graphql") parts.push("--data-raw", q(gqlBody(d)));
  if (d.bodyMode === "form")
    for (const f of d.form.filter((f) => f.enabled && f.key)) parts.push("--data-urlencode", q(`${f.key}=${hide(f.value)}`));
  if (d.bodyMode === "multipart")
    for (const f of d.multipart.filter((f) => f.enabled && f.key)) parts.push("-F", q(`${f.key}=${f.isFile ? "@" : ""}${f.value}`));
  if (d.bodyMode === "binary" && d.binaryPath) parts.push("--data-binary", q(`@${d.binaryPath}`));
  if (d.insecure) parts.push("-k");
  if (d.followRedirects) parts.push("-L");
  // URL on the first line, then one flag per line (like devtools' "Copy as cURL").
  const lines: string[] = [parts.slice(0, urlAt + 1).join(" ")];
  for (let i = urlAt + 1; i < parts.length; i++) {
    if (parts[i].startsWith("-") || !lines.length) lines.push(parts[i]);
    else lines[lines.length - 1] += " " + parts[i];
  }
  return lines.join(" \\\n  ");
}

// ---- Postman ---------------------------------------------------------------

type PmKV = { key?: string; value?: unknown; disabled?: boolean; type?: string; src?: string | string[]; enabled?: boolean };
type PmAuth = { type?: string } & Record<string, unknown>;

function pmAuthGet(a: PmAuth, key: string): string {
  const list = a[a.type ?? ""];
  if (Array.isArray(list)) {
    const hit = (list as PmKV[]).find((x) => x.key === key);
    return hit?.value === undefined || hit.value === null ? "" : String(hit.value);
  }
  if (list && typeof list === "object") {
    const v = (list as Record<string, unknown>)[key];
    return v === undefined ? "" : String(v);
  }
  return "";
}

/** Postman auth → ours. Undefined (no `auth` key) means inherit. */
export function pmAuth(a: PmAuth | undefined | null, warn: (m: string) => void): ApiAuth {
  if (!a || !a.type) return { type: "inherit" };
  const g = (k: string) => pmAuthGet(a, k);
  switch (a.type) {
    case "noauth":
      return { type: "none" };
    case "inherit":
      return { type: "inherit" };
    case "basic":
      return { type: "basic", username: g("username"), password: g("password") };
    case "bearer":
      return { type: "bearer", token: g("token"), prefix: "" };
    case "apikey":
      return { type: "api_key", key: g("key") || "X-API-Key", value: g("value"), location: g("in") === "query" ? "query" : "header" };
    case "jwt": {
      const base = defaultAuth("jwt") as Extract<ApiAuth, { type: "jwt" }>;
      return {
        ...base,
        jwt: {
          ...base.jwt,
          alg: g("algorithm") || "HS256",
          secret: g("secret") || g("privateKey"),
          secret_base64: g("isSecretBase64Encoded") === "true",
          payload: g("payload") || base.jwt.payload,
          header: g("header") === "{}" ? "" : g("header"),
        },
        location: g("addTokenTo") === "queryParam" ? "query" : "header",
        param: g("addTokenTo") === "queryParam" ? g("queryParamKey") || "token" : g("headerPrefix"),
      };
    }
    case "oauth2": {
      const base = defaultAuth("oauth2") as { type: "oauth2" } & OAuth2Cfg;
      const grantMap: Record<string, OAuth2Cfg["grant"]> = {
        client_credentials: "client_credentials",
        password_credentials: "password",
        authorization_code: "authorization_code",
        authorization_code_with_pkce: "authorization_code",
      };
      const gt = g("grant_type") || "authorization_code";
      if (!grantMap[gt]) warn(`OAuth grant "${gt}" isn't supported — set to client credentials`);
      return {
        ...base,
        grant: grantMap[gt] ?? "client_credentials",
        pkce: gt === "authorization_code_with_pkce" || base.pkce,
        token_url: g("accessTokenUrl"),
        auth_url: g("authUrl"),
        redirect_uri: /^https?:\/\/(127\.0\.0\.1|localhost)/.test(g("redirect_uri")) ? g("redirect_uri") : "",
        client_id: g("clientId"),
        client_secret: g("clientSecret"),
        client_auth: g("client_authentication") === "header" ? "basic" : "body",
        scope: g("scope"),
        username: g("username"),
        password: g("password"),
        prefix: g("headerPrefix"),
      };
    }
    default:
      warn(`Auth type "${a.type}" isn't supported — imported as no auth`);
      return { type: "none" };
  }
}

const kvs = (list: unknown): KV[] =>
  Array.isArray(list)
    ? (list as PmKV[])
        .filter((x) => x && x.key !== undefined)
        .map((x) => ({ key: String(x.key ?? ""), value: x.value === undefined || x.value === null ? "" : String(x.value), enabled: !x.disabled }))
    : [];

function pmRequest(r: Record<string, unknown> | string, warn: (m: string) => void): ApiDraft {
  const d = emptyDraft();
  if (typeof r === "string") {
    d.url = r;
    return d;
  }
  d.method = String(r.method ?? "GET").toUpperCase();
  const u = r.url as string | Record<string, unknown> | undefined;
  if (typeof u === "string") {
    const s = splitQuery(u);
    d.url = s ? s.url : u;
    d.params = s ? s.params : [];
  } else if (u) {
    const raw = String(u.raw ?? "");
    const s = splitQuery(raw);
    d.url = s ? s.url : raw;
    d.params = Array.isArray(u.query) ? kvs(u.query) : s ? s.params : [];
    // Postman `:pathVar` placeholders → literal values.
    for (const v of kvs(u.variable)) if (v.key && v.value) d.url = d.url.replace(`:${v.key}`, v.value);
  }
  d.headers = kvs(r.header);
  d.auth = pmAuth(r.auth as PmAuth | undefined, warn);
  const b = r.body as Record<string, unknown> | undefined;
  if (b && b.mode && !b.disabled) {
    switch (b.mode) {
      case "raw": {
        const lang = String(((b.options as Record<string, Record<string, unknown>> | undefined)?.raw?.language) ?? "");
        const text = String(b.raw ?? "");
        const ct = d.headers.find((h) => /^content-type$/i.test(h.key))?.value ?? "";
        d.bodyMode = lang === "json" || /json/i.test(ct) ? "json" : lang === "xml" || /xml/i.test(ct) ? "xml" : "text";
        d.bodyText = text;
        break;
      }
      case "urlencoded":
        d.bodyMode = "form";
        d.form = kvs(b.urlencoded);
        break;
      case "formdata":
        d.bodyMode = "multipart";
        d.multipart = Array.isArray(b.formdata)
          ? (b.formdata as PmKV[]).map((f) => ({
              key: String(f.key ?? ""),
              value: f.type === "file" ? String(Array.isArray(f.src) ? f.src[0] ?? "" : f.src ?? "") : String(f.value ?? ""),
              enabled: !f.disabled,
              isFile: f.type === "file",
            }))
          : [];
        break;
      case "file":
        d.bodyMode = "binary";
        d.binaryPath = String((b.file as Record<string, unknown> | undefined)?.src ?? "");
        break;
      case "graphql": {
        const g = b.graphql as Record<string, unknown> | undefined;
        d.bodyMode = "graphql";
        d.bodyText = String(g?.query ?? "");
        d.gqlVars = g?.variables ? String(g.variables) : "";
        break;
      }
    }
  }
  return d;
}

export interface PostmanImport {
  name: string;
  items: ApiNode[];
  auth: ApiAuth;
  /** Collection variables (to offer as an environment). */
  variables: KV[];
  warnings: string[];
  requests: number;
}

export function isPostmanCollection(v: unknown): boolean {
  const o = v as Record<string, unknown> | null;
  return !!o && typeof o === "object" && Array.isArray(o.item) && !!o.info;
}

export function isPostmanEnvironment(v: unknown): boolean {
  const o = v as Record<string, unknown> | null;
  return !!o && typeof o === "object" && Array.isArray(o.values) && !o.item;
}

export function parsePostmanCollection(v: unknown): PostmanImport {
  const o = v as Record<string, unknown>;
  const warnings = new Set<string>();
  const warn = (m: string) => warnings.add(m);
  let requests = 0;
  let scripts = 0;
  const walk = (list: unknown[]): ApiNode[] =>
    list.map((raw) => {
      const it = raw as Record<string, unknown>;
      if (Array.isArray(it.event) && (it.event as { script?: { exec?: string[] } }[]).some((e) => (e.script?.exec ?? []).join("").trim()))
        scripts++;
      if (Array.isArray(it.item)) {
        const f: ApiFolderNode = { type: "folder", id: newId(), name: String(it.name ?? "Folder"), items: walk(it.item) };
        if (it.auth) f.auth = pmAuth(it.auth as PmAuth, warn);
        return f;
      }
      requests++;
      const node: ApiRequestNode = {
        type: "request",
        id: newId(),
        name: String(it.name ?? "Request"),
        draft: pmRequest((it.request ?? {}) as Record<string, unknown>, warn),
      };
      return node;
    });
  const items = walk(o.item as unknown[]);
  if (scripts) warn(`${scripts} pre-request/test script(s) were skipped (scripts aren't supported — use Extract and Auth instead)`);
  const info = (o.info ?? {}) as Record<string, unknown>;
  const auth = o.auth ? pmAuth(o.auth as PmAuth, warn) : { type: "none" as const };
  return {
    name: String(info.name ?? "Imported collection"),
    items,
    auth: auth.type === "inherit" ? { type: "none" } : auth,
    variables: kvs(o.variable),
    warnings: [...warnings],
    requests,
  };
}

export function parsePostmanEnvironment(v: unknown): { name: string; vars: { key: string; value: string; secret: boolean; enabled: boolean }[] } {
  const o = v as Record<string, unknown>;
  const SECRETY = /secret|password|token|api[-_]?key|private/i;
  return {
    name: String(o.name ?? "Imported environment"),
    vars: ((o.values as PmKV[]) ?? [])
      .filter((x) => x && x.key)
      .map((x) => ({
        key: String(x.key),
        value: x.value === undefined || x.value === null ? "" : String(x.value),
        secret: x.type === "secret" || SECRETY.test(String(x.key)),
        enabled: x.enabled !== false,
      })),
  };
}

/** A JSON body shaped like a GraphQL request ({query, variables?, operationName?}). */
function graphqlOf(body: string): { query: string; variables: string } | null {
  try {
    const v = JSON.parse(body) as Record<string, unknown>;
    if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.query !== "string") return null;
    if (Object.keys(v).some((k) => !["query", "variables", "operationName"].includes(k))) return null;
    if (!/^\s*(query|mutation|subscription|fragment|\{)/.test(v.query)) return null;
    return { query: v.query, variables: v.variables != null ? JSON.stringify(v.variables, null, 2) : "" };
  } catch {
    return null;
  }
}

/** Turn a working token request into collection auth.
 *  - An OAuth token call (form/JSON body with `grant_type`) becomes OAuth 2.0
 *    auth, so the token is cached and renewed automatically.
 *  - Anything else becomes "Bearer from login request" pointing at it.
 *  `resBody` (the last response, if any) picks the token field and the
 *  extra fields worth saving (e.g. Salesforce `instance_url`). */
export function authFromTokenRequest(
  d: ApiDraft,
  requestId: string,
  resBody?: string | null,
): { auth: ApiAuth; summary: string } {
  let res: Record<string, unknown> = {};
  try {
    const v = resBody ? JSON.parse(resBody) : null;
    if (v && typeof v === "object" && !Array.isArray(v)) res = v as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  const fields: KV[] =
    d.bodyMode === "form"
      ? d.form.filter((f) => f.enabled && f.key)
      : d.bodyMode === "json"
        ? (() => {
            try {
              const o = JSON.parse(d.bodyText) as Record<string, unknown>;
              return Object.entries(o)
                .filter(([, v]) => typeof v === "string" || typeof v === "number")
                .map(([key, v]) => ({ key, value: String(v), enabled: true }));
            } catch {
              return [];
            }
          })()
        : [];
  // grant_type may also sit in the query string.
  const all = [...fields, ...d.params.filter((p) => p.enabled && p.key)];
  const get = (k: string) => all.find((f) => f.key === k)?.value ?? "";
  const grantRaw = get("grant_type");
  const grants: Record<string, OAuth2Cfg["grant"]> = {
    client_credentials: "client_credentials",
    password: "password",
    "urn:ietf:params:oauth:grant-type:jwt-bearer": "jwt_bearer",
  };
  const grant = grants[grantRaw];
  if (grant) {
    const base = defaultAuth("oauth2") as { type: "oauth2" } & OAuth2Cfg;
    const known = new Set(["grant_type", "client_id", "client_secret", "username", "password", "scope", "audience"]);
    const extra = fields.filter((f) => !known.has(f.key));
    let client_id = get("client_id");
    let client_secret = get("client_secret");
    let client_auth: OAuth2Cfg["client_auth"] = "body";
    if (!client_id && d.auth?.type === "basic") {
      client_id = d.auth.username;
      client_secret = d.auth.password;
      client_auth = "basic";
    }
    // Salesforce returns the org's API host as instance_url; keep it as {{instance_url}}.
    const save = typeof res.instance_url === "string" || /salesforce\.com/i.test(d.url) ? ["instance_url"] : [];
    const auth: ApiAuth = {
      ...base,
      grant,
      token_url: d.url.split("?")[0],
      client_id,
      client_secret,
      client_auth,
      username: get("username"),
      password: get("password"),
      scope: get("scope"),
      audience: get("audience"),
      extra,
      save_fields: save.join(", "),
    };
    return {
      auth,
      summary: `OAuth 2.0 (${grantRaw}) from ${d.url.split("?")[0]}` + (save.length ? `; saves {{${save.join("}}, {{")}}}` : ""),
    };
  }
  const tokenKey = ["access_token", "token", "id_token", "jwt", "accessToken"].find((k) => typeof res[k] === "string") ?? "access_token";
  const path = `$.${tokenKey}`;
  return {
    auth: { type: "login", request_id: requestId, path, prefix: "Bearer" },
    summary: `Bearer token from this request's response (${path})`,
  };
}
