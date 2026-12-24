import { useEffect, useState } from "react";
import { api } from "./api";
import {
  canResume,
  dismissTransfer,
  getTransfers,
  resumeTransfer,
  subscribeTransfers,
  transferSpeed,
  type TransferItem,
} from "./transfers";
import { Icon } from "./Icon";
import { maskText } from "./privacy";
import { subscribeSettings } from "./settings";

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function fmtLeft(s: number): string {
  if (s < 60) return `${Math.max(1, Math.round(s))} s left`;
  if (s < 3600) return `${Math.round(s / 60)} min left`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left`;
}

/** "12 of 340 files · 4.1 MB of 20 MB · 2.0 MB/s · 8 s left" */
function detail(t: TransferItem): string {
  if (t.state === "error" || t.state === "cancelled")
    return t.total && t.done ? `stopped at ${fmtSize(t.done)} of ${fmtSize(t.total)}` : "";
  if (t.state === "done") return t.done ? fmtSize(t.done) : "";
  const out: string[] = [];
  if (t.note) out.push(t.note);
  if (t.total) out.push(`${fmtSize(t.done)} of ${fmtSize(t.total)}`);
  const v = transferSpeed(t.id);
  if (v) {
    out.push(`${fmtSize(v)}/s`);
    if (t.total && t.total > t.done) out.push(fmtLeft((t.total - t.done) / v));
  }
  return out.join(" · ");
}

/** Right-hand cell: percentage when the total is known, transferred bytes
 *  while it isn't, and the outcome word once the transfer is over. */
function stat(t: TransferItem): string {
  // "done" with a note = finished, but some files were skipped.
  if (t.state === "done") return t.error ? "partial" : "done";
  if (t.state === "error") return "failed";
  if (t.state === "cancelled") return "cancelled";
  return t.total ? `${Math.min(100, Math.floor((t.done / t.total) * 100))}%` : t.done ? fmtSize(t.done) : "";
}

/** Compact queue of background S3/SFTP transfers — renders nothing until a
 *  job-id transfer starts. Rows fold `transfer://progress` events (via the
 *  transfers store); ✕ cancels a running row and dismisses a finished one;
 *  a stopped row that can continue where it left off also gets Resume. */
export function TransferList() {
  const [, setRev] = useState(0);
  useEffect(() => subscribeTransfers(() => setRev((n) => n + 1)), []);
  // Names render through maskText, so re-render when privacy settings change.
  useEffect(() => subscribeSettings(() => setRev((n) => n + 1)), []);

  const transfers = getTransfers();
  if (transfers.length === 0) return null;

  return (
    <div className="transfer-list">
      {transfers.map((t) => {
        const running = t.state === "running";
        const pct = t.total ? Math.min(100, (t.done / t.total) * 100) : null;
        return (
          <div
            key={t.id}
            className={`transfer-item is-${t.state === "done" && t.error ? "partial" : t.state}`}
            title={t.error ?? undefined}
          >
            <span className="transfer-name">{maskText(t.name)}</span>
            <span className="transfer-detail">{detail(t)}</span>
            {/* Unknown total while running → a sliding "indeterminate" segment. */}
            <span className={"transfer-bar" + (running && pct === null ? " indet" : "")}>
              <span
                style={{ width: pct !== null ? `${pct}%` : running ? "40%" : "100%" }}
              />
            </span>
            <span className="transfer-stat">{stat(t)}</span>
            {canResume(t) && (
              <button
                className="ghost transfer-resume"
                title="Continue where it stopped"
                onClick={() => resumeTransfer(t.id)}
              >
                <Icon name="refresh" size={12} /> Resume
              </button>
            )}
            <button
              className="icon"
              title={running ? "Cancel" : canResume(t) ? "Dismiss and delete the partial file" : "Dismiss"}
              onClick={() =>
                running ? void api.transferCancel(t.id).catch(() => {}) : dismissTransfer(t.id)
              }
            >
              <Icon name="x" size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
