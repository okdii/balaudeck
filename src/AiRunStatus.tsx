// Live status of one AI request — shared by the terminal `# …` / ⌘I ask flow
// and the AI side panel: phase (Sending → Thinking → Writing / Running tool →
// Done / Failed), a ticking elapsed timer, stall detection when the provider
// goes quiet, and a Stop button that really aborts the HTTP request
// (`api.aiCancel`, backed by a cancellation token in src-tauri/src/ai.rs).

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Icon, Spinner } from "./Icon";
import type { AiEvent, AiProvider } from "./ai/types";

export type AiPhase =
  | "sending" // request sent, no response headers yet
  | "thinking" // provider accepted, nothing streamed yet
  | "writing" // answer text is streaming
  | "tool_call" // the model is composing a tool call
  | "tool_run" // a tool is executing locally / in the terminal
  | "approval" // waiting for the user to approve a tool
  | "done"
  | "failed"
  | "stopped";

export interface AiRun {
  phase: AiPhase;
  provider: AiProvider;
  tool?: string;
  startedAt: number;
  /** Last sign of life from the provider (drives stall detection). */
  lastEventAt: number;
  endedAt?: number;
  error?: string;
  /** Text streamed in the current model turn. */
  text: string;
}

/** No stream event for this long while waiting on the provider = "stalled". */
export const AI_STALL_MS = 25_000;
/** Error message the backend returns for a cancelled request. */
export const AI_CANCELLED = "Cancelled";

const ACTIVE: AiPhase[] = ["sending", "thinking", "writing", "tool_call", "tool_run", "approval"];
/** Phases where we're waiting on the provider (so silence means a stall). */
const NETWORK: AiPhase[] = ["sending", "thinking", "writing", "tool_call"];

export const isActive = (r: AiRun | null | undefined) => !!r && ACTIVE.includes(r.phase);

export function providerName(p: AiProvider): string {
  return p === "anthropic" ? "Claude" : p === "ollama" ? "Ollama" : "the OpenAI-compatible server";
}

let seq = 0;
export const newRequestId = () => `ai-${Date.now().toString(36)}-${(++seq).toString(36)}`;

/** Tracks one run (possibly several model calls, e.g. an agent loop). */
export function useAiRun() {
  const [run, setRun] = useState<AiRun | null>(null);
  const reqId = useRef<string | null>(null);
  const stopped = useRef(false);
  const seq = useRef(0);

  const patch = useCallback((p: Partial<AiRun> | ((r: AiRun) => Partial<AiRun>)) => {
    setRun((r) => (r ? { ...r, ...(typeof p === "function" ? p(r) : p) } : r));
  }, []);

  /** Start tracking a new run; returns a token for `isCurrent`. */
  const begin = useCallback((provider: AiProvider) => {
    const now = Date.now();
    stopped.current = false;
    reqId.current = null;
    setRun({ phase: "sending", provider, startedAt: now, lastEventAt: now, text: "" });
    return ++seq.current;
  }, []);

  /** Whether `token` (from `begin`) is still the run being shown. */
  const isCurrent = useCallback((token: number) => token === seq.current, []);

  /** A new model call within the run; returns the id to pass to `aiComplete`. */
  const request = useCallback(() => {
    const id = newRequestId();
    reqId.current = id;
    patch({ phase: "sending", lastEventAt: Date.now(), text: "", tool: undefined });
    return id;
  }, [patch]);

  /** Feed a stream event (from the `aiComplete` channel). */
  const onEvent = useCallback(
    (ev: AiEvent) => {
      const now = Date.now();
      patch((r) => {
        if (!ACTIVE.includes(r.phase)) return {};
        switch (ev.kind) {
          case "connected":
            return { lastEventAt: now, phase: r.phase === "sending" ? "thinking" : r.phase };
          case "ping":
            return { lastEventAt: now };
          case "text_delta":
            return { lastEventAt: now, phase: "writing", text: r.text + ev.text };
          case "tool_use_start":
            return { lastEventAt: now, phase: "tool_call", tool: ev.name };
        }
        return { lastEventAt: now };
      });
    },
    [patch],
  );

  const setPhase = useCallback(
    (phase: AiPhase, tool?: string) => patch({ phase, tool, lastEventAt: Date.now() }),
    [patch],
  );

  /** End the run: success, or failure with the provider's error. */
  const finish = useCallback(
    (error?: string) => {
      reqId.current = null;
      const cancelled = stopped.current || error === AI_CANCELLED || /^Error: Cancelled$/.test(error ?? "");
      patch({
        phase: cancelled ? "stopped" : error ? "failed" : "done",
        error: cancelled ? undefined : error?.replace(/^Error:\s*/, ""),
        endedAt: Date.now(),
      });
    },
    [patch],
  );

  /** Abort the in-flight request (if any) and mark the run stopped. */
  const cancel = useCallback(() => {
    stopped.current = true;
    const id = reqId.current;
    if (id) api.aiCancel(id).catch(() => {});
    patch((r) => (ACTIVE.includes(r.phase) ? { phase: "stopped", endedAt: Date.now() } : {}));
  }, [patch]);

  const clear = useCallback(() => {
    seq.current++;
    setRun(null);
  }, []);

  return {
    run,
    begin,
    isCurrent,
    request,
    onEvent,
    setPhase,
    finish,
    cancel,
    clear,
    wasStopped: () => stopped.current,
  };
}

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

function phaseLabel(r: AiRun): string {
  switch (r.phase) {
    case "sending":
      return `Sending to ${providerName(r.provider)}…`;
    case "thinking":
      return "Thinking…";
    case "writing":
      return "Writing answer…";
    case "tool_call":
      return r.tool ? `Preparing tool: ${r.tool}…` : "Preparing a tool call…";
    case "tool_run":
      return r.tool ? `Running tool: ${r.tool}…` : "Running a tool…";
    case "approval":
      return r.tool ? `Waiting for your approval: ${r.tool}` : "Waiting for your approval";
    case "done":
      return "Done";
    case "stopped":
      return "Stopped";
    case "failed":
      return `Failed: ${r.error || "unknown error"}`;
  }
}

/** The status pill. Ticks every second while the run is active. */
export function AiRunStatus({
  run,
  onStop,
  onDismiss,
  prompt,
  className = "",
}: {
  run: AiRun;
  onStop?: () => void;
  onDismiss?: () => void;
  /** The user's request, shown dimmed after the phase (terminal pill). */
  prompt?: string;
  className?: string;
}) {
  const active = isActive(run);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [active]);

  const elapsed = (run.endedAt ?? now) - run.startedAt;
  const quiet = now - run.lastEventAt;
  const stalled = active && NETWORK.includes(run.phase) && quiet >= AI_STALL_MS;
  const state = stalled ? "stall" : run.phase === "failed" ? "err" : active ? "run" : run.phase;

  return (
    <div className={`ai-run ${state} ${className}`} role="status" aria-live="polite">
      <span className="ai-run-icon">
        {active ? (
          <Spinner size={13} />
        ) : run.phase === "done" ? (
          <Icon name="check" size={13} />
        ) : run.phase === "failed" ? (
          <Icon name="info" size={13} />
        ) : (
          <Icon name="x" size={13} />
        )}
      </span>
      <span className="ai-run-text">
        <span className="ai-run-phase" title={run.error}>
          {phaseLabel(run)}
        </span>
        {prompt && <span className="ai-run-prompt"> {prompt}</span>}
        {stalled && (
          <span className="ai-run-stall">
            No response from {providerName(run.provider)} for {fmtElapsed(quiet)} — still waiting
          </span>
        )}
      </span>
      <span className="ai-run-time">{fmtElapsed(elapsed)}</span>
      {active && onStop && (
        <button className="ai-run-stop" onClick={onStop} title="Stop — abort the request">
          <span className="ai-stop-square" /> Stop
        </button>
      )}
      {!active && onDismiss && (
        <button className="icon ai-run-x" onClick={onDismiss} title="Dismiss">
          <Icon name="x" size={12} />
        </button>
      )}
    </div>
  );
}
