// New / edit a Remote Desktop (RDP) connection. Passwords go straight to the
// keychain through rdp_profile_save and are never read back into the page —
// a stored one shows as "saved"; leaving the field empty keeps it.

import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { Icon } from "./Icon";
import { KEYBOARD_MODES, keyboardMode, RDP_LAYOUTS } from "./rdpKeys";
import { cleanTags, folderTree, type Folder, type RdpProfile, type SshProfile } from "./types";

export const RESOLUTIONS = ["fit", "1280x720", "1366x768", "1600x900", "1920x1080", "2560x1440", "3840x2160"];

export function RdpEditor({
  initial,
  presetFolder,
  folders,
  sshProfiles,
  knownTags,
  onClose,
  onSaved,
}: {
  initial?: RdpProfile;
  presetFolder?: string | null;
  folders: Folder[];
  sshProfiles: SshProfile[];
  knownTags?: string[];
  onClose: () => void;
  onSaved: (p: RdpProfile, isNew: boolean) => void;
}) {
  const editing = !!initial?.id;
  const [p, setP] = useState<RdpProfile>(
    initial ?? { id: "", name: "", host: "", port: 3389, user: "", folder_id: presetFolder ?? null },
  );
  const set = <K extends keyof RdpProfile>(k: K, v: RdpProfile[K]) => setP((x) => ({ ...x, [k]: v }));
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join(", "));
  const tags = cleanTags(tagsText);
  const [password, setPassword] = useState("");
  const [gwPassword, setGwPassword] = useState("");
  const [passSaved, setPassSaved] = useState(false);
  const [gwSaved, setGwSaved] = useState(false);
  const [clearPass, setClearPass] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [imported, setImported] = useState("");
  const backdropDown = useRef(false);

  useEffect(() => {
    if (!initial?.id) return;
    api.secretExists("rdp", initial.id, "password").then(setPassSaved).catch(() => {});
    api.secretExists("rdp", initial.id, "gateway_password").then(setGwSaved).catch(() => {});
  }, [initial?.id]);

  async function importFile() {
    const path = await open({ multiple: false, filters: [{ name: "Remote Desktop", extensions: ["rdp"] }] });
    if (typeof path !== "string") return;
    try {
      const text = await api.readTextFile(path);
      const parsed = await api.rdpParseFile(text, path.split(/[\\/]/).pop() ?? null);
      setP((x) => ({ ...parsed, id: x.id, folder_id: x.folder_id, tags: x.tags, name: x.name || parsed.name }));
      setImported(path.split(/[\\/]/).pop() ?? path);
      setError("");
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }

  async function save() {
    setError("");
    if (!p.host.trim()) {
      setError("Enter the computer's host name or IP address.");
      return;
    }
    setSaving(true);
    try {
      const clean: RdpProfile = {
        ...p,
        name: p.name.trim(),
        host: p.host.trim(),
        user: p.user.trim(),
        domain: p.domain?.trim() || null,
        gateway_host: p.gateway_host?.trim() || null,
        gateway_user: p.gateway_user?.trim() || null,
        kdc_proxy: p.kdc_proxy?.trim() || null,
        keyboard: p.keyboard && p.keyboard !== keyboardMode("rdp") ? p.keyboard : null,
        resolution: p.resolution && p.resolution !== "fit" ? p.resolution : null,
        tags,
      };
      const pass = clearPass ? "" : password || null;
      const saved = await api.rdpProfileSave(clean, pass, clean.gateway_host && gwPassword ? gwPassword : null);
      onSaved(saved, !editing);
      onClose();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setSaving(false);
    }
  }

  const sameCreds = p.gateway_same_creds !== false;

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
          <Icon name="monitor" size={18} /> {editing ? "Edit" : "New"} Remote Desktop
        </h3>
        {!editing && (
          <div className="rdp-import">
            <button type="button" className="ghost small" onClick={importFile}>
              <Icon name="upload" size={13} /> Import .rdp file…
            </button>
            {imported ? (
              <small className="muted">✓ Filled in from {imported} (passwords in .rdp files are not imported)</small>
            ) : (
              <small className="muted">from Microsoft Remote Desktop / Windows App</small>
            )}
          </div>
        )}
        <label>
          Name
          <input className="pv-name" value={p.name} onChange={(e) => set("name", e.target.value)} placeholder="Office PC" />
        </label>
        <div className="form-row">
          <label style={{ flex: 1 }}>
            Computer <small>— host name or IP</small>
            <input className="pv-endpoint"
              value={p.host}
              onChange={(e) => set("host", e.target.value)}
              placeholder="pc01.corp.example.com"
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
              placeholder="3389"
              inputMode="numeric"
            />
          </label>
        </div>
        <div className="form-row">
          <label style={{ flex: 1 }}>
            User name <small>— user, DOMAIN\user or user@domain</small>
            <input className="pv-endpoint"
              value={p.user}
              onChange={(e) => set("user", e.target.value)}
              placeholder="Administrator"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>
          <label style={{ width: 150 }}>
            Domain <small>— optional</small>
            <input className="pv-endpoint"
              value={p.domain ?? ""}
              onChange={(e) => set("domain", e.target.value)}
              placeholder="CORP"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>
        </div>
        <label>
          Password{" "}
          <small>
            {passSaved && !clearPass
              ? "— saved in the keychain; leave empty to keep it"
              : "— kept in the keychain; leave empty to be asked when connecting"}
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

        <details className="api-conn-more" open={!!(p.via_ssh_profile_id || p.gateway_host)}>
          <summary>Route</summary>
          <label>
            Through SSH host <small>— reach a computer on a private network via a server you can SSH to</small>
            <select value={p.via_ssh_profile_id ?? ""} onChange={(e) => set("via_ssh_profile_id", e.target.value || null)}>
              <option value="">— direct —</option>
              {sshProfiles.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name || `${s.user}@${s.host}`}
                </option>
              ))}
            </select>
          </label>
          <label>
            RD Gateway <small>— e.g. rdg.example.com; leave empty if none</small>
            <input className="pv-endpoint"
              value={p.gateway_host ?? ""}
              onChange={(e) => set("gateway_host", e.target.value)}
              placeholder="rdg.example.com"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={!!p.via_ssh_profile_id}
            />
          </label>
          {p.gateway_host?.trim() && !p.via_ssh_profile_id && (
            <>
              <label className="check-row">
                <input type="checkbox" checked={sameCreds} onChange={(e) => set("gateway_same_creds", e.target.checked)} />
                <span>Use the same user name and password for the gateway</span>
              </label>
              {!sameCreds && (
                <div className="form-row">
                  <label style={{ flex: 1 }}>
                    Gateway user
                    <input className="pv-endpoint"
                      value={p.gateway_user ?? ""}
                      onChange={(e) => set("gateway_user", e.target.value)}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                  </label>
                  <label style={{ flex: 1 }}>
                    Gateway password
                    <input
                      type="password"
                      className="pv-input"
                      value={gwPassword}
                      onChange={(e) => setGwPassword(e.target.value)}
                      placeholder={gwSaved ? "••••••••" : ""}
                      autoComplete="new-password"
                    />
                  </label>
                </div>
              )}
            </>
          )}
        </details>

        <details className="api-conn-more">
          <summary>Display, keyboard, sound &amp; more</summary>
          <div className="form-row">
            <label style={{ flex: 1 }}>
              Resolution
              <select value={p.resolution || "fit"} onChange={(e) => set("resolution", e.target.value)}>
                {RESOLUTIONS.map((r) => (
                  <option key={r} value={r}>
                    {r === "fit" ? "Fit the window (follows resizing)" : r.replace("x", " × ")}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ width: 150 }}>
              Scale
              <select value={p.scale ?? ""} onChange={(e) => set("scale", e.target.value ? Number(e.target.value) : null)}>
                <option value="">Automatic</option>
                {[100, 125, 150, 175, 200, 250, 300].map((s) => (
                  <option key={s} value={s}>
                    {s}%
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Keyboard
            <select value={keyboardMode("rdp", p.keyboard)} onChange={(e) => set("keyboard", e.target.value)}>
              {KEYBOARD_MODES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                  {v === keyboardMode("rdp") ? " — default" : ""}
                </option>
              ))}
            </select>
          </label>
          <small className="muted">
            Characters types what your keyboard shows, even when the remote layout differs. With key positions the remote layout
            decides; choose the one that matches your keyboard below.
          </small>
          <label>
            Remote keyboard layout
            <select value={p.keyboard_layout ?? ""} onChange={(e) => set("keyboard_layout", e.target.value || null)}>
              <option value="">Remote computer's default</option>
              {RDP_LAYOUTS.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="check-row">
            <input type="checkbox" checked={!!p.sharp} onChange={(e) => set("sharp", e.target.checked)} />
            <span>Sharp on Retina / HiDPI screens (more data; can feel slower)</span>
          </label>
          <label className="check-row">
            <input type="checkbox" checked={p.clipboard !== false} onChange={(e) => set("clipboard", e.target.checked)} />
            <span>Share the clipboard (text)</span>
          </label>
          {/* No RDP audio on Android: the native backend needs API 26+ (see rdp_audio.rs). */}
          {!/Android/i.test(navigator.userAgent) && (
            <label className="check-row">
              <input type="checkbox" checked={!!p.audio} onChange={(e) => set("audio", e.target.checked)} />
              <span>
                Play the remote computer's sound here <small>— uncompressed audio, best on a fast network</small>
              </span>
            </label>
          )}
          <label className="check-row">
            <input
              type="checkbox"
              checked={!!p.admin_session}
              onChange={(e) => set("admin_session", e.target.checked)}
            />
            <span>
              Administrative session <small>— /admin: connect to the console session</small>
            </span>
          </label>
          <label>
            Kerberos KDC proxy <small>— optional, e.g. https://rdg.example.com/KdcProxy; empty uses NTLM</small>
            <input
              value={p.kdc_proxy ?? ""}
              onChange={(e) => set("kdc_proxy", e.target.value)}
              placeholder="https://…/KdcProxy"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>
        </details>

        <label>
          Tags <small>— comma-separated, e.g. prod, client-a</small>
          <input
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="prod, office"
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
