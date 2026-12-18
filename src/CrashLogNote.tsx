import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Icon } from "./Icon";

interface Info {
  path: string;
  size: number;
}

/** About: shown only after a crash was recorded (src-tauri/src/crashlog.rs).
 *  Opens crash.log's folder so the user can attach the file to a report. */
export function CrashLogNote() {
  const [info, setInfo] = useState<Info | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    invoke<Info | null>("crash_log_info")
      .then(setInfo)
      .catch(() => {});
  }, []);
  if (!info || info.size === 0) return null;
  return (
    <div className="about-crashlog">
      <span className="about-update-note">
        A crash was recorded. Send <code>crash.log</code> with your report so it can be fixed.
      </span>
      <button
        className="ghost sm"
        title={info.path}
        onClick={() => invoke("crash_log_reveal").catch((e) => setErr(String(e)))}
      >
        <Icon name="folder" size={13} /> Show crash log
      </button>
      {err && <span className="about-update-note err">{err}</span>}
    </div>
  );
}

/** Settings → Crash log: what crashlog.rs recorded, with copy / show / clear. */
export function CrashLogSection() {
  const [info, setInfo] = useState<Info | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [isDesktop, setIsDesktop] = useState(false);

  const load = () => {
    invoke<Info | null>("crash_log_info").then(setInfo).catch(() => {});
    invoke<string>("crash_log_read").then(setText).catch(() => setText(""));
  };
  useEffect(() => {
    load();
    invoke<string>("current_platform")
      .then((p) => setIsDesktop(p === "macos" || p === "windows" || p === "linux"))
      .catch(() => {});
  }, []);

  const empty = !text || !text.trim();
  const run = (p: Promise<unknown>, ok: string) =>
    p.then(() => setMsg(ok)).catch((e) => setMsg(String(e)));

  return (
    <>
      <div className="settings-label">Crash log</div>
      <p className="settings-hint">
        If BalauDeck closes unexpectedly, the cause is recorded here (error message, where in the code, and a
        backtrace). It stays on this device — nothing is sent. Copy it into a bug report so it can be fixed.
      </p>
      {info && (
        <p className="settings-hint crashlog-path">
          <code>{info.path}</code>
        </p>
      )}
      <div className="crashlog-actions">
        <button className="ghost sm" onClick={() => { setMsg(""); load(); }}>
          <Icon name="refresh" size={13} /> Refresh
        </button>
        <button
          className="ghost sm"
          disabled={empty}
          onClick={() => run(navigator.clipboard.writeText(text ?? ""), "Copied.")}
        >
          <Icon name="copy" size={13} /> Copy
        </button>
        {isDesktop && (
          <button className="ghost sm" disabled={empty} onClick={() => run(invoke("crash_log_reveal"), "")}>
            <Icon name="folder" size={13} /> Show in folder
          </button>
        )}
        <button
          className="ghost sm"
          disabled={empty}
          onClick={() =>
            run(
              invoke("crash_log_clear").then(load),
              "Cleared.",
            )
          }
        >
          <Icon name="trash" size={13} /> Clear
        </button>
        {msg && <span className="settings-hint">{msg}</span>}
      </div>
      {text === null ? null : empty ? (
        <p className="settings-hint crashlog-empty">No crashes recorded. 🎉</p>
      ) : (
        <pre className="crashlog-text">{text}</pre>
      )}
    </>
  );
}
