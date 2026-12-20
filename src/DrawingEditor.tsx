// New / edit a Drawing: a whiteboard listed in the sidebar like other
// connections (name, folder, tags). A new one can start empty or from an
// .balaudeck / .excalidraw file.

import { useRef, useState } from "react";
import { api } from "./api";
import { cleanTags, folderTree, type DrawingRec, type Folder } from "./types";

export function DrawingEditor({
  initial,
  presetFolder,
  folders,
  knownTags,
  onClose,
  onSaved,
}: {
  initial?: DrawingRec;
  presetFolder?: string | null;
  folders: Folder[];
  knownTags?: string[];
  onClose: () => void;
  /** Called with the saved drawing; `isNew` opens it in a pane. */
  onSaved: (d: DrawingRec, isNew: boolean) => void;
}) {
  const editing = !!initial;
  const [name, setName] = useState(initial?.name ?? "");
  const [folderId, setFolderId] = useState<string | null>(initial ? (initial.folder_id ?? null) : (presetFolder ?? null));
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join(", "));
  const tags = cleanTags(tagsText);
  const [scene, setScene] = useState<unknown>(null);
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const backdropDown = useRef(false);

  function pickFile() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".balaudeck,.excalidraw,.json,application/json";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      try {
        const raw = JSON.parse(await f.text());
        if (raw?.type !== "excalidraw" || !Array.isArray(raw.elements)) throw new Error("Not a BalauDeck or Excalidraw drawing");
        setScene(raw);
        setFileName(f.name);
        setError("");
        if (!name.trim()) setName(f.name.replace(/\.(balaudeck|excalidraw|json)$/i, ""));
      } catch (e) {
        setScene(null);
        setFileName("");
        setError(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    input.click();
  }

  async function save() {
    setSaving(true);
    setError("");
    try {
      const rec = await api.drawingSave({
        id: initial?.id ?? "",
        name: name.trim() || "Untitled drawing",
        folder_id: folderId,
        tags,
        scene: scene ?? initial?.scene ?? null,
        updated_at: scene || !initial ? Date.now() : initial.updated_at,
      });
      onSaved(rec, !editing);
      onClose();
    } catch (e) {
      setError(String(e));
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
        <h3>{editing ? "Edit" : "New"} Drawing</h3>
        <label>
          Name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Architecture sketch"
            autoFocus={!editing}
            onKeyDown={(e) => e.key === "Enter" && !saving && void save()}
          />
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
          Tags <small>— comma-separated, e.g. briefing, infra</small>
          <input
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="briefing"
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
          <span className="api-conn-label">{editing ? "Replace content" : "Start from"}</span>
          <div className="api-conn-file">
            <button type="button" className="ghost small" onClick={pickFile}>
              {editing ? "Load drawing file…" : "Open drawing file…"}
            </button>
            <span className="muted">{fileName || (editing ? "Keep the current drawing" : "Empty canvas")}</span>
          </div>
          {editing && scene != null && <p className="settings-hint">The current drawing will be replaced on save.</p>}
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
