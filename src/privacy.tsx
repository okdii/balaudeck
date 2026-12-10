// Content-based privacy masking. Complements the section blur: user-defined glob
// patterns (e.g. `*.*.*.*` for IPs) blur their matching text wherever it appears
// as a label, even in sections that are otherwise shown. Applied in React render
// (no DOM surgery), so it never fights React's reconciliation.

import type { ReactNode } from "react";
import { getSettings } from "./settings";

// Compiled regex is cached until the pattern list changes.
let cacheKey = "";
let cacheRe: RegExp | null = null;

/** One glob → a regex source. Every character is literal except `*`, which
 *  matches a run of letters/digits/hyphens (a single "segment"). */
function globToSource(glob: string): string {
  const escaped = glob.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return escaped.replace(/\\\*/g, "[A-Za-z0-9-]+");
}

/** True when privacy is on and some pattern matches `text` — used to decide
 *  whether an editable field should show a masked read-view instead. */
export function hasPrivacyMatch(text: string): boolean {
  if (!getSettings().privacyOn || !text) return false;
  const re = privacyRegex();
  if (!re) return false;
  re.lastIndex = 0;
  return re.test(text);
}

/** Combined case-insensitive regex for all non-empty patterns, or null. */
export function privacyRegex(): RegExp | null {
  const pats = getSettings()
    .privacyPatterns.map((p) => p.trim())
    .filter(Boolean);
  const key = pats.join("\n");
  if (key === cacheKey) return cacheRe;
  cacheKey = key;
  try {
    cacheRe = pats.length ? new RegExp(pats.map(globToSource).join("|"), "gi") : null;
  } catch {
    cacheRe = null; // A malformed pattern just disables matching.
  }
  return cacheRe;
}

/** Plain-string variant of {@link maskText} for HTML attributes (`alt`,
 *  `aria-label`) that can't hold React nodes: replaces each privacy-pattern
 *  match with bullets so the sensitive substring never reaches the DOM. Returns
 *  the text unchanged when privacy is off or nothing matches. */
export function redactText(text: string): string {
  const s = getSettings();
  if (!s.privacyOn || !text) return text;
  const re = privacyRegex();
  if (!re) return text;
  re.lastIndex = 0;
  return text.replace(re, (m) => "•".repeat(Math.max(1, m.length)));
}

/** Wrap substrings matching any active privacy pattern in a blur span. Returns
 *  the text unchanged when privacy is off or no pattern matches — so only the
 *  matched text (e.g. the IP) blurs while the rest of the label stays readable.
 *  Hover a match to reveal it. */
export function maskText(text: string): ReactNode {
  const s = getSettings();
  if (!s.privacyOn || !text) return text;
  const re = privacyRegex();
  if (!re) return text;
  re.lastIndex = 0;

  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <span className="pv-pattern" key={key++}>
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++; // guard against zero-width loops
  }
  if (!out.length) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// ---------------------------------------------------------------------------
// Secret detection (HTTP API pane). With privacy on, credential-looking tokens
// blur wherever they're shown — URL, bodies, headers, responses — on top of
// the user's own patterns. Only the token blurs; the rest stays readable.

const KEY = String.raw`[\w.-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|apikey|signature|sig|session|cookie|credential|private[_-]?key|client_assertion|refresh|auth(?:orization)?|code_verifier)[\w.-]*`;
// Keys about a secret rather than holding one: token_type, auth_url, expires_in…
const NOT_KEY = String.raw`(?![\w.-]*(?:_type|_url|_uri|_endpoint|expires|_in|_at)["=:])`;
const SECRET_SOURCES = [
  // JWT / JWS
  String.raw`\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*`,
  // Authorization schemes
  String.raw`(?<=\b(?:Bearer|Basic|Token|Digest|OAuth)\s+)[A-Za-z0-9._~+/=!:-]{8,}`,
  // JSON: "client_secret": "…"
  String.raw`(?<="${NOT_KEY}${KEY}"\s*:\s*")[^"\n]+`,
  // query / form / env style: access_token=…  password: …
  String.raw`(?<=(?:^|[?&\s;,"'])${NOT_KEY}${KEY}=)[^&#\s"';,]+`,
  // long random strings (40+ chars mixing letters and digits)
  String.raw`(?<![A-Za-z0-9_/-])(?=[A-Za-z0-9_=+/-]*\d)(?=[A-Za-z0-9_=+/-]*[A-Za-z])[A-Za-z0-9_=+/-]{40,}`,
];

let alwaysRe: RegExp | null = null;
/** The built-in secret detector regardless of privacy mode — used to redact
 *  what's sent to the AI. */
export function builtinSecretRegex(): RegExp {
  if (!alwaysRe) alwaysRe = new RegExp(SECRET_SOURCES.join("|"), "gi");
  alwaysRe.lastIndex = 0;
  return alwaysRe;
}

let secretKey = "";
let secretRe: RegExp | null = null;

/** Secrets + user patterns, case-insensitive, global. Null when privacy is off. */
export function secretRegex(): RegExp | null {
  const s = getSettings();
  if (!s.privacyOn) return null;
  const user = privacyRegex();
  const key = user?.source ?? "";
  if (secretRe && key === secretKey) return secretRe;
  secretKey = key;
  const parts = [...SECRET_SOURCES, ...(user ? [user.source] : [])];
  try {
    secretRe = new RegExp(parts.join("|"), "gi");
  } catch {
    secretRe = new RegExp(SECRET_SOURCES.join("|"), "gi");
  }
  return secretRe;
}

/** String variant of {@link maskSecrets} for attributes (`title`). */
export function redactSecrets(text: string): string {
  const re = secretRegex();
  if (!re || !text) return text;
  re.lastIndex = 0;
  return text.replace(re, (m) => "•".repeat(Math.min(8, Math.max(1, m.length))));
}

/** Header/param/field names whose whole value is a secret. */
export const SECRET_NAME = /authorization|token|secret|passw|pwd|api[-_]?key|cookie|session|signature|credential|private/i;

/** True when privacy is on and `text` holds a secret (or a user-pattern match).
 *  `name`: the field's key — a secret-looking name makes any value secret. */
export function hasSecret(text: string, name?: string): boolean {
  if (!getSettings().privacyOn || !text) return false;
  if (name && SECRET_NAME.test(name)) return true;
  const re = secretRegex();
  if (!re) return false;
  re.lastIndex = 0;
  return re.test(text);
}

/** Like {@link maskText}, but also blurs detected secrets. With `name` set to a
 *  secret-looking key (e.g. a header name), the whole value blurs. */
export function maskSecrets(text: string, name?: string): ReactNode {
  if (!getSettings().privacyOn || !text) return text;
  if (name && SECRET_NAME.test(name)) return <span className="pv-pattern">{text}</span>;
  const re = secretRegex();
  if (!re) return text;
  re.lastIndex = 0;
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <span className="pv-pattern" key={key++}>
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (!out.length) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A URL's host (`scheme://host:port`), or null for `{{var}}` hosts / no host. */
function urlHostSplit(url: string): [string, string, string] | null {
  const m = /^((?:[a-z][a-z0-9+.-]*:)?\/\/)?([^/\s?#]+)(.*)$/is.exec(url.trim());
  if (!m || !m[2] || /^\{\{[^}]*\}\}$/.test(m[2])) return null;
  // Bare text without a scheme only counts as a host when it looks like one.
  if (!m[1] && !/[.:]/.test(m[2])) return null;
  return [m[1] ?? "", m[2], m[3]];
}

/** In privacy mode an endpoint's host is sensitive (it names the customer /
 *  org): true when `url` has a literal host to hide. */
export function hasEndpoint(url: string): boolean {
  const st = getSettings();
  return st.privacyOn && st.privacy.endpoints && !!url && urlHostSplit(url) !== null;
}

/** {@link maskSecrets} plus the URL's host blurred in privacy mode. */
export function maskEndpoint(url: string): ReactNode {
  const st = getSettings();
  if (!st.privacyOn || !url) return url;
  if (!st.privacy.endpoints) return maskSecrets(url);
  const parts = urlHostSplit(url);
  if (!parts) return maskSecrets(url);
  const [scheme, host, rest] = parts;
  return (
    <>
      {scheme}
      <span className="pv-pattern">{host}</span>
      {maskSecrets(rest)}
    </>
  );
}

/** Attribute (`title`) variant of {@link maskEndpoint}. */
export function redactEndpoint(url: string): string {
  const st = getSettings();
  if (!st.privacyOn || !url) return url;
  if (!st.privacy.endpoints) return redactSecrets(url);
  const parts = urlHostSplit(url);
  if (!parts) return redactSecrets(url);
  return parts[0] + "••••" + redactSecrets(parts[2]);
}
