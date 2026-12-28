// New / edit a VNC connection. The password goes straight to the keychain
// through vnc_profile_save and is never read back into the page — a stored one
// shows as "saved"; leaving the field empty keeps it.

import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Icon } from "./Icon";
import { KEYBOARD_MODES, keyboardMode } from "./rdpKeys";
import { cleanTags, folderTree, VNC_QUALITIES, type Folder, type SshProfile, type VncProfile } from "./types";

export function VncEditor({
  initial,
  presetFolder,
  folders,
  sshProfiles,
  knownTags,
  onClose,
  onSaved,
}: {
  initial?: VncProfile;
  presetFolder?: string | null;
  folders: Folder[];
  sshProfiles: SshProfile[];
  knownTags?: string[];
  onClose: () => void;
  onSaved: (p: VncProfile, isNew: boolean) => void;
}) {
  const editing = !!initial?.id;
  const [p, setP] = useState<VncProfile>(
    initial ?? { id: "", name: "", host: "", port: 5900, user: "", folder_id: presetFolder ?? null },
  );
  const set = <K extends keyof VncProfile>(k: K, v: VncProfile[K]) => setP((x) => ({ ...x, [k]: v }));
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join(", "));
  const tags = cleanTags(tagsText);
  const [password, setPassword] = useState("");
  const [passSaved, setPassSaved] = useState(false);
  const [clearPass, setClearPass] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const backdropDown = useRef(false);

  useEffect(() => {
    if (!initial?.id) return;
    api.secretExists("vnc", initial.id, "password").then(setPassSaved).catch(() => {});
  }, [initial?.id]);

  async function save() {
    setError("");
    if (!p.host.trim()) {
      setError("Enter the computer's host name or IP address.");
      return;
    }
    setSaving(true);
    try {
      const clean: VncProfile = {
        ...p,
        name: p.name.trim(),
        host: p.host.trim(),
        user: p.user.trim(),
        resolution: p.resolution === "fit" ? "fit" : null,
        keyboard: p.keyboard && p.keyboard !== keyboardMode("vnc") ? p.keyboard : null,
        quality: p.quality && p.quality !== "medium" ? p.quality : null,
        tags,
      };
      const saved = await api.vncProfileSave(clean, clearPass ? "" : password || null);
      onSaved(saved, !editing);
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
      <form
        className="modal rdp-editor"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <h3>
          <Icon name="screenShare" size={18} /> {editing ? "Edit" : "New"} VNC connection
        </h3>
        <label>
          Name
          <input className="pv-name" value={p.name} onChange={(e) => set("name", e.target.value)} placeholder="Studio Mac" />
        </label>
        <div className="form-row">
          <label style={{ flex: 1 }}>
            Computer <small>— host name or IP</small>
            <input className="pv-endpoint"
              value={p.host}
              onChange={(e) => set("host", e.target.value)}
              placeholder="mac.local or 10.0.0.5"
              autoFocus={!editing}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>
          <label style={{ width: 96 }}>
            Port
            <input
              value={p.port ? String(p.port) : ""}
              onChange={(e) => set("port", Number(e.target.value.replace(/\D/g, "")) || 0)}
              placeholder="5900"
              inputMode="numeric"
            />
          </label>
        </div>
        <small className="muted">Display :1 is port 5901, :2 is 5902, and so on.</small>
        <label>
          User name <small>— only for a Mac (Screen Sharing sign-in); leave empty for a VNC password</small>
          <input className="pv-endpoint"
            value={p.user}
            onChange={(e) => set("user", e.target.value)}
            placeholder="optional"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        <label>
          Password{" "}
          <small>
            {passSaved && !clearPass
              ? "— saved in the keychain; leave empty to keep it"
              : "— kept in the keychain; leave empty if the server has none, or to be asked"}
          </small>
          <input
            type="password"
            className="pv-input"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setClearPass(false);
            }}
            placeholder={passSaved && !clearPass ? "••••••••" : ""}
            autoComplete="new-password"
          />
          {passSaved && !password && (
            <label className="check-row">
              <input type="checkbox" checked={clearPass} onChange={(e) => setClearPass(e.target.checked)} />
              <span>Forget the saved password</span>
            </label>
          )}
        </label>

        <label>
          Through SSH host <small>— recommended: VNC itself isn't encrypted</small>
          <select value={p.via_ssh_profile_id ?? ""} onChange={(e) => set("via_ssh_profile_id", e.target.value || null)}>
            <option value="">— direct (unencrypted) —</option>
            {sshProfiles.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name || `${s.user}@${s.host}`}
              </option>
            ))}
          </select>
        </label>
        {!p.via_ssh_profile_id && (
          <small className="muted">
            Without an SSH host, the screen and everything you type travel unencrypted. Fine on your own network; use an
            SSH host anywhere else.
          </small>
        )}

        <label>
          Folder
          <select value={p.folder_id ?? ""} onChange={(e) => set("folder_id", e.target.value || null)}>
            <option value="">— none —</option>
            {folderTree(folders).map(({ folder: f, depth }) => (
              <option key={f.id} value={f.id}>
                {"   ".repeat(depth) + (depth ? "↳ " : "") + f.name}
              </option>
            ))}
          </select>
        </label>

        <details className="api-conn-more">
          <summary>Display, keyboard &amp; more</summary>
          <label>
            Size
            <select value={p.resolution === "fit" ? "fit" : "server"} onChange={(e) => set("resolution", e.target.value)}>
              <option value="server">Keep the server's screen size (scaled to the window)</option>
              <option value="fit">Ask the server to fit the window (TigerVNC and similar)</option>
            </select>
          </label>
          <label>
            Picture quality
            <select value={p.quality || "medium"} onChange={(e) => set("quality", e.target.value)}>
              {VNC_QUALITIES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label>
            Keyboard
            <select value={keyboardMode("vnc", p.keyboard)} onChange={(e) => set("keyboard", e.target.value)}>
              {KEYBOARD_MODES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                  {v === keyboardMode("vnc") ? " — default" : ""}
                </option>
              ))}
            </select>
          </label>
          <small className="muted">
            Characters types what your keyboard shows, even when the remote layout differs. Key positions leaves the choice to
            the remote layout; best when both computers use the same one.
          </small>
          <label className="check-row">
            <input type="checkbox" checked={p.clipboard !== false} onChange={(e) => set("clipboard", e.target.checked)} />
            <span>
              Share the clipboard <small>— text; VNC carries Latin-1 only, so emoji and some scripts won't survive</small>
            </span>
          </label>
          <label className="check-row">
            <input type="checkbox" checked={!!p.view_only} onChange={(e) => set("view_only", e.target.checked)} />
            <span>View only <small>— watch without sending keyboard or mouse input</small></span>
          </label>
          <label className="check-row">
            <input type="checkbox" checked={p.shared !== false} onChange={(e) => set("shared", e.target.checked)} />
            <span>Leave other viewers connected</span>
          </label>
        </details>

        <label>
          Tags <small>— comma-separated, e.g. prod, client-a</small>
          <input
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="lab, office"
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

        {error && <pre className="error">{error}</pre>}
        <div className="form-row end">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </div>
  );
}
