// AI help for the HTTP API pane: explain a failed response, generate a body.
// Everything sent to the model is redacted first — tokens, secret-named
// header/param/form values and credential-looking strings become <redacted>;
// {{variables}} are sent as names, never resolved.

import { complete } from "./ai/termAi";
import { builtinSecretRegex, SECRET_NAME } from "./privacy";
import type { ApiDraft, ApiResponse, KV } from "./apiClient";

const MAX_BODY = 6000;

export function redact(text: string): string {
  return text.replace(builtinSecretRegex(), "<redacted>");
}

const cut = (s: string, n = MAX_BODY) => (s.length > n ? `${s.slice(0, n)}\n…(${s.length - n} more chars)` : s);

function rows(list: KV[]): string {
  return list
    .filter((r) => r.enabled && r.key.trim())
    .map((r) => `  ${r.key}: ${SECRET_NAME.test(r.key) ? "<redacted>" : redact(r.value)}`)
    .join("\n");
}

/** The request as the model sees it (redacted). */
export function describeRequest(d: ApiDraft): string {
  const out = [`${d.method} ${redact(d.url)}`];
  const p = rows(d.params);
  if (p) out.push(`Query params:\n${p}`);
  const h = rows(d.headers);
  if (h) out.push(`Headers:\n${h}`);
  const auth = d.auth?.type ?? "inherit";
  if (auth !== "none") out.push(`Auth: ${auth} (credentials not shown)`);
  switch (d.bodyMode) {
    case "json":
    case "text":
    case "xml":
      if (d.bodyText.trim()) out.push(`Body (${d.bodyMode}):\n${cut(redact(d.bodyText))}`);
      break;
    case "graphql":
      out.push(`GraphQL query:\n${cut(redact(d.bodyText))}`);
      if (d.gqlVars?.trim()) out.push(`GraphQL variables:\n${cut(redact(d.gqlVars))}`);
      break;
    case "form":
      out.push(`Body (application/x-www-form-urlencoded):\n${rows(d.form)}`);
      break;
    case "multipart":
      out.push(`Body (multipart):\n${rows(d.multipart)}`);
      break;
    case "binary":
      out.push("Body: a binary file");
      break;
  }
  return out.join("\n\n");
}

function describeResponse(r: ApiResponse): string {
  const headers = r.headers
    .map(([k, v]) => `  ${k}: ${SECRET_NAME.test(k) ? "<redacted>" : redact(v)}`)
    .join("\n");
  const body = r.body_text === null ? `(binary, ${r.size} bytes)` : cut(redact(r.body_text)) || "(empty)";
  return `${r.http_version} ${r.status} ${r.status_text} — ${r.time_ms} ms\nHeaders:\n${headers}\n\nBody:\n${body}`;
}

/** Ask the model why a request failed and how to fix it. Markdown reply. */
export function explainFailure(d: ApiDraft, res: ApiResponse | null, error: string): Promise<string> {
  const system = [
    "You help a developer debug an HTTP API call in BalauDeck, a desktop API client.",
    "Explain briefly why the request failed and give concrete fixes for THIS request (headers, body, auth, URL).",
    "Use short Markdown: a one-line diagnosis, then a few bullet points. Quote exact header/field names.",
    "Values shown as <redacted> were hidden on purpose — don't ask for them. {{name}} are environment variables.",
  ].join("\n");
  const user = [
    `Request:\n${describeRequest(d)}`,
    res ? `Response:\n${describeResponse(res)}` : `The request didn't get a response. Error:\n${redact(error)}`,
  ].join("\n\n");
  return complete(system, user, 1200);
}

/** Pull the body out of a reply (code fence or bare). */
export function extractBody(text: string): string {
  const fence = text.match(/```[\w-]*\s*\n([\s\S]*?)```/);
  return (fence ? fence[1] : text).trim();
}

/** Write a request body from an instruction. Returns the body text. */
export async function generateBody(d: ApiDraft, instruction: string, lastRes: ApiResponse | null): Promise<string> {
  const kind = d.bodyMode === "xml" ? "XML" : d.bodyMode === "text" ? "plain text" : "JSON";
  const system = [
    `You write HTTP request bodies (${kind}) for BalauDeck, an API client.`,
    `Reply with ONLY the ${kind} body — no explanation, no markdown fences.${kind === "JSON" ? " Pretty-print with 2 spaces." : ""}`,
    "Use realistic but obviously fake sample values. Keep {{variable}} placeholders where the user's body has them.",
  ].join("\n");
  const user = [
    `Request: ${d.method} ${redact(d.url)}`,
    d.bodyText.trim() ? `Current body:\n${cut(redact(d.bodyText), 4000)}` : "",
    lastRes?.body_text ? `Last response from this endpoint (for field names/shape):\n${cut(redact(lastRes.body_text), 3000)}` : "",
    `Instruction: ${instruction}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const out = extractBody(await complete(system, user, 2000));
  if (!out) throw new Error("The model returned nothing.");
  return out;
}
