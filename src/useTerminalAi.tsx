// Warp-style AI inside a terminal pane (SSH + local), shared by both panels:
//  • Ask bar — ⌘I / Ctrl+Shift+I, or `# do something` + Enter at the prompt:
//    natural language → one command typed at the prompt (not run).
//  • Agent in the terminal — the chat's run_command types into this live shell.
//  • Explain error — a chip after a command whose output looks like a failure.

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Terminal } from "@xterm/xterm";
import { Icon } from "./Icon";
import { AiRunStatus, isActive, useAiRun } from "./AiRunStatus";
import { getSettings } from "./settings";
import { extractInput } from "./suggest";
import {
  askCommand,
  cleanTerminalText,
  looksLikeError,
  makeTerminalToolset,
  screenText,
  terminalSystemPrompt,
} from "./ai/termAi";
import type { Toolset } from "./ai/tool";

export const IS_APPLE = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
export const ASK_SHORTCUT = IS_APPLE ? "⌘I" : "Ctrl+Shift+I";

/** `<prompt> # do something` at the cursor → "do something". The prompt must
 *  end in a usual prompt glyph — $ # % > ❯ » (bash/zsh/fish/starship), ➜ ✗ λ ›
 *  → ▶ (oh-my-zsh & co.) — followed by whitespace, so `cmd # trailing comment`
 *  isn't hijacked. A `)` or `]` counts only as part of a prompt (`git:(main)`,
 *  a line that is just `[user@host dir]`): `echo $(date) # note` is a command. */
export function hashPrompt(upto: string): string | null {
  const m =
    /(?:^|[$#%>❯»➜✗λ›→▶])\s+#\s*(\S.*)$/u.exec(upto) ??
    /^\s*[➜λ→▶]\s+\S+\s+git:\([^()\s]*\)\s+#\s*(\S.*)$/u.exec(upto) ??
    /^\s*\[[^\]]*\]\s+#\s*(\S.*)$/u.exec(upto) ??
    // oh-my-zsh "robbyrussell" outside a git repo: `➜  dirname # …`
    /^\s*[➜λ→▶]\s+\S+\s+#\s*(\S.*)$/u.exec(upto);
  return m ? m[1].trim() : null;
}

export function useTerminalAi(opts: {
  termRef: { current: Terminal | null };
  sessionId: { current: string | null };
  /** Write raw input to this pane's shell. */
  write: (data: string) => void;
  /** e.g. "user@host" (SSH) or "local shell"; shown to the model. */
  label: string;
  /** "an SSH session to `x`" / "a local shell on the user's Mac" */
  where: string;
  onAiOpen?: () => void;
}) {
  const { termRef, sessionId, write, label, where, onAiOpen } = opts;
  const [askOpen, setAskOpen] = useState(false);
  const [askText, setAskText] = useState("");
  const aiRun = useAiRun();
  const askBusy = isActive(aiRun.run);
  const [runPrompt, setRunPrompt] = useState("");
  const [askNote, setAskNote] = useState<{ text: string; err?: boolean } | null>(null);
  const askInputRef = useRef<HTMLInputElement>(null);
  const askNoteTimer = useRef(0);
  const [inTerm, setInTerm] = useState(() => localStorage.getItem("balaudeck.aiInTerminal") !== "0");
  useEffect(() => {
    localStorage.setItem("balaudeck.aiInTerminal", inTerm ? "1" : "0");
  }, [inTerm]);
  const taps = useRef(new Set<(chunk: string) => void>());
  const helper = useRef<string | null>(null);
  const busy = useRef(false);
  const errWatch = useRef<{ cmd: string; row: number; out: string; shown: boolean } | null>(null);
  const errTimer = useRef(0);
  const [errChip, setErrChip] = useState<{ cmd: string; text: string } | null>(null);
  const [inject, setInject] = useState<{ id: number; text: string } | null>(null);
  const live = useRef({ label, where, write });
  live.current = { label, where, write };

  const enabled = () => getSettings().ai.enabled;

  function checkError() {
    const w = errWatch.current;
    const term = termRef.current;
    if (!w || w.shown || !term || !enabled()) return;
    const out = cleanTerminalText(w.out);
    if (!looksLikeError(w.cmd, out.split("\n").slice(1).join("\n"))) return;
    w.shown = true;
    setErrChip({ cmd: w.cmd, text: screenText(term, 80, w.row).slice(-6000) });
  }

  function explainError() {
    if (!errChip) return;
    setInject({
      id: Date.now(),
      text:
        "This command failed in my terminal. Explain why in a few sentences and give the fix " +
        "(check with read-only commands if you need to):\n\n```\n" +
        errChip.text +
        "\n```",
    });
    setErrChip(null);
    onAiOpen?.();
  }

  function openAsk(prefill = "", submit = false) {
    if (!sessionId.current) return;
    setAskOpen(true);
    setAskNote(null);
    setAskText(prefill);
    if (submit && prefill) runAsk(prefill);
    else requestAnimationFrame(() => askInputRef.current?.focus());
  }

  function closeAsk() {
    if (askBusy) aiRun.cancel();
    setAskOpen(false);
    termRef.current?.focus();
  }

  function stopAsk() {
    aiRun.cancel();
    termRef.current?.focus();
  }

  // A stopped run's pill fades out by itself; a failure stays until dismissed.
  const runPhase = aiRun.run?.phase;
  useEffect(() => {
    if (runPhase !== "stopped") return;
    const t = window.setTimeout(aiRun.clear, 2500);
    return () => window.clearTimeout(t);
  }, [runPhase, aiRun.clear]);

  async function runAsk(text: string) {
    const term = termRef.current;
    const prompt = text.trim();
    if (!term || !prompt || !sessionId.current) return;
    if (!enabled()) {
      setAskNote({ text: "Turn on the AI assistant in Settings → AI Assistant first.", err: true });
      return;
    }
    aiRun.cancel(); // a newer request replaces one still in flight
    setAskNote(null);
    setRunPrompt(prompt);
    const token = aiRun.begin(getSettings().ai.provider);
    const requestId = aiRun.request();
    try {
      const s = await askCommand(prompt, screenText(term, 40), live.current.where, {
        requestId,
        onEvent: aiRun.onEvent,
      });
      if (!aiRun.isCurrent(token) || aiRun.wasStopped()) return;
      aiRun.finish();
      aiRun.clear();
      if (!sessionId.current) return;
      // Replace whatever is at the prompt with the command — NOT run.
      live.current.write("\x05\x15" + s.command);
      setAskOpen(false);
      setAskText("");
      setAskNote({ text: "Done — " + (s.explanation ? s.explanation + " — " : "") + "press Enter to run it." });
      window.clearTimeout(askNoteTimer.current);
      askNoteTimer.current = window.setTimeout(() => setAskNote(null), 9000);
      term.focus();
    } catch (e) {
      if (aiRun.isCurrent(token)) aiRun.finish(String(e));
    }
  }

  /** Keydown hook for the terminal (call first in extraKeys). */
  function onKey(term: Terminal, ev: KeyboardEvent): boolean | undefined {
    const mod = IS_APPLE ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && ev.shiftKey;
    if (mod && !ev.altKey && ev.key.toLowerCase() === "i" && enabled()) {
      openAsk();
      return false;
    }
    const plain = !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey;
    if (ev.key !== "Enter" || !plain || !sessionId.current) return undefined;
    const buf = term.buffer.active;
    if (buf.type === "alternate") return undefined;
    const row = buf.baseY + buf.cursorY;
    // `# do something` at the prompt asks the AI instead of running.
    const upto = (buf.getLine(row)?.translateToString(true) ?? "").slice(0, buf.cursorX);
    const hash = hashPrompt(upto);
    if (hash) {
      if (!enabled()) {
        // Let the shell treat it as a comment, but say why nothing happened.
        setAskNote({ text: "`#` asks the AI — turn it on in Settings → AI Assistant first.", err: true });
        window.clearTimeout(askNoteTimer.current);
        askNoteTimer.current = window.setTimeout(() => setAskNote(null), 7000);
        return undefined;
      }
      // Clear the typed line; the status pill shows the request instead.
      live.current.write("\x05\x15");
      setAskOpen(false);
      void runAsk(hash);
      return false;
    }
    // Remember the command so its output can be checked for errors.
    const ext = extractInput(term);
    setErrChip(null);
    errWatch.current = ext && ext.input.trim() ? { cmd: ext.input.trim(), row, out: "", shown: false } : null;
    return undefined;
  }

  /** Feed decoded shell output (call from the data listener). */
  function onOutput(chunk: string) {
    taps.current.forEach((fn) => fn(chunk));
    const w = errWatch.current;
    if (w && !busy.current && !w.shown && w.out.length < 64 * 1024) {
      w.out += chunk;
      window.clearTimeout(errTimer.current);
      errTimer.current = window.setTimeout(checkError, 700);
    }
  }

  /** Whether the data listener needs to decode output at all. */
  const wantsOutput = () => taps.current.size > 0 || !!errWatch.current;

  const connected = !!sessionId.current;

  const overlay: ReactNode = (
    <>
      {connected && askOpen && (
        <div className="term-ai-bar">
          <Icon name="sparkles" size={14} className="term-ai-icon" />
          <input
            ref={askInputRef}
            value={askText}
            onChange={(e) => setAskText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !askBusy) runAsk(askText);
              if (e.key === "Escape") closeAsk();
            }}
            placeholder="Describe a command — e.g. find the 10 biggest files in /var/log"
            disabled={askBusy}
            spellCheck={false}
            aria-label="Ask AI for a command"
          />
          {!askBusy && (
            <button className="term-ai-go" onClick={() => runAsk(askText)} disabled={!askText.trim()}>
              Insert
            </button>
          )}
          <button className="icon" title="Close (Esc)" onClick={closeAsk}>
            <Icon name="x" size={13} />
          </button>
          {aiRun.run && (
            <AiRunStatus run={aiRun.run} onStop={stopAsk} onDismiss={aiRun.clear} className="in-bar" />
          )}
          {askNote?.err && !aiRun.run && <div className="term-ai-note err">{askNote.text}</div>}
        </div>
      )}
      {connected && !askOpen && aiRun.run && (
        <AiRunStatus
          run={aiRun.run}
          prompt={runPrompt}
          onStop={stopAsk}
          onDismiss={aiRun.clear}
          className="term-ai-run"
        />
      )}
      {connected && !askOpen && !aiRun.run && askNote && (
        <div className={"term-ai-toast" + (askNote.err ? " err" : "")} onClick={() => setAskNote(null)}>
          <Icon name="sparkles" size={12} /> {askNote.text}
        </div>
      )}
      {connected && errChip && !askOpen && !aiRun.run && (
        <div className="term-ai-err">
          <button className="term-ai-err-go" onClick={explainError} title={errChip.cmd}>
            <Icon name="sparkles" size={12} /> Explain error
          </button>
          <button className="icon" title="Dismiss" onClick={() => setErrChip(null)}>
            <Icon name="x" size={12} />
          </button>
        </div>
      )}
    </>
  );

  /** Props for <AiChat>: the terminal agent when "run in terminal" is on. */
  function chatProps(fallback: { makeToolset: () => Toolset; buildSystem: () => string }) {
    return {
      makeToolset: () =>
        inTerm && termRef.current
          ? makeTerminalToolset({
              term: termRef.current,
              write: (d: string) => live.current.write(d),
              tap: (fn: (c: string) => void) => {
                taps.current.add(fn);
                return () => {
                  taps.current.delete(fn);
                };
              },
              sessionId: () => sessionId.current,
              helper,
              busy,
            })
          : fallback.makeToolset(),
      buildSystem: () => (inTerm ? terminalSystemPrompt(live.current.where) : fallback.buildSystem()),
      headerExtra: (
        <button
          className={"icon ai-term-toggle" + (inTerm ? " on" : "")}
          title={
            inTerm
              ? "Commands run in the terminal, where you can watch them (click to run them in the background instead)"
              : "Commands run in the background (click to run them in the terminal instead)"
          }
          onClick={() => setInTerm((v) => !v)}
        >
          <Icon name="terminal" size={14} />
        </button>
      ),
      inject,
      onInjected: () => setInject(null),
    };
  }

  return { onKey, onOutput, wantsOutput, overlay, chatProps, askOpen, openAsk, closeAsk, label };
}
