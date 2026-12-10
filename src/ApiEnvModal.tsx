// Manage HTTP API environments: named sets of {{variables}}. Secret values are
// written to the keychain and never shown again (only replaced or cleared).

import { hasSecret } from "./privacy";
import { useEffect, useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { Icon } from "./Icon";
import { api } from "./api";
import type { ApiEnv, ApiVar } from "./types";

interface Row extends ApiVar {
  /** Secret var: new value typed this session (undefined = keep stored). */
  newSecret?: string;
  /** Secret var already stored before this edit. */
  stored?: boolean;
}

export function ApiEnvModal({
  envs,
  initialId,
  onClose,
  onChanged,
}: {
  envs: ApiEnv[];
  initialId?: string;
  onClose: () => void;
  /** Reload the store; returns after it's fresh. `selectId` = env to select. */
  onChanged: (selectId?: string) => Promise<void> | void;
}) {
  const [selId, setSelId] = useState<string | null>(initialId ?? envs[0]?.id ?? null);
  const sel = envs.find((e) => e.id === selId) ?? null;
  const [name, setName] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setName(sel?.name ?? "New environment");
    setRows((sel?.vars ?? []).map((v) => ({ ...v, stored: v.secret })));
    setError("");
  }, [sel]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const all: Row[] = [...rows, { key: "", value: "", secret: false, enabled: true }];
  const set = (i: number, patch: Partial<Row>) => {
    const next = all.map((r, j) => (j === i ? { ...r, ...patch } : r));
    setRows(next.filter((r, j) => j < next.length - 1 || r.key || r.value || r.newSecret));
  };

  async function save() {
    const env: ApiEnv = {
      id: sel?.id ?? "",
      name: name.trim() || "Untitled",
      vars: rows
        .filter((r) => r.key.trim())
        .map((r) => ({ key: r.key.trim(), value: r.secret ? "" : r.value, secret: r.secret, enabled: r.enabled })),
    };
    const dup = env.vars.find((v, i) => env.vars.findIndex((w) => w.key === v.key) !== i);
    if (dup) {
      setError(`Variable "${dup.key}" is listed twice.`);
      return;
    }
    const secrets: Record<string, string> = {};
    for (const r of rows) {
      if (!r.secret || !r.key.trim()) continue;
      // A newly-secret row keeps its typed plain value; the backend moves it.
      if (r.newSecret !== undefined) secrets[r.key.trim()] = r.newSecret;
      else if (!r.stored && r.value) secrets[r.key.trim()] = r.value;
    }
    setBusy(true);
    try {
      const saved = await api.apiEnvSave(env, secrets);
      setSelId(saved.id);
      await onChanged(saved.id);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!sel) return;
    if (!(await confirm(`Delete environment "${sel.name}" and its saved secrets?`, { kind: "warning" }))) return;
    await api.apiEnvDelete(sel.id);
    setSelId(envs.find((e) => e.id !== sel.id)?.id ?? null);
    await onChanged();
  }

  function addNew() {
    setSelId(null);
  }

  return (
    <div className="pane-overlay" onClick={onClose}>
      <div className="modal api-env-modal" onClick={(e) => e.stopPropagation()}>
        <h3>Environments</h3>
        <div className="api-env-pick">
          <select value={selId ?? "__new"} onChange={(e) => (e.target.value === "__new" ? addNew() : setSelId(e.target.value))}>
            {envs.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
            <option value="__new">+ New environment</option>
          </select>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Staging" />
        </div>
        <div className="api-kv api-env-vars">
          {all.map((r, i) => {
            const last = i === all.length - 1;
            return (
              <div key={i} className={"api-kv-row api-env-row" + (r.enabled ? "" : " off")}>
                <input
                  type="checkbox"
                  checked={r.enabled}
                  disabled={last}
                  onChange={(e) => set(i, { enabled: e.target.checked })}
                  aria-label="Enabled"
                />
                <input
                  value={r.key}
                  placeholder="variable"
                  onChange={(e) => set(i, { key: e.target.value })}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                />
                {r.secret ? (
                  <input
                    type="password"
                    value={r.newSecret ?? (r.stored ? "" : r.value)}
                    placeholder={r.stored ? "•••••• saved in Keychain — type to replace" : "secret value"}
                    onChange={(e) => set(i, r.stored ? { newSecret: e.target.value } : { value: e.target.value })}
                    autoComplete="off"
                  />
                ) : (
                  <input
                    className={hasSecret(r.value, r.key) ? "pv-input" : undefined}
                    value={r.value}
                    placeholder="value"
                    onChange={(e) => set(i, { value: e.target.value })}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                  />
                )}
                <label className="api-secret" title="Store the value in the Keychain and hide it">
                  <input
                    type="checkbox"
                    checked={r.secret}
                    disabled={last}
                    onChange={(e) => set(i, { secret: e.target.checked })}
                  />
                  <Icon name="lock" size={12} />
                </label>
                <button
                  className="icon"
                  disabled={last}
                  onClick={() => setRows(rows.filter((_, j) => j !== i))}
                  title="Remove"
                  aria-label="Remove"
                >
                  <Icon name="x" size={13} />
                </button>
              </div>
            );
          })}
        </div>
        <p className="settings-hint">
          Use as <code>{"{{name}}"}</code> in the URL, params, headers or body. Tick <Icon name="lock" size={11} /> for
          tokens and passwords: the value goes to the Keychain and is filled in only when the request is sent. Built-ins:{" "}
          <code>{"{{$timestamp}}"}</code> <code>{"{{$guid}}"}</code> <code>{"{{$randomInt}}"}</code>.
        </p>
        {error && <pre className="error">{error}</pre>}
        <div className="form-row end">
          {sel && (
            <button className="ghost danger-text" onClick={remove} disabled={busy}>
              <Icon name="trash" size={13} /> Delete
            </button>
          )}
          <span className="grow" />
          <button className="ghost" onClick={onClose}>
            Close
          </button>
          <button onClick={save} disabled={busy}>
            <Icon name="save" size={13} /> Save
          </button>
        </div>
      </div>
    </div>
  );
}
