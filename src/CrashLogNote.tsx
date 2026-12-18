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
