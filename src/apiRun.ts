// Sending a draft the way the HTTP API pane does — auth inheritance, "Bearer
// from login request", extract rules — shared by the pane and the runner.

import { api } from "./api";
import { collData, extractValue, findRequest, inheritedAuth } from "./apiStore";
import { emptyDraft, httpSend, type ApiAuth, type ApiDraft, type ApiResponse, type Route, type StreamEvent } from "./apiClient";
import type { ApiCollectionRec } from "./types";

/** Tokens from "Bearer from login request" auth, per login request + env.
 *  Memory only — never persisted. */
export const LOGIN_TOKENS = new Map<string, string>();

/** The auth a request really uses (inherit resolved). */
export function effectiveAuth(colls: ApiCollectionRec[], draft: ApiDraft, savedId?: string): ApiAuth {
  const a = draft.auth ?? { type: "inherit" };
  if (a.type !== "inherit") return a;
  return inheritedAuth(colls, savedId)?.auth ?? { type: "none" };
}

/** Fill a "Check in DB" SQL template from a response:
 *  `{{res.$.id}}` / `{{res.header:Location}}` (extract syntax) and plain
 *  environment `{{vars}}`. Values are SQL-quoted-safe (' doubled); the
 *  template supplies the quotes. Unknown placeholders are left in place and
 *  listed in `missing`. */
export function fillDbTemplate(
  tpl: string,
  res: ApiResponse,
  vars: Record<string, string>,
): { sql: string; missing: string[] } {
  const missing: string[] = [];
  const sql = tpl.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (all, name: string) => {
    let v: string | null | undefined;
    if (name.startsWith("res.")) v = extractValue(name.slice(4), res.body_text, res.headers);
    else v = vars[name];
    if (v == null || v === "") {
      if (!missing.includes(name)) missing.push(name);
      return all;
    }
    return String(v).replace(/'/g, "''");
  });
  return { sql, missing };
}

/** A collection's route: SSH tunnel, proxy and TLS settings. */
export function routeOf(c: ApiCollectionRec | undefined | null): Route | null {
  if (!c) return null;
  const net = collData(c).net ?? {};
  return { viaSsh: c.via_ssh_profile_id || null, ...net };
}

type LoginAuth = Extract<ApiAuth, { type: "login" }>;

/** Run the login request of "Bearer from login request" auth; caches the token. */
async function loginToken(id: string, a: LoginAuth, d: ApiDraft, colls: ApiCollectionRec[]): Promise<string> {
  const hit = findRequest(colls, a.request_id);
  if (!hit) throw new Error("Login request not found — pick it again in the Auth tab");
  const ld: ApiDraft = { ...emptyDraft(), ...hit.node.draft, envId: d.envId };
  let la = effectiveAuth(colls, ld, hit.node.id);
  if (la.type === "login") la = { type: "none" };
  const r = await httpSend(id, ld, la, routeOf(hit.coll));
  if (r.status >= 400) throw new Error(`Login request "${hit.node.name}" failed: ${r.status} ${r.status_text}`);
  const v = extractValue(a.path || "$.token", r.body_text, r.headers);
  if (!v) throw new Error(`Login response has no ${a.path || "$.token"}`);
  LOGIN_TOKENS.set(`${a.request_id}|${d.envId ?? ""}`, v);
  return v;
}

/** The auth to open a WebSocket with: login auth becomes its Bearer token. */
export async function socketAuth(id: string, d: ApiDraft, colls: ApiCollectionRec[]): Promise<ApiAuth> {
  const a = effectiveAuth(colls, d, d.savedId);
  if (a.type !== "login") return a;
  const token = LOGIN_TOKENS.get(`${a.request_id}|${d.envId ?? ""}`) ?? (await loginToken(id, a, d, colls));
  return { type: "bearer", token, prefix: a.prefix };
}

/** Send, handling "Bearer from login request": run the login request for a
 *  token (cached in memory), and on a 401 log in again and retry once.
 *  `note` describes what happened with login auth ("" otherwise). */
export async function sendDraft(
  id: string,
  d: ApiDraft,
  colls: ApiCollectionRec[],
  route: Route | null,
  onEvent?: (e: StreamEvent) => void,
): Promise<{ res: ApiResponse; note: string }> {
  const a = effectiveAuth(colls, d, d.savedId);
  if (a.type !== "login") return { res: await httpSend(id, d, a, route, onEvent), note: "" };
  const key = `${a.request_id}|${d.envId ?? ""}`;
  const login = () => loginToken(id, a, d, colls);
  const bearer = (token: string): ApiAuth => ({ type: "bearer", token, prefix: a.prefix });
  let token = LOGIN_TOKENS.get(key);
  const cached = !!token;
  if (!token) token = await login();
  let res = await httpSend(id, d, bearer(token), route, onEvent);
  if (res.status === 401 && cached) {
    token = await login();
    res = await httpSend(id, d, bearer(token), route, onEvent);
    return { res, note: "401 with cached token → logged in again and retried" };
  }
  return { res, note: cached ? "Login: cached token" : "Login: new token" };
}

export interface ExtractOutcome {
  key: string;
  ok: boolean;
  note: string;
}

/** Store the draft's extract rules into its environment. Returns one outcome
 *  per rule (empty when there are none). */
export async function applyExtracts(d: ApiDraft, r: ApiResponse): Promise<ExtractOutcome[]> {
  const rules = d.extracts.filter((x) => x.enabled && x.key.trim() && x.value.trim());
  if (!rules.length) return [];
  if (!d.envId) return rules.map((x) => ({ key: x.key, ok: false, note: "pick an environment to store it" }));
  const out: ExtractOutcome[] = [];
  for (const x of rules) {
    const v = extractValue(x.value, r.body_text, r.headers);
    if (v === undefined) {
      out.push({ key: x.key, ok: false, note: `${x.value} not found` });
      continue;
    }
    try {
      await api.apiEnvSetVar(d.envId, x.key.trim(), v);
      out.push({ key: x.key, ok: true, note: v.length > 40 ? `${v.slice(0, 40)}…` : v });
    } catch (e) {
      out.push({ key: x.key, ok: false, note: String(e) });
    }
  }
  return out;
}
