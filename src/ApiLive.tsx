// Live views for the HTTP API pane: server-sent events (a text/event-stream
// response shown as it arrives) and the WebSocket client (connect, log,
// send messages).

import { useEffect, useRef, useState } from "react";
import { Icon, Spinner } from "./Icon";
import { maskSecrets, redactEndpoint } from "./privacy";
import { wsClose, wsConnect, wsSend, type ApiDraft, type Route, type StreamEvent } from "./apiClient";
import { socketAuth } from "./apiRun";
import type { ApiCollectionRec } from "./types";

// ---- SSE ---------------------------------------------------------------------

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
  at: number;
}

/** Parse event-stream text into events; returns the events and the unfinished tail. */
export function parseSse(text: string): { events: Omit<SseEvent, "at">[]; rest: string } {
  const norm = text.replace(/\r\n?/g, "\n");
  const blocks = norm.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: Omit<SseEvent, "at">[] = [];
  for (const b of blocks) {
    let event = "message";
    let id: string | undefined;
    const data: string[] = [];
    for (const line of b.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const i = line.indexOf(":");
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "data") data.push(value);
      else if (field === "event") event = value || "message";
      else if (field === "id") id = value;
    }
    if (data.length) events.push({ event, data: data.join("\n"), id });
  }
  return { events, rest };
}

/** Accumulates chunks into events. */
export class SseCollector {
  events: SseEvent[] = [];
  private tail = "";
  push(text: string) {
    const { events, rest } = parseSse(this.tail + text);
    this.tail = rest;
    const now = Date.now();
    for (const e of events) this.events.push({ ...e, at: now });
  }
}

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour12: false });

function prettyData(s: string): string {
  const t = s.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return s;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return s;
  }
}

export function SseView({ events, live }: { events: SseEvent[]; live: boolean }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ block: "nearest" }), [events.length]);
  return (
    <div className="api-live">
      <div className="api-live-head">
        {live ? (
          <>
            <Spinner size={12} /> Streaming — {events.length} event{events.length === 1 ? "" : "s"}
          </>
        ) : (
          <>
            {events.length} event{events.length === 1 ? "" : "s"} · stream ended
          </>
        )}
      </div>
      <ul className="api-live-list">
        {events.map((e, i) => (
          <li key={i}>
            <span className="api-live-time">{clock(e.at)}</span>
            <span className="api-live-kind">{e.event}</span>
            {e.id && <span className="api-live-id">#{e.id}</span>}
            <pre>{maskSecrets(prettyData(e.data))}</pre>
          </li>
        ))}
        {!events.length && <li className="muted">Waiting for events…</li>}
      </ul>
      <div ref={end} />
    </div>
  );
}

// ---- WebSocket ---------------------------------------------------------------

interface WsLine {
  dir: "in" | "out" | "sys" | "err";
  text: string;
  at: number;
  binary?: boolean;
}

export function WsView({
  draft,
  collections,
  route,
  viaName,
}: {
  draft: ApiDraft;
  collections: ApiCollectionRec[];
  route: Route | null;
  viaName: string | null;
}) {
  const [state, setState] = useState<"idle" | "connecting" | "open">("idle");
  const [lines, setLines] = useState<WsLine[]>([]);
  const [msg, setMsg] = useState(draft.bodyText || "");
  const idRef = useRef<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ block: "nearest" }), [lines.length]);
  // Close on unmount / when the pane leaves WS mode.
  useEffect(
    () => () => {
      if (idRef.current) void wsClose(idRef.current);
    },
    [],
  );

  const add = (l: Omit<WsLine, "at">) => setLines((x) => [...x.slice(-999), { ...l, at: Date.now() }]);

  async function connect() {
    if (!draft.url.trim()) return add({ dir: "err", text: "Enter a ws:// or wss:// URL first." });
    const id = crypto.randomUUID();
    idRef.current = id;
    setState("connecting");
    add({ dir: "sys", text: `Connecting to ${redactEndpoint(draft.url)}${viaName ? ` via ${viaName}` : ""}…` });
    try {
      const auth = await socketAuth(id, draft, collections);
      await wsConnect(id, draft, auth, route, (e: StreamEvent) => {
        if (idRef.current !== id) return;
        switch (e.kind) {
          case "open":
            setState("open");
            add({ dir: "sys", text: `Connected (HTTP ${e.status})` });
            break;
          case "message":
            add({
              dir: e.outgoing ? "out" : "in",
              text: e.text ?? `binary, ${e.size} bytes${e.data ? ` — ${e.data.slice(0, 120)}${e.data.length > 120 ? "…" : ""}` : ""}`,
              binary: e.text == null,
            });
            break;
          case "error":
            add({ dir: "err", text: e.message });
            break;
          case "closed":
            setState("idle");
            idRef.current = null;
            add({ dir: "sys", text: `Closed${e.code ? ` (${e.code}${e.reason ? ` ${e.reason}` : ""})` : ""}` });
            break;
        }
      });
    } catch (err) {
      if (idRef.current === id) idRef.current = null;
      setState("idle");
      add({ dir: "err", text: String(err) });
    }
  }

  async function send() {
    if (!idRef.current || state !== "open" || !msg) return;
    try {
      await wsSend(idRef.current, msg);
    } catch (err) {
      add({ dir: "err", text: String(err) });
    }
  }

  return (
    <div className="api-live api-ws">
      <div className="api-live-head">
        <span className={"api-ws-dot " + state} />
        {state === "open" ? "Connected" : state === "connecting" ? "Connecting…" : "Not connected"}
        {state === "idle" ? (
          <button className="primary small" onClick={connect}>
            <Icon name="play" size={12} /> Connect
          </button>
        ) : (
          <button className="ghost small" onClick={() => idRef.current && void wsClose(idRef.current)}>
            Disconnect
          </button>
        )}
        {lines.length > 0 && (
          <button className="ghost small" onClick={() => setLines([])}>
            Clear
          </button>
        )}
      </div>
      <ul className="api-live-list">
        {lines.map((l, i) => (
          <li key={i} className={"api-ws-" + l.dir}>
            <span className="api-live-time">{clock(l.at)}</span>
            <span className="api-live-kind">{l.dir === "in" ? "↓" : l.dir === "out" ? "↑" : l.dir === "err" ? "!" : "•"}</span>
            <pre>{maskSecrets(l.dir === "in" || l.dir === "out" ? prettyData(l.text) : l.text)}</pre>
          </li>
        ))}
        {!lines.length && (
          <li className="muted">Connect, then send messages. Headers, auth and the collection's SSH route / proxy apply to the handshake.</li>
        )}
        <div ref={end} />
      </ul>
      <div className="api-ws-compose">
        <textarea
          value={msg}
          onChange={(e) => setMsg(e.target.value)}
          placeholder='{"type":"ping"}'
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button className="primary" onClick={send} disabled={state !== "open" || !msg} title="Send (⌘↵)">
          Send
        </button>
      </div>
    </div>
  );
}
