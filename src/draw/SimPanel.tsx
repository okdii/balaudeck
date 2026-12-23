// Right-hand panel for the request simulation: run controls (batch or
// continuous loop), settings, per-node switches, live counters, metrics and a
// per-request time chart. The simulation is live: switching a node off or
// changing a setting takes effect immediately for traffic still moving.

import { k8sOf } from "./k8s";
import { maskText } from "../privacy";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DrawEngine } from "./engine";
import { DIcon } from "./icons";
import { SimPlayer, OUTCOME_COLOR, requestColor, RW_COLOR } from "./simplay";
import { buildGraph, HAS_LINE, LiveSim, percentile, restoreSim, summarize, type SimSettings } from "./sim";

interface Props {
  eng: DrawEngine;
  /** Changes when the scene changes (re-read nodes). */
  version: unknown;
  /** Switch to another way of playing the drawing. */
  tabs?: ReactNode;
  onClose: () => void;
}

const SPREADS: [number, string][] = [
  [0, "At once"],
  [100, "100 ms"],
  [300, "300 ms"],
  [1000, "1 s"],
];
const RATES = [20, 50, 100, 200];
const TIMEOUTS: [number, string][] = [
  [500, "500 ms"],
  [1000, "1 s"],
  [3000, "3 s"],
  [0, "Off"],
];
const CRASH: [SimSettings["crash"], string][] = [
  ["off", "Never"],
  ["restart", "Restarts"],
  ["stay", "Stays down"],
];
/** Loop mode plays at a fixed slow-motion factor. */
const LOOP_SLOW = 40;

export function SimPanel({ eng, version, tabs, onClose }: Props) {
  const [s, setS] = useState<SimSettings>(() => restoreSim(eng.extra.sim));
  const [, setTick] = useState(0);
  /** Non-stop traffic instead of one batch. */
  const [steady, setSteady] = useState(false);
  const sim = useRef<LiveSim | null>(null);
  const player = useRef<SimPlayer | null>(null);
  const lastPaint = useRef(0);
  const batchFrom = useRef(0);

  const graph = useMemo(() => buildGraph(eng.els, s), [eng, version, s]);

  // Live: the running simulation always sees the current drawing and settings.
  useEffect(() => {
    sim.current?.setGraph(graph, s);
  }, [graph, s]);

  useEffect(() => () => player.current?.stop(), []);
  useEffect(() => eng.keepClearOfRight(320), [eng]);

  const update = (patch: Partial<SimSettings>) => {
    const next = { ...s, ...patch };
    setS(next);
    eng.setExtra({ sim: next });
    if (patch.rate && sim.current?.looping) sim.current.loop(1000 / patch.rate);
  };

  /** The running simulation, or a fresh one when the last run is over. */
  const ensure = (fresh: boolean) => {
    let cur = sim.current;
    if (!cur || fresh) {
      player.current?.stop();
      cur = new LiveSim(graph, s, (Math.random() * 2 ** 31) | 0);
      sim.current = cur;
      const p = new SimPlayer(eng, cur);
      p.onFrame = () => {
        const w = performance.now();
        if (w - lastPaint.current > 90) {
          lastPaint.current = w;
          setTick((n) => n + 1);
        }
      };
      player.current = p;
    }
    return cur;
  };

  const send = () => {
    const running = sim.current && !sim.current.idle;
    const cur = ensure(!running);
    if (!running) batchFrom.current = 0;
    cur.send(s.count, s.spread);
    if (!cur.looping) player.current!.setSlow(Math.max(8, Math.min(200, Math.round(9000 / (s.spread + 150)))));
    player.current!.wake();
    setTick((n) => n + 1);
  };

  const toggleLoop = () => {
    const cur = sim.current;
    if (cur?.looping) {
      cur.loop(null);
    } else {
      const c = ensure(!cur || cur.idle);
      c.loop(1000 / s.rate);
      player.current!.setSlow(LOOP_SLOW);
      player.current!.wake();
    }
    setTick((n) => n + 1);
  };

  const setMode = (on: boolean) => {
    // The button for stopping belongs to non-stop: leaving it stops the traffic.
    if (!on && sim.current?.looping) toggleLoop();
    setSteady(on);
  };

  const togglePause = () => {
    const p = player.current;
    if (!p) return;
    if (p.paused) p.resume();
    else p.pause();
    setTick((n) => n + 1);
  };

  const toggleNode = (id: string, up: boolean) => eng.setSimCfg([id], { up: up ? undefined : false });

  const cur = sim.current;
  const looping = !!cur?.looping;
  const running = !!cur && !cur.idle;
  const paused = !!player.current?.paused;
  const done = cur?.done ?? [];
  const recent = done.slice(-100);
  const times = recent.filter((x) => x.outcome !== "fail").map((x) => x.end - x.start);
  const chart = cur ? cur.reqs.filter((r) => !r.job).slice(-40) : [];
  const t = cur?.now ?? 0;
  const maxT = Math.max(1, ...chart.map((x) => (x.end === Infinity ? t - x.start : x.end - x.start)));
  const toggles = [...graph.nodes.values()].filter((n) => {
    if (!["app", "db", "proxy", "store", "cache", "lb", "cdn", "worker", "pass", "k8snode", "cp", "queue", "search", "ws", "broker", "cron", "auth", "ext", "ai", "monitor", "bi"].includes(n.role)) return false;
    const el = eng.get(n.id);
    return !(el && k8sOf(el)?.role === "pod");
  });
  const pools = cur ? cur.poolStates() : [];
  const problems = cur?.problems.length ? cur.problems : null;
  const inFlight = cur ? cur.reqs.filter((r) => !r.job && r.end === Infinity).length : 0;
  // Failure log: the run's (or, when looping, the recent) failures grouped by
  // reason, most frequent first, with the request numbers that hit each.
  const failLog = (() => {
    const src = looping ? done.slice(-100) : done.slice(batchFrom.current);
    const m = new Map<string, { ids: number[]; via: Set<string> }>();
    for (const x of [...src, ...(cur?.jobs ?? [])]) {
      if (x.outcome !== "fail") continue;
      const why = x.error || "Failed (no reason recorded).";
      const k = x.check ? `Monitoring alert: ${why}` : x.job ? `Background job: ${why}` : why;
      const g = m.get(k) ?? { ids: [], via: new Set<string>() };
      g.ids.push(x.id + 1);
      if (x.via) g.via.add(x.via);
      m.set(k, g);
    }
    return [...m.entries()].sort((a, b) => b[1].ids.length - a[1].ids.length);
  })();

  return (
    <div className="draw-ui draw-sim" onPointerDown={(e) => e.stopPropagation()}>
      <div className="draw-sim-head">
        <span>Request simulation</span>
        <button className="draw-btn" title="Close" onClick={onClose}>
          <DIcon name="close" />
        </button>
      </div>

      {tabs}

      <div className="draw-sim-counters">
        <div>
          <b>{cur?.sent ?? 0}</b>
          <span>Sent</span>
        </div>
        <div>
          <b>{cur?.ok ?? 0}</b>
          <span>Succeeded</span>
        </div>
        <div className={cur?.failed ? "bad" : ""}>
          <b>{cur?.failed ?? 0}</b>
          <span>Failed</span>
        </div>
      </div>

      <div className="draw-sim-card">
        <div className="draw-seg wide">
          <button className={!steady ? "on" : ""} title="Send a number of requests, then stop" onClick={() => setMode(false)}>
            One batch
          </button>
          <button className={steady ? "on" : ""} title="Keep sending requests until you stop it" onClick={() => setMode(true)}>
            Non-stop
          </button>
        </div>
        <div className="draw-sim-row">
          {steady ? (
            <NumBox key="rate" label="Requests per second" value={s.rate} max={1000} onChange={(rate) => update({ rate })} />
          ) : (
            <NumBox key="count" label="Requests in a batch" value={s.count} max={500} onChange={(count) => update({ count })} />
          )}
          <span className="draw-sim-unit">{steady ? "requests every second" : "requests, spread over"}</span>
        </div>
        <div className="draw-seg wide">
          {(steady ? RATES.map((v): [number, string] => [v, String(v)]) : SPREADS).map(([v, l]) => (
            <button key={v} className={(steady ? s.rate : s.spread) === v ? "on" : ""} onClick={() => update(steady ? { rate: v } : { spread: v })}>
              {l}
            </button>
          ))}
        </div>
        {steady && (
          <small className="draw-hint">
            Played {LOOP_SLOW}× slower: you see{" "}
            {s.rate >= LOOP_SLOW ? `about ${Math.round(s.rate / LOOP_SLOW)} a second` : `one about every ${Math.round((LOOP_SLOW / s.rate) * 10) / 10} s`}.
          </small>
        )}
        <div className="draw-sim-run">
          <button className="draw-chip on" onClick={steady ? toggleLoop : send} title={!steady && running ? "Add these requests to the ones still moving" : undefined}>
            {!steady ? "Send" : looping ? "Stop" : "Start"}
          </button>
          <button className="draw-chip" disabled={!running} onClick={togglePause}>
            {paused ? "Resume" : "Pause"}
          </button>
        </div>
      </div>

      {problems ? (
        <div className="draw-sim-problem">
          {problems.map((p) => (
            <div key={p}>{maskText(p)}</div>
          ))}
        </div>
      ) : cur ? (
        <p className="draw-sim-summary">
          {cur.crashes > 0 && (
            <b className="draw-sim-crashes">
              {cur.crashes} crash{cur.crashes === 1 ? "" : "es"}
              {cur.ooms > 0 && (cur.ooms === cur.crashes ? " (out of memory)" : ` (${cur.ooms} out of memory)`)}.{" "}
            </b>
          )}
          {maskText(
            looping
              ? `Live · ${s.rate} requests/s · ${inFlight} in flight. ${summarize(done.slice(-50), [], graph)} Switch servers Up/Down or move the sliders: it applies right away.`
              : running
                ? `Running… ${inFlight} in flight. Changes to Up/Down and settings apply right away.`
                : summarize(done.slice(batchFrom.current), cur.jobs, graph),
          )}
        </p>
      ) : (
        <p className="draw-sim-summary">
          Each envelope is one request: blue (R) reads, orange (W) writes, purple is background work. Send one batch, or choose Non-stop for steady traffic, then take a server down and watch the requests
          go around it.
          {graph.nodes.size === 0 && " Add isometric icons (I) and connect them with arrows first."}
        </p>
      )}

      <Slider label="Cache hit" value={s.cacheHit} onChange={(v) => update({ cacheHit: v })} />
      <Slider label="Requests that write" value={s.writes} onChange={(v) => update({ writes: v })} />
      {[...graph.nodes.values()].some((n) => n.role === "cdn") && (
        <Slider label="Served at the edge" value={s.edgeHit} onChange={(v) => update({ edgeHit: v })} />
      )}

      <div className="draw-sim-row spread">
        <label>Connections / server</label>
        <div className="draw-seg">
          {[4, 8, 16].map((v) => (
            <button key={v} className={s.workers === v ? "on" : ""} onClick={() => update({ workers: v })}>
              {v}
            </button>
          ))}
        </div>
      </div>
      <div className="draw-sim-row spread" title="Requests that may wait at a server for a free worker, or at a database for a free connection. When the line is full, the next ones fail.">
        <label>Waiting line / server</label>
        <div className="draw-seg">
          {[20, 100, 500].map((v) => (
            <button key={v} className={s.line === v ? "on" : ""} onClick={() => update({ line: v })}>
              {v}
            </button>
          ))}
        </div>
      </div>
      <div className="draw-sim-row spread" title="A request that waits longer than this for a free worker or connection fails with a 504.">
        <label>Timeout</label>
        <div className="draw-seg">
          {TIMEOUTS.map(([v, l]) => (
            <button key={v} className={s.timeout === v ? "on" : ""} onClick={() => update({ timeout: v })}>
              {l}
            </button>
          ))}
        </div>
      </div>
      <div className="draw-sim-row spread" title="A server or database that stays overloaded, or runs out of memory, crashes and loses the requests it had. Set memory on the server itself.">
        <label>Crash</label>
        <div className="draw-seg">
          {CRASH.map(([v, l]) => (
            <button key={v} className={s.crash === v ? "on" : ""} onClick={() => update({ crash: v })}>
              {l}
            </button>
          ))}
        </div>
      </div>
      <div className="draw-sim-row spread">
        <label>DB connections</label>
        <div className="draw-seg">
          {[2, 5, 10].map((v) => (
            <button key={v} className={s.dbConns === v ? "on" : ""} onClick={() => update({ dbConns: v })}>
              {v}
            </button>
          ))}
        </div>
      </div>

      {toggles.map((n) => (
        <div key={n.id} className="draw-sim-row spread">
          <label>
            {maskText(n.label)}
            {n.own && Number.isFinite(n.cap) && (
              <small className="draw-sim-in">
                Own: {n.cap} at once{HAS_LINE.includes(n.role) ? `, line ${n.line}` : ""}
              </small>
            )}
            {n.inside && <small className="draw-sim-in">Its box is down</small>}
            {cur?.crashed.has(n.id) && <small className="draw-sim-in">{cur.crashed.get(n.id) === Infinity ? `${cur.oom.has(n.id) ? "Out of memory" : "Crashed"}: press Up to start it` : `${cur.oom.has(n.id) ? "Out of memory" : "Crashed"}, restarting`}</small>}
          </label>
          <div className="draw-seg">
            <button className={n.up && !cur?.crashed.has(n.id) ? "on" : ""} disabled={!!n.inside} onClick={() => (cur?.crashed.has(n.id) ? cur.revive(n.id) : toggleNode(n.id, true))}>
              Up
            </button>
            <button className={!n.up ? "on bad" : ""} disabled={!!n.inside} onClick={() => toggleNode(n.id, false)}>
              Down
            </button>
          </div>
        </div>
      ))}

      {cur && !problems && (
        <>
          <div className="draw-sim-metrics">
            <div>
              <b>{Math.round(t)} ms</b>
              <span>simulated</span>
            </div>
            <div>
              <b>{Math.round(percentile(times, 95))} ms</b>
              <span>p95 (last 100)</span>
            </div>
            <div>
              <b>{cur.dbQueries}</b>
              <span>DB queries</span>
            </div>
          </div>

          {cur.outside.size > 0 && (
            <>
              <div className="draw-sim-label">Calls to outside services</div>
              {[...cur.outside].map(([id, o]) => (
                <div key={id} className="draw-sim-busy">
                  <span>{maskText(graph.nodes.get(id)?.label ?? "?")}</span>
                  <b>
                    {o.calls} · {o.retries} retried{o.failed ? ` · ${o.failed} failed` : ""}
                  </b>
                </div>
              ))}
            </>
          )}

          {[...cur.conns.values()].some((c) => graph.nodes.has(c.lb) && !k8sOf(eng.get(c.lb)!)) && (
            <>
              <div className="draw-sim-label">Sent by load balancers</div>
              {[...cur.conns.entries()]
                .filter(([, c]) => graph.nodes.has(c.lb) && graph.nodes.has(c.to) && !k8sOf(eng.get(c.lb)!))
                .map(([k, c]) => (
                  <div key={k} className="draw-sim-busy">
                    <span>
                      {maskText(graph.nodes.get(c.lb)!.label)} → {maskText(graph.nodes.get(c.to)!.label)}
                    </span>
                    <b>
                      {c.sent} · {c.open} open
                    </b>
                  </div>
                ))}
            </>
          )}

          {cur.rw.size > 0 && (
            <>
              <div className="draw-sim-label">Reads and writes per database</div>
              {[...graph.nodes.values()]
                .filter((n) => cur.rw.has(n.id))
                .map((n) => (
                  <div key={n.id} className="draw-sim-busy">
                    <span>
                      {maskText(n.label)}
                      {n.db ? ` (${n.db})` : ""}
                    </span>
                    <b>
                      {cur.rw.get(n.id)!.r} R · {cur.rw.get(n.id)!.w} W
                    </b>
                  </div>
                ))}
            </>
          )}

          {pools.length > 0 && (
            <>
              <div className="draw-sim-label">Busy workers and connections</div>
              {pools.map((u) => (
                <div key={u.node} className="draw-sim-busy">
                  <span>
                    {maskText(graph.nodes.get(u.node)?.label ?? "?")}
                    {graph.nodes.get(u.node)?.up === false ? " (down)" : ""}
                  </span>
                  <b>
                    {u.busy} / {u.cap}
                    {u.mem ? ` · ${Math.round(u.mem.used)}/${u.mem.of} MB` : ""}
                    {u.queued ? ` (+${u.queued} waiting)` : ""}
                  </b>
                </div>
              ))}
            </>
          )}

          <div className="draw-sim-label">
            Time per request{chart.length >= 40 ? " (last 40)" : ""}
            <span className="draw-sim-legend">
              <i style={{ background: OUTCOME_COLOR.hit }} /> cache
              <i style={{ background: RW_COLOR.R }} /> read
              <i style={{ background: RW_COLOR.W }} /> write
              <i style={{ background: "#868e96" }} /> pending
              <i style={{ background: OUTCOME_COLOR.fail }} /> failed
            </span>
          </div>
          <svg className="draw-sim-chart" viewBox={`0 0 ${Math.max(1, chart.length) * 10} 100`} preserveAspectRatio="none">
            {chart.map((x, i) => {
              const fin = x.end !== Infinity;
              const h = Math.max(3, ((fin ? x.end - x.start : Math.max(0, t - x.start)) / maxT) * 96);
              const c = !fin || !x.outcome ? "#868e96" : requestColor(x);
              return <rect key={x.id} x={i * 10 + 1} y={100 - h} width={8} height={h} fill={c} rx={1} />;
            })}
          </svg>
          <div className="draw-sim-axis">
            <span>{chart.length ? `#${chart[0].id + 1}` : ""}</span>
            <span>{Math.round(maxT)} ms max</span>
            <span>{chart.length ? `#${chart[chart.length - 1].id + 1}` : ""}</span>
          </div>
          {failLog.length > 0 && (
            <>
              <div className="draw-sim-label">Why requests failed{looping ? " (last 100)" : ""}</div>
              <div className="draw-sim-faillog">
                {failLog.map(([why, { ids, via }]) => (
                  <div key={why} className="draw-sim-fail">
                    <b>{ids.length}×</b>
                    <span>
                      {maskText(why)}
                      {via.size > 0 && <small>from {maskText([...via].slice(0, 4).join(", ") + (via.size > 4 ? ` +${via.size - 4} more` : ""))}</small>}
                      <small>
                        {why.startsWith("Background job") ? "job" : "request"}
                        {ids.length > 1 ? "s" : ""} #{ids.slice(0, 8).join(", #")}
                        {ids.length > 8 ? ` … +${ids.length - 8}` : ""}
                      </small>
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
          <p className="draw-sim-note">Slowed down {player.current?.slow ?? 0}×. A model, not a measurement of real servers.</p>
        </>
      )}
    </div>
  );
}

/** A whole number from 1 to `max`. The box may be empty or too big while typing; leaving it puts the value in use back. */
function NumBox({ label, value, max, onChange }: { label: string; value: number; max: number; onChange: (v: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      type="number"
      aria-label={label}
      min={1}
      max={max}
      value={draft ?? value}
      onChange={(e) => {
        setDraft(e.target.value);
        const v = Math.round(Number(e.target.value));
        if (v >= 1) onChange(Math.min(max, v));
      }}
      onBlur={() => setDraft(null)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") setDraft(null);
      }}
    />
  );
}

function Slider({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  return (
    <div className="draw-sim-row spread">
      <label>
        {label} <b>{value}%</b>
      </label>
      <input type="range" min={0} max={100} step={5} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );
}
