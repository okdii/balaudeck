// Collection runner: send every request in a collection (or folder) in order,
// with one environment, running extract rules between requests (so a login
// request can feed the next) and checking each request's tests.

import { useMemo, useRef, useState } from "react";
import { Icon, Spinner } from "./Icon";
import { collData, type ApiNode, type ApiRequestNode } from "./apiStore";
import { emptyDraft, httpCancel, statusClass, type ApiDraft } from "./apiClient";
import { applyExtracts, routeOf, sendDraft } from "./apiRun";
import { runTests, type TestResult } from "./apiTests";
import { maskSecrets, maskText } from "./privacy";
import type { ApiCollectionRec, ApiEnv } from "./types";

interface Row {
  node: ApiRequestNode;
  path: string;
}

interface Outcome {
  status?: number;
  statusText?: string;
  ms?: number;
  tests: TestResult[];
  error?: string;
  extractFails: string[];
  pass: boolean;
}

/** Requests under `folderId` (null = whole collection), depth-first in order. */
function requestsIn(items: ApiNode[], folderId: string | null): Row[] {
  const out: Row[] = [];
  const walk = (list: ApiNode[], path: string[], inside: boolean) => {
    for (const n of list) {
      if (n.type === "request") {
        if (inside) out.push({ node: n, path: path.join(" / ") });
      } else {
        walk(n.items, inside ? [...path, n.name] : path, inside || n.id === folderId);
      }
    }
  };
  walk(items, [], folderId === null);
  return out;
}

function findFolderName(items: ApiNode[], id: string): string | null {
  for (const n of items) {
    if (n.type === "folder") {
      if (n.id === id) return n.name;
      const f = findFolderName(n.items, id);
      if (f) return f;
    }
  }
  return null;
}

export function TestResults({ results }: { results: TestResult[] }) {
  return (
    <ul className="api-test-results">
      {results.map((t, i) => (
        <li key={i} className={t.ok ? "ok" : "bad"}>
          <span className="mark">{t.ok ? "✓" : "✗"}</span>
          <span className="lbl">{maskSecrets(t.label)}</span>
          {!t.ok && <span className="act">got {maskSecrets(t.actual)}</span>}
        </li>
      ))}
    </ul>
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function ApiRunner({
  coll,
  folderId,
  collections,
  envs,
  initialEnvId,
  onClose,
  onStoreChanged,
  onOpenRequest,
}: {
  coll: ApiCollectionRec;
  folderId: string | null;
  collections: ApiCollectionRec[];
  envs: ApiEnv[];
  initialEnvId?: string;
  onClose: () => void;
  onStoreChanged: () => Promise<void> | void;
  onOpenRequest: (n: ApiRequestNode) => void;
}) {
  const data = collData(coll);
  const rows = useMemo(() => requestsIn(data.items, folderId), [data.items, folderId]);
  const title = folderId ? `${coll.name} / ${findFolderName(data.items, folderId) ?? "folder"}` : coll.name;
  const [envId, setEnvId] = useState(initialEnvId ?? "");
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const [stopOnFail, setStopOnFail] = useState(false);
  const [delay, setDelay] = useState(0);
  const [results, setResults] = useState<Record<string, Outcome>>({});
  const [current, setCurrent] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [totalMs, setTotalMs] = useState<number | null>(null);
  const stopRef = useRef(false);
  const reqIdRef = useRef<string | null>(null);

  async function run() {
    setResults({});
    setOpen(null);
    setTotalMs(null);
    setRunning(true);
    stopRef.current = false;
    const t0 = performance.now();
    let changed = false;
    try {
      for (const { node } of rows) {
        if (stopRef.current) break;
        // WebSocket requests are interactive — not part of a run.
        if (skip.has(node.id) || node.draft.method === "WS") continue;
        setCurrent(node.id);
        const d: ApiDraft = { ...emptyDraft(), ...node.draft, envId: envId || undefined, savedId: node.id };
        const id = crypto.randomUUID();
        reqIdRef.current = id;
        let o: Outcome;
        try {
          const { res } = await sendDraft(id, d, collections, routeOf(coll));
          const tests = runTests(d.tests, res);
          const ex = await applyExtracts(d, res);
          if (ex.some((x) => x.ok)) changed = true;
          const extractFails = ex.filter((x) => !x.ok).map((x) => `${x.key}: ${x.note}`);
          // Without tests, an error status counts as a failure.
          const pass = tests.length ? tests.every((t) => t.ok) : res.status < 400;
          o = { status: res.status, statusText: res.status_text, ms: res.time_ms, tests, extractFails, pass };
        } catch (e) {
          o = { error: stopRef.current ? "stopped" : String(e), tests: [], extractFails: [], pass: false };
        }
        setResults((p) => ({ ...p, [node.id]: o }));
        if (!o.pass && stopOnFail) break;
        if (delay > 0 && !stopRef.current) await sleep(delay);
      }
    } finally {
      reqIdRef.current = null;
      setCurrent(null);
      setRunning(false);
      setTotalMs(Math.round(performance.now() - t0));
      if (changed) await onStoreChanged();
    }
  }

  function stop() {
    stopRef.current = true;
    if (reqIdRef.current) void httpCancel(reqIdRef.current);
  }

  const done = Object.values(results);
  const passed = done.filter((o) => o.pass).length;
  const failed = done.length - passed;
  const testsTotal = done.reduce((n, o) => n + o.tests.length, 0);
  const testsOk = done.reduce((n, o) => n + o.tests.filter((t) => t.ok).length, 0);

  function report(): string {
    const lines = [`Run: ${title}${envId ? ` (env ${envs.find((e) => e.id === envId)?.name ?? ""})` : ""}`];
    for (const { node } of rows) {
      const o = results[node.id];
      if (!o) continue;
      const m = node.draft.method ?? "GET";
      lines.push(
        `${o.pass ? "PASS" : "FAIL"}  ${m} ${node.name}  ${o.error ?? `${o.status} ${o.statusText ?? ""} ${o.ms} ms`}`,
      );
      for (const t of o.tests) lines.push(`    ${t.ok ? "✓" : "✗"} ${t.label}${t.ok ? "" : ` (got ${t.actual})`}`);
      for (const x of o.extractFails) lines.push(`    ! extract ${x}`);
    }
    lines.push(`${passed} passed, ${failed} failed${totalMs !== null ? `, ${totalMs} ms` : ""}`);
    return lines.join("\n");
  }

  return (
    <div className="pane-overlay" onClick={() => !running && onClose()}>
      <div className="modal api-runner" onClick={(e) => e.stopPropagation()}>
        <h3>
          <Icon name="play" size={14} /> Run {maskText(title)}
        </h3>
        <div className="api-runner-opts">
          <label>
            Environment
            <select value={envId} onChange={(e) => setEnvId(e.target.value)} disabled={running}>
              <option value="">No environment</option>
              {envs.map((e) => (
                <option key={e.id} value={e.id}>
                  {maskText(e.name)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Delay (ms)
            <input
              type="number"
              min={0}
              value={delay}
              disabled={running}
              onChange={(e) => setDelay(Math.max(0, Number(e.target.value) || 0))}
            />
          </label>
          <label className="check-row">
            <input type="checkbox" checked={stopOnFail} disabled={running} onChange={(e) => setStopOnFail(e.target.checked)} />
            Stop on first failure
          </label>
        </div>

        {rows.length === 0 ? (
          <p className="empty">No requests here yet.</p>
        ) : (
          <ul className="api-runner-list">
            {rows.map(({ node, path }) => {
              const o = results[node.id];
              const on = !skip.has(node.id);
              return (
                <li key={node.id} className={o ? (o.pass ? "ok" : "bad") : on ? "" : "off"}>
                  <div className="api-runner-row">
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={running}
                      aria-label="Include"
                      onChange={(e) => {
                        const n = new Set(skip);
                        if (e.target.checked) n.delete(node.id);
                        else n.add(node.id);
                        setSkip(n);
                      }}
                    />
                    <span className="api-runner-state">
                      {current === node.id ? <Spinner size={12} /> : o ? (o.pass ? "✓" : "✗") : "·"}
                    </span>
                    <span className={"api-method m-" + (node.draft.method ?? "GET").toLowerCase()}>
                      {node.draft.method ?? "GET"}
                    </span>
                    <button className="api-runner-name" onClick={() => o && setOpen(open === node.id ? null : node.id)}>
                      {path && <span className="api-crumb-dim">{maskText(path)} / </span>}
                      {maskText(node.name)}
                    </button>
                    {o && !o.error && (
                      <>
                        <span className={"api-status " + statusClass(o.status!)}>{o.status}</span>
                        <span className="api-runner-ms">{o.ms} ms</span>
                        {o.tests.length > 0 && (
                          <span className={"api-test-badge " + (o.tests.every((t) => t.ok) ? "ok" : "bad")}>
                            {o.tests.filter((t) => t.ok).length}/{o.tests.length}
                          </span>
                        )}
                      </>
                    )}
                    <button className="icon" title="Open request" disabled={running} onClick={() => onOpenRequest(node)}>
                      <Icon name="detach" size={12} />
                    </button>
                  </div>
                  {o && (open === node.id || (!o.pass && open === null)) && (
                    <div className="api-runner-detail">
                      {o.error && <pre className="error">{maskSecrets(o.error)}</pre>}
                      {o.tests.length > 0 && <TestResults results={o.tests} />}
                      {!o.error && !o.tests.length && !o.pass && (
                        <p className="settings-hint">No tests — failed because of the {o.status} status.</p>
                      )}
                      {o.extractFails.map((x, i) => (
                        <p key={i} className="settings-hint">
                          Extract {maskSecrets(x)}
                        </p>
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {done.length > 0 && (
          <p className="api-runner-sum">
            <b className="ok">{passed} passed</b> · <b className={failed ? "bad" : ""}>{failed} failed</b>
            {testsTotal > 0 && ` · ${testsOk}/${testsTotal} tests`}
            {totalMs !== null && ` · ${totalMs} ms`}
          </p>
        )}

        <div className="form-row end">
          {done.length > 0 && !running && (
            <button className="ghost" onClick={() => void navigator.clipboard.writeText(report())}>
              <Icon name="copy" size={13} /> Copy report
            </button>
          )}
          <button className="ghost" onClick={onClose} disabled={running}>
            Close
          </button>
          {running ? (
            <button className="danger" onClick={stop}>
              Stop
            </button>
          ) : (
            <button className="primary" onClick={run} disabled={!rows.length || rows.every((r) => skip.has(r.node.id))}>
              <Icon name="play" size={13} /> {done.length ? "Run again" : "Run"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
