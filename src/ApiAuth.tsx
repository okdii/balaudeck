// Auth editor for the HTTP API pane (request, folder and collection level),
// plus a JWT decoder. Secrets typed here are moved to the Keychain on save and
// shown afterwards only as "saved"; `{{variables}}` are kept as typed.

import { useEffect, useMemo, useState } from "react";
import { Icon } from "./Icon";
import { maskText } from "./privacy";
import type { ApiCollectionRec } from "./types";
import {
  AUTH_TYPES,
  defaultAuth,
  isKcRef,
  isRef,
  type ApiAuth,
  type AuthType,
  type JwtCfg,
  type KV,
  type OAuth2Cfg,
} from "./apiClient";
import { collData, type ApiNode } from "./apiStore";

const JWT_ALGS = ["HS256", "HS384", "HS512", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "EdDSA"];

const noAuto = { spellCheck: false, autoCapitalize: "off", autoCorrect: "off" } as const;

/** Text field for a secret: masked, with a "saved in Keychain" placeholder. */
function SecretInput({
  value,
  onChange,
  placeholder,
  multiline,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  multiline?: boolean;
}) {
  const saved = isKcRef(value);
  const shown = saved ? "" : value;
  const ph = saved ? "•••••• saved in Keychain — type to replace" : placeholder;
  if (multiline)
    return (
      <textarea
        className="api-auth-pem"
        value={shown}
        placeholder={ph}
        onChange={(e) => onChange(e.target.value)}
        rows={4}
        {...noAuto}
      />
    );
  return (
    <input
      type={isRef(shown) ? "text" : "password"}
      value={shown}
      placeholder={ph}
      onChange={(e) => onChange(e.target.value)}
      autoComplete="off"
      {...noAuto}
    />
  );
}

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <label className="api-auth-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

function JwtFields({ j, onChange, forAssertion }: { j: JwtCfg; onChange: (j: JwtCfg) => void; forAssertion?: boolean }) {
  const hs = j.alg.startsWith("HS");
  return (
    <>
      <Field label="Algorithm">
        <select value={j.alg} onChange={(e) => onChange({ ...j, alg: e.target.value })}>
          {JWT_ALGS.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </Field>
      <Field
        label={hs ? "Secret" : "Private key (PEM)"}
        hint={hs ? undefined : "PKCS#8 / PKCS#1 PEM, or {{variable}}. EC keys must be PKCS#8."}
      >
        <SecretInput
          value={j.secret}
          onChange={(secret) => onChange({ ...j, secret })}
          placeholder={hs ? "secret or {{variable}}" : "-----BEGIN PRIVATE KEY-----"}
          multiline={!hs}
        />
      </Field>
      {hs && (
        <label className="check-row">
          <input
            type="checkbox"
            checked={j.secret_base64}
            onChange={(e) => onChange({ ...j, secret_base64: e.target.checked })}
          />
          Secret is base64-encoded
        </label>
      )}
      <Field
        label="Payload (claims)"
        hint={
          forAssertion
            ? "iss/sub default to the client ID, aud to the token URL, exp to 5 minutes."
            : "JSON; {{variables}} allowed."
        }
      >
        <textarea
          className="api-auth-json"
          value={j.payload}
          onChange={(e) => onChange({ ...j, payload: e.target.value })}
          rows={4}
          {...noAuto}
        />
      </Field>
      <Field label="Header fields" hint='Optional JSON, e.g. {"kid": "key-1"}'>
        <input value={j.header} onChange={(e) => onChange({ ...j, header: e.target.value })} placeholder='{"kid": ""}' {...noAuto} />
      </Field>
      <div className="api-auth-checks">
        <label className="check-row">
          <input type="checkbox" checked={j.iat} onChange={(e) => onChange({ ...j, iat: e.target.checked })} />
          iat = now
        </label>
        <label className="check-row">
          <input type="checkbox" checked={j.jti} onChange={(e) => onChange({ ...j, jti: e.target.checked })} />
          random jti
        </label>
        <label className="check-row">
          exp = now +
          <input
            type="number"
            min={0}
            className="api-auth-num"
            value={j.exp_secs}
            onChange={(e) => onChange({ ...j, exp_secs: Math.max(0, Number(e.target.value) || 0) })}
          />
          s
        </label>
      </div>
    </>
  );
}

function ExtraParams({ rows, onChange }: { rows: KV[]; onChange: (r: KV[]) => void }) {
  const all = [...rows, { key: "", value: "", enabled: true }];
  return (
    <div className="api-kv">
      {all.map((r, i) => (
        <div key={i} className="api-kv-row api-auth-extra">
          <input
            value={r.key}
            placeholder="param"
            onChange={(e) => {
              const n = all.map((x, j) => (j === i ? { ...x, key: e.target.value } : x));
              onChange(n.filter((x) => x.key || x.value));
            }}
            {...noAuto}
          />
          <input
            value={r.value}
            placeholder="value"
            onChange={(e) => {
              const n = all.map((x, j) => (j === i ? { ...x, value: e.target.value } : x));
              onChange(n.filter((x) => x.key || x.value));
            }}
            {...noAuto}
          />
        </div>
      ))}
    </div>
  );
}

function OAuthFields({ o, onChange }: { o: ApiAuth & OAuth2Cfg; onChange: (a: ApiAuth) => void }) {
  const set = (patch: Partial<OAuth2Cfg>) => onChange({ ...o, ...patch });
  const needsAssertion = o.grant === "jwt_bearer" || o.client_auth === "private_key_jwt";
  return (
    <>
      <Field label="Grant type">
        <select value={o.grant} onChange={(e) => set({ grant: e.target.value as OAuth2Cfg["grant"] })}>
          <option value="client_credentials">Client credentials</option>
          <option value="password">Password</option>
          <option value="authorization_code">Authorization code (+PKCE)</option>
          <option value="jwt_bearer">JWT bearer assertion</option>
        </select>
      </Field>
      {o.grant === "authorization_code" && (
        <>
          <Field label="Auth URL">
            <input value={o.auth_url} onChange={(e) => set({ auth_url: e.target.value })} placeholder="https://idp.example.com/authorize" {...noAuto} />
          </Field>
          <Field label="Redirect URI" hint="Leave empty to use a free http://127.0.0.1 port. Desktop only.">
            <input value={o.redirect_uri} onChange={(e) => set({ redirect_uri: e.target.value })} placeholder="http://127.0.0.1:8765/callback" {...noAuto} />
          </Field>
          <label className="check-row">
            <input type="checkbox" checked={o.pkce} onChange={(e) => set({ pkce: e.target.checked })} />
            Use PKCE (S256)
          </label>
        </>
      )}
      <Field label="Token URL">
        <input value={o.token_url} onChange={(e) => set({ token_url: e.target.value })} placeholder="https://login.example.com/oauth2/token" {...noAuto} />
      </Field>
      <Field label="Client ID">
        <input value={o.client_id} onChange={(e) => set({ client_id: e.target.value })} placeholder="client id or {{variable}}" {...noAuto} />
      </Field>
      <Field label="Client authentication">
        <select value={o.client_auth} onChange={(e) => set({ client_auth: e.target.value as OAuth2Cfg["client_auth"] })}>
          <option value="body">Credentials in body (form)</option>
          <option value="basic">Basic auth header</option>
          <option value="private_key_jwt">private_key_jwt (signed assertion)</option>
        </select>
      </Field>
      {o.client_auth !== "private_key_jwt" && (
        <Field label="Client secret">
          <SecretInput value={o.client_secret} onChange={(client_secret) => set({ client_secret })} placeholder="secret or {{variable}}" />
        </Field>
      )}
      {o.grant === "password" && (
        <>
          <Field label="Username">
            <input value={o.username} onChange={(e) => set({ username: e.target.value })} {...noAuto} />
          </Field>
          <Field label="Password">
            <SecretInput value={o.password} onChange={(password) => set({ password })} />
          </Field>
        </>
      )}
      <Field label="Scope">
        <input value={o.scope} onChange={(e) => set({ scope: e.target.value })} placeholder="optional, space-separated" {...noAuto} />
      </Field>
      <Field label="Audience">
        <input value={o.audience} onChange={(e) => set({ audience: e.target.value })} placeholder="optional" {...noAuto} />
      </Field>
      {needsAssertion && (
        <fieldset className="api-auth-sub">
          <legend>{o.grant === "jwt_bearer" ? "Assertion JWT" : "Client assertion JWT"}</legend>
          <JwtFields j={o.assertion} onChange={(assertion) => set({ assertion })} forAssertion />
        </fieldset>
      )}
      <Field
        label="Save from token response"
        hint="Comma-separated fields copied into the environment, e.g. instance_url (Salesforce) — then use {{instance_url}} in the URL."
      >
        <input value={o.save_fields} onChange={(e) => set({ save_fields: e.target.value })} placeholder="instance_url" {...noAuto} />
      </Field>
      <Field label="Header prefix" hint='Default: the token_type ("Bearer"). "-" sends the bare token.'>
        <input value={o.prefix} onChange={(e) => set({ prefix: e.target.value })} placeholder="Bearer" {...noAuto} />
      </Field>
      <Field label="Extra token-request params">
        <ExtraParams rows={o.extra} onChange={(extra) => set({ extra })} />
      </Field>
    </>
  );
}

/** Every saved request, for the "login request" picker. */
function allRequests(colls: ApiCollectionRec[]) {
  const out: { id: string; label: string }[] = [];
  for (const c of colls) {
    const walk = (items: ApiNode[], path: string) => {
      for (const n of items) {
        if (n.type === "folder") walk(n.items, `${path}${n.name} / `);
        else out.push({ id: n.id, label: `${path}${n.name}` });
      }
    };
    walk(collData(c).items, `${c.name} / `);
  }
  return out;
}

export function AuthEditor({
  auth,
  onChange,
  collections,
  allowInherit = true,
  inheritedFrom,
  selfId,
}: {
  auth: ApiAuth;
  onChange: (a: ApiAuth) => void;
  collections: ApiCollectionRec[];
  allowInherit?: boolean;
  /** Label of what "inherit" currently resolves to. */
  inheritedFrom?: string;
  /** Saved request id being edited (excluded from the login picker). */
  selfId?: string;
}) {
  const reqs = useMemo(() => allRequests(collections).filter((r) => r.id !== selfId), [collections, selfId]);
  return (
    <div className="api-auth">
      <Field label="Type">
        <select
          value={auth.type}
          onChange={(e) => onChange(defaultAuth(e.target.value as AuthType))}
        >
          {AUTH_TYPES.filter((t) => allowInherit || t.type !== "inherit").map((t) => (
            <option key={t.type} value={t.type}>
              {t.label}
            </option>
          ))}
        </select>
      </Field>
      {auth.type === "inherit" && (
        <p className="settings-hint">{inheritedFrom ? <>Uses {inheritedFrom}.</> : "No parent auth — sent without auth."}</p>
      )}
      {auth.type === "none" && <p className="settings-hint">No Authorization header is added.</p>}
      {auth.type === "basic" && (
        <>
          <Field label="Username">
            <input value={auth.username} onChange={(e) => onChange({ ...auth, username: e.target.value })} {...noAuto} />
          </Field>
          <Field label="Password">
            <SecretInput value={auth.password} onChange={(password) => onChange({ ...auth, password })} />
          </Field>
        </>
      )}
      {auth.type === "bearer" && (
        <>
          <Field label="Token">
            <SecretInput value={auth.token} onChange={(token) => onChange({ ...auth, token })} placeholder="token or {{variable}}" />
          </Field>
          <Field label="Prefix" hint='Default "Bearer". "-" sends the bare token.'>
            <input value={auth.prefix} onChange={(e) => onChange({ ...auth, prefix: e.target.value })} placeholder="Bearer" {...noAuto} />
          </Field>
        </>
      )}
      {auth.type === "login" && (
        <>
          <Field label="Login request" hint="A saved request that returns the token (e.g. POST /auth/login). It runs first, again whenever this request gets a 401, then this one is retried.">
            <select value={auth.request_id} onChange={(e) => onChange({ ...auth, request_id: e.target.value })}>
              <option value="">— pick a saved request —</option>
              {reqs.map((r) => (
                <option key={r.id} value={r.id}>
                  {maskText(r.label)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Token location" hint="JSONPath into the login response, or header:Name.">
            <input value={auth.path} onChange={(e) => onChange({ ...auth, path: e.target.value })} placeholder="$.token" {...noAuto} />
          </Field>
          <Field label="Prefix" hint='Default "Bearer". "-" sends the bare token.'>
            <input value={auth.prefix} onChange={(e) => onChange({ ...auth, prefix: e.target.value })} placeholder="Bearer" {...noAuto} />
          </Field>
        </>
      )}
      {auth.type === "api_key" && (
        <>
          <Field label="Key">
            <input value={auth.key} onChange={(e) => onChange({ ...auth, key: e.target.value })} {...noAuto} />
          </Field>
          <Field label="Value">
            <SecretInput value={auth.value} onChange={(value) => onChange({ ...auth, value })} placeholder="key or {{variable}}" />
          </Field>
          <Field label="Add to">
            <select value={auth.location} onChange={(e) => onChange({ ...auth, location: e.target.value as "header" | "query" })}>
              <option value="header">Header</option>
              <option value="query">Query params</option>
            </select>
          </Field>
        </>
      )}
      {auth.type === "jwt" && (
        <>
          <JwtFields j={auth.jwt} onChange={(jwt) => onChange({ ...auth, jwt })} />
          <Field label="Send in">
            <select value={auth.location} onChange={(e) => onChange({ ...auth, location: e.target.value as "header" | "query" })}>
              <option value="header">Authorization header</option>
              <option value="query">Query param</option>
            </select>
          </Field>
          <Field label={auth.location === "query" ? "Param name" : "Prefix"}>
            <input
              value={auth.param}
              onChange={(e) => onChange({ ...auth, param: e.target.value })}
              placeholder={auth.location === "query" ? "token" : "Bearer"}
              {...noAuto}
            />
          </Field>
          <p className="settings-hint">A fresh token is signed for every send.</p>
        </>
      )}
      {auth.type === "oauth2" && <OAuthFields o={auth} onChange={onChange} />}
      {auth.type !== "inherit" && auth.type !== "none" && auth.type !== "login" && (
        <p className="settings-hint">
          <Icon name="lock" size={11} /> Secrets are moved to the Keychain when you save. Or reference an environment
          secret with <code>{"{{name}}"}</code>.
        </p>
      )}
    </div>
  );
}

/** Modal editing a folder's / collection's auth (used by requests that inherit). */
export function AuthModal({
  title,
  auth,
  collections,
  onClose,
  onSave,
  allowInherit = false,
}: {
  title: string;
  allowInherit?: boolean;
  auth: ApiAuth;
  collections: ApiCollectionRec[];
  onClose: () => void;
  onSave: (a: ApiAuth) => Promise<void>;
}) {
  const [a, setA] = useState<ApiAuth>(auth);
  const [error, setError] = useState("");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="pane-overlay" onClick={onClose}>
      <div className="modal api-auth-modal" onClick={(e) => e.stopPropagation()}>
        <h3>{title}</h3>
        <AuthEditor
          auth={a}
          onChange={setA}
          collections={collections}
          allowInherit={allowInherit}
          inheritedFrom={allowInherit ? "the parent folder or collection auth" : undefined}
        />
        {error && <pre className="error">{error}</pre>}
        <div className="form-row end">
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            onClick={async () => {
              try {
                await onSave(a);
                onClose();
              } catch (e) {
                setError(String(e));
              }
            }}
          >
            <Icon name="save" size={13} /> Save
          </button>
        </div>
      </div>
    </div>
  );
}

// ---- JWT inspector ----------------------------------------------------------

function b64urlDecode(s: string): string {
  const b = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function decodeJwt(token: string): { header: unknown; payload: unknown; error?: string } {
  const parts = token.trim().replace(/^Bearer\s+/i, "").split(".");
  if (parts.length < 2) return { header: null, payload: null, error: "Not a JWT (expected header.payload.signature)" };
  try {
    return { header: JSON.parse(b64urlDecode(parts[0])), payload: JSON.parse(b64urlDecode(parts[1])) };
  } catch (e) {
    return { header: null, payload: null, error: `Can't decode: ${e}` };
  }
}

function timeClaim(v: unknown): string | null {
  if (typeof v !== "number") return null;
  const d = new Date(v * 1000);
  const diff = Math.round((v * 1000 - Date.now()) / 1000);
  const rel = Math.abs(diff) < 90 ? `${Math.abs(diff)}s` : Math.abs(diff) < 5400 ? `${Math.round(Math.abs(diff) / 60)}m` : `${Math.round(Math.abs(diff) / 3600)}h`;
  return `${d.toLocaleString()} (${diff >= 0 ? "in " + rel : rel + " ago"})`;
}

export function JwtInspector({ initial, onClose }: { initial?: string; onClose: () => void }) {
  const [tok, setTok] = useState(initial ?? "");
  const d = tok.trim() ? decodeJwt(tok) : null;
  const p = (d?.payload ?? {}) as Record<string, unknown>;
  const exp = typeof p.exp === "number" ? p.exp : null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="pane-overlay" onClick={onClose}>
      <div className="modal api-jwt-modal" onClick={(e) => e.stopPropagation()}>
        <h3>JWT inspector</h3>
        <textarea
          className="api-auth-json"
          autoFocus
          rows={3}
          value={tok}
          onChange={(e) => setTok(e.target.value)}
          placeholder="Paste a JWT (eyJ…)"
          {...noAuto}
        />
        {d?.error && <pre className="error">{d.error}</pre>}
        {d && !d.error && (
          <>
            {exp !== null && (
              <p className={"api-jwt-exp" + (exp * 1000 < Date.now() ? " expired" : "")}>
                {exp * 1000 < Date.now() ? "Expired" : "Valid until"} {timeClaim(exp)}
              </p>
            )}
            <h4>Header</h4>
            <pre className="api-jwt-pre">{JSON.stringify(d.header, null, 2)}</pre>
            <h4>Payload</h4>
            <pre className="api-jwt-pre">{maskText(JSON.stringify(d.payload, null, 2))}</pre>
            {(["iat", "nbf", "exp"] as const)
              .filter((k) => typeof p[k] === "number")
              .map((k) => (
                <div key={k} className="api-jwt-time">
                  <code>{k}</code> {timeClaim(p[k])}
                </div>
              ))}
            <p className="settings-hint">Decoded locally; the signature is not verified.</p>
          </>
        )}
        <div className="form-row end">
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
