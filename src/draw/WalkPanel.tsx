// The simulation panel's second mode: play a diagram step by step (Git
// branches, CI/CD, a hotfix…). SimDock picks the mode that fits the drawing.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { maskText } from "../privacy";
import type { DrawEngine } from "./engine";
import { DIcon } from "./icons";
import { SimPanel } from "./SimPanel";
import { buildGraph, LiveSim, restoreSim } from "./sim";
import { branchStates, buildWalks, WalkPlayer, type Walk } from "./walk";

interface Props {
  eng: DrawEngine;
  /** Changes when the scene changes. */
  version: unknown;
  onClose: () => void;
  /** Which mode is shown. */
  onMode?: (m: "requests" | "steps") => void;
}

export function SimDock({ eng, version, onClose, onMode }: Props) {
  const [picked, setPicked] = useState<"requests" | "steps" | null>(null);
  const walks = useMemo(() => buildWalks(eng.els), [eng, version]);
  const traffic = useMemo(() => {
    const s = restoreSim(eng.extra.sim);
    return !new LiveSim(buildGraph(eng.els, s), s, 1).problems.length;
  }, [eng, version]);
  const mode = !walks.length ? "requests" : (picked ?? (traffic ? "requests" : "steps"));
  useEffect(() => onMode?.(mode), [mode]);
  const tabs = walks.length > 0 && (
    <div className="draw-seg draw-walk-tabs">
      <button className={mode === "requests" ? "on" : ""} onClick={() => setPicked("requests")}>
        Requests
      </button>
      <button className={mode === "steps" ? "on" : ""} onClick={() => setPicked("steps")}>
        Step by step
      </button>
    </div>
  );
  return mode === "steps" ? <WalkPanel eng={eng} version={version} walks={walks} tabs={tabs} onClose={onClose} /> : <SimPanel eng={eng} version={version} tabs={tabs} onClose={onClose} />;
}

function WalkPanel({ eng, version, walks, tabs, onClose }: Props & { walks: Walk[]; tabs: ReactNode }) {
  const [, setTick] = useState(0);
  const [key, setKey] = useState(() => {
    // The diagram with something selected in it, else the biggest.
    const on = new Set(eng.selectedElements().map((e) => e.id));
    return (walks.find((w) => [...w.nodes.keys()].some((id) => on.has(id))) ?? walks[0]).key;
  });
  const [speed, setSpeed] = useState(1);
  const walk = walks.find((w) => w.key === key) ?? walks[0];
  const player = useRef<WalkPlayer | null>(null);
  const here = useRef<HTMLButtonElement | null>(null);

  useEffect(() => () => player.current?.stop(), []);
  useEffect(() => eng.keepClearOfRight(320), [eng]);
  useEffect(() => {
    const p = player.current;
    if (!p) return;
    // After the pane has put its own focus back.
    const t = window.setTimeout(() => p === player.current && p.setWalk(walk), 0);
    return () => window.clearTimeout(t);
  }, [walk, version]);

  const get = () => {
    if (!player.current) {
      player.current = new WalkPlayer(eng, walk);
      player.current.speed = speed;
      player.current.onChange = () => setTick((n) => n + 1);
    }
    return player.current;
  };
  const p = player.current;
  const at = p && !p.finished ? p.step : p ? walk.steps.length - 1 : -1;
  const total = walk.steps.length;
  useEffect(() => {
    // Braces matter: newer browsers return a promise here, which React would take for a clean-up.
    here.current?.scrollIntoView({ block: "nearest" });
  }, [at]);

  return (
    <div className="draw-ui draw-sim" onPointerDown={(e) => e.stopPropagation()}>
      <div className="draw-sim-head">
        <span>Step by step</span>
        <button className="draw-btn" title="Close" onClick={onClose}>
          <DIcon name="close" />
        </button>
      </div>
      {tabs}
      {walks.length > 1 && (
        <select
          className="draw-walk-pick"
          value={walk.key}
          onChange={(e) => {
            player.current?.stop();
            player.current = null;
            setKey(e.target.value);
          }}
        >
          {walks.map((w) => (
            <option key={w.key} value={w.key}>
              {maskText(w.name)}
            </option>
          ))}
        </select>
      )}
      <div className="draw-sim-row">
        <button className="draw-chip" title="Previous step" disabled={at <= 0} onClick={() => get().goTo(at - 1)}>
          ‹
        </button>
        <button className="draw-chip on" onClick={() => (p?.playing ? p.pause() : get().play())}>
          {p?.playing ? "Pause" : !p ? "Play" : p.finished ? "Play again" : "Resume"}
        </button>
        <button className="draw-chip" title="Next step" disabled={at >= total - 1} onClick={() => get().goTo(at + 1)}>
          ›
        </button>
        <div className="draw-seg draw-walk-speed">
          {[0.5, 1, 2].map((v) => (
            <button
              key={v}
              className={speed === v ? "on" : ""}
              onClick={() => {
                setSpeed(v);
                if (player.current) player.current.speed = v;
              }}
            >
              {v}×
            </button>
          ))}
        </div>
      </div>
      {walk.git && at >= 0 && (
        <>
          <div className="draw-sim-label">Branches now</div>
          {branchStates(walk, at).map((b, i) => (
            <div key={b.branch} className="draw-sim-busy">
              <span>
                {maskText(b.branch)}
                {b.tag ? ` · ${maskText(b.tag)}` : ""}
              </span>
              <b>{i === 0 ? "" : b.ahead || b.behind ? [b.ahead && `${b.ahead} ahead`, b.behind && `${b.behind} behind`].filter(Boolean).join(", ") : "same"}</b>
            </div>
          ))}
          <small className="draw-hint">Ahead: commits {maskText(branchStates(walk, at)[0].branch)} does not have yet. Behind: commits it has that the branch does not.</small>
        </>
      )}
      <div className="draw-sim-label">
        Steps
        <span className="draw-walk-count">
          {Math.max(0, at + 1)} / {total}
        </span>
      </div>
      <div className="draw-walk-log">
        {walk.steps.map((s, i) => (
          <button key={i} ref={i === at ? here : undefined} className={i === at ? "on" : i > at ? "later" : ""} onClick={() => get().goTo(i)}>
            <b>{i + 1}</b>
            <span>{maskText(s.text)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
