// New / edit an HTTP API connection: a saved collection listed in the sidebar
// like SSH/DB profiles (name, folder, tags). A new one can start empty or from
// a Postman collection / cURL command; an existing one can import more into it.

import { useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { cleanTags, folderTree, type ApiCollectionRec, type Folder, type SshProfile } from "./types";
import { vaultSecrets, type ApiAuth } from "./apiClient";
import { collData, newId, type ApiNode, type CollectionData } from "./apiStore";
import {
  isPostmanCollection,
  isPostmanEnvironment,
  looksLikeCurl,
  parseCurl,
  parsePostmanCollection,
  parsePostmanEnvironment,
} from "./apiImport";

type Source = "empty" | "file" | "paste";

interface Parsed {
  name?: string;
  items: ApiNode[];
  auth?: ApiAuth;
  /** Postman collection variables → offered as an environment. */
  vars?: { key: string; value: string }[];
  /** A Postman environment file: becomes an environment, no requests. */
  env?: ReturnType<typeof parsePostmanEnvironment>;
  warnings: string[];
  summary: string;
}

/** Parse pasted/loaded text: a Postman collection or environment (JSON), or a curl command. */
function parseSource(text: string): Parsed {
  const t = text.trim();
  if (!t) throw new Error("Nothing to import");
  if (looksLikeCurl(t)) {
    const draft = parseCurl(t);
    let name = draft.url;
    try {
      name = new URL(draft.url.replace(/\{\{[^}]*\}\}/g, "x")).pathname || draft.url;
    } catch {
      /* keep the raw url */
    }
    return {
      items: [{ type: "request", id: newId(), name: `${draft.method} ${name}`.slice(0, 80), draft }],
      warnings: [],
      summary: "1 request from cURL",
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(t);
  } catch {
    throw new Error("Not a curl command or Postman JSON");
  }
  if (isPostmanCollection(json)) {
    const p = parsePostmanCollection(json);
    return {
      name: p.name,
      items: p.items,
      auth: p.auth,
      vars: p.variables.filter((v) => v.key).map((v) => ({ key: v.key, value: v.value })),
      warnings: p.warnings,
      summary: `${p.requests} request${p.requests === 1 ? "" : "s"} from Postman “${p.name}”` +
        (p.variables.length ? ` · ${p.variables.length} variable${p.variables.length === 1 ? "" : "s"}` : ""),
    };
  }
  if (isPostmanEnvironment(json)) {
    const env = parsePostmanEnvironment(json);
    return { items: [], env, warnings: [], summary: `Environment “${env.name}” · ${env.vars.length} variables` };
  }
  throw new Error("Unrecognised JSON — expected a Postman collection (v2.0/v2.1) or environment");
}

/** Move literal auth secrets of imported nodes into the Keychain. */
async function vaultTree(items: ApiNode[]): Promise<ApiNode[]> {
  const out: ApiNode[] = [];
  for (const n of items) {
    if (n.type === "folder") {
      out.push({ ...n, auth: n.auth ? await vaultSecrets(n.auth, n.id) : n.auth, items: await vaultTree(n.items) });
    } else {
      out.push({ ...n, draft: { ...n.draft, auth: await vaultSecrets(n.draft.auth, n.id) } });
    }
  }
  return out;
}

/** Save a Postman environment (or collection variables) as an API environment. */
async function saveEnv(name: string, vars: { key: string; value: string; secret?: boolean; enabled?: boolean }[]) {
  const secrets: Record<string, string> = {};
  const list = vars.map((v) => {
    if (v.secret && v.value) secrets[v.key] = v.value;
    return { key: v.key, value: v.secret ? "" : v.value, secret: !!v.secret, enabled: v.enabled !== false };
  });
  await api.apiEnvSave({ id: "", name, vars: list }, secrets);
}

export function ApiConnEditor({
  initial,
  presetFolder,
  folders,
  sshProfiles,
  knownTags,
  onClose,
  onSaved,
}: {
  initial?: ApiCollectionRec;
  presetFolder?: string | null;
  folders: Folder[];
  sshProfiles: SshProfile[];
  knownTags?: string[];
  onClose: () => void;
  /** Called with the saved collection; `isNew` opens it in a pane. */
  onSaved: (c: ApiCollectionRec, isNew: boolean) => void;
}) {
  const editing = !!initial;
  const [name, setName] = useState(initial?.name ?? "");
  const [folderId, setFolderId] = useState<string | null>(initial ? initial.folder_id ?? null : presetFolder ?? null);
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join(", "));
  const tags = cleanTags(tagsText);
  const [viaSsh, setViaSsh] = useState(initial?.via_ssh_profile_id ?? "");
  const [source, setSource] = useState<Source>("empty");
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [parsed, setParsed] = useState<Parsed | null>(null);
  const [parseErr, setParseErr] = useState("");
  const [makeEnv, setMakeEnv] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const backdropDown = useRef(false);

  function load(t: string) {
    setText(t);
    if (!t.trim()) {
      setParsed(null);
      setParseErr("");
      return;
    }
    try {
      const p = parseSource(t);
      setParsed(p);
      setParseErr("");
      if (!name.trim() && p.name) setName(p.name);
    } catch (e) {
      setParsed(null);
      setParseErr(String(e instanceof Error ? e.message : e));
    }
  }

  async function pickFile() {
    const p = await open({ multiple: false, filters: [{ name: "Postman / JSON", extensions: ["json"] }] });
    if (typeof p !== "string") return;
    try {
      load(await api.readTextFile(p));
      setFileName(p.split(/[\\/]/).pop() ?? p);
    } catch (e) {
      setParseErr(String(e));
    }
  }

  async function save() {
    setError("");
    if (source !== "empty" && !parsed) {
      setError(parseErr || "Choose something to import, or start empty");
      return;
    }
    setSaving(true);
    try {
      const imp = source === "empty" ? null : parsed;
      let rec: ApiCollectionRec;
      const base: CollectionData = initial ? collData(initial) : { items: [] };
      const items = imp ? await vaultTree(imp.items) : [];
      const data: CollectionData = {
        ...base,
        items: [...base.items, ...items],
        auth: base.auth ?? (imp?.auth && imp.auth.type !== "none" ? imp.auth : base.auth),
      };
      const finalName = name.trim() || imp?.name || "HTTP API";
      rec = await api.apiCollectionSave({
        ...(initial ?? { id: "", data: {} }),
        name: finalName,
        data,
        folder_id: folderId,
        tags,
        via_ssh_profile_id: viaSsh || null,
        updated_at: Date.now(),
      });
      // Collection-level auth secrets are owned by the collection id, known only now.
      if (data.auth) {
        const vaulted = await vaultSecrets(data.auth, rec.id);
        if (vaulted !== data.auth) rec = await api.apiCollectionSave({ ...rec, data: { ...data, auth: vaulted } });
      }
      if (imp?.env) await saveEnv(imp.env.name, imp.env.vars);
      if (imp?.vars?.length && makeEnv) await saveEnv(finalName, imp.vars);
      onSaved(rec, !editing);
      onClose();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        backdropDown.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropDown.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal api-conn-modal" onClick={(e) => e.stopPropagation()}>
        <h3>{editing ? "Edit" : "New"} HTTP API</h3>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Salesforce" autoFocus={!editing} />
        </label>
        <label>
          Folder
          <select value={folderId ?? ""} onChange={(e) => setFolderId(e.target.value || null)}>
            <option value="">— none —</option>
            {folderTree(folders).map(({ folder: f, depth }) => (
              <option key={f.id} value={f.id}>
                {"   ".repeat(depth) + (depth ? "↳ " : "") + f.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Route via SSH <small>— send requests through this server, e.g. an API on its localhost</small>
          <select value={viaSsh} onChange={(e) => setViaSsh(e.target.value)}>
            <option value="">— direct (no tunnel) —</option>
            {sshProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || `${p.user}@${p.host}`}
              </option>
            ))}
          </select>
        </label>
        <label>
          Tags <small>— comma-separated, e.g. prod, client-a</small>
          <input
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="prod, staging"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          {knownTags && knownTags.some((t) => !tags.includes(t)) && (
            <div className="tag-suggest">
              {knownTags
                .filter((t) => !tags.includes(t))
                .slice(0, 12)
                .map((t) => (
                  <button key={t} type="button" className="tag-chip" onClick={() => setTagsText([...tags, t].join(", "))}>
                    #{t}
                  </button>
                ))}
            </div>
          )}
        </label>

        <div className="api-conn-source">
          <span className="api-conn-label">{editing ? "Import into this collection" : "Start from"}</span>
          <div className="seg">
            <button type="button" className={source === "empty" ? "on" : ""} onClick={() => setSource("empty")}>
              {editing ? "Nothing" : "Empty"}
            </button>
            <button type="button" className={source === "file" ? "on" : ""} onClick={() => setSource("file")}>
              Postman file
            </button>
            <button type="button" className={source === "paste" ? "on" : ""} onClick={() => setSource("paste")}>
              Paste cURL / JSON
            </button>
          </div>
          {source === "file" && (
            <div className="api-conn-file">
              <button type="button" className="ghost small" onClick={pickFile}>
                Choose file…
              </button>
              <span className="muted">{fileName || "Postman collection v2.0/v2.1 or environment (.json)"}</span>
            </div>
          )}
          {source === "paste" && (
            <textarea
              className="api-conn-paste"
              value={text}
              onChange={(e) => load(e.target.value)}
              placeholder={"curl -X POST https://api.example.com/v1/items -H 'Content-Type: application/json' -d '{\"a\":1}'\n\n…or a Postman collection / environment JSON"}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
          )}
          {source !== "empty" && parsed && (
            <div className="api-conn-preview">
              <div>✓ {parsed.summary}</div>
              {!!parsed.vars?.length && (
                <label className="api-secret">
                  <input type="checkbox" checked={makeEnv} onChange={(e) => setMakeEnv(e.target.checked)} />
                  Create an environment from the collection variables
                </label>
              )}
              {parsed.warnings.map((w) => (
                <div key={w} className="warn">
                  ⚠ {w}
                </div>
              ))}
            </div>
          )}
          {source !== "empty" && parseErr && <div className="error">{parseErr}</div>}
          {source !== "empty" && (
            <p className="settings-hint">Secrets found in auth are moved to the Keychain on save.</p>
          )}
        </div>

        {error && <pre className="error">{error}</pre>}
        <div className="form-row end">
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
