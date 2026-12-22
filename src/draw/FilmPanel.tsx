// "Export video / GIF" panel: what to film, how long, which shape.

import { useEffect, useMemo, useRef, useState } from "react";
import type { DrawElement } from "./types";
import type { DrawEngine } from "./engine";
import { maskText } from "../privacy";
import { buildWalks } from "./walk";
import { canMp4, filmSimProblem, hasFlow, renderFilm, walkSeconds, type FilmFormat, type FilmShape } from "./film";
import { saveFilm } from "./io";

type Content = "flow" | "sim" | "steps";

interface Props {
  eng: DrawEngine;
  name: string;
  elements: readonly DrawElement[];
  selection: boolean;
  /** Start with what the simulation panel shows (null: it is closed). */
  prefer: "sim" | "steps" | null;
  onClose: () => void;
}

export function FilmPanel({ eng, name, elements, selection, prefer, onClose }: Props) {
  const flow = hasFlow(elements);
  const simProblem = filmSimProblem(eng, elements);
  const [format, setFormat] = useState<FilmFormat>("mp4");
  const [mp4, setMp4] = useState(true);
  const [picked, setPicked] = useState<Content | null>(null);
  // The parent makes a new list on every render: compare what is in it.
  const key = elements.map((e) => `${e.id}:${e.version}`).join();
  const walks = useMemo(() => buildWalks(elements), [key]);
  const [walkKey, setWalkKey] = useState("");
  const walk = walks.find((w) => w.key === walkKey) ?? walks[0];
  const [speed, setSpeed] = useState(1);
  const [captions, setCaptions] = useState(true);
  const [seconds, setSeconds] = useState(10);
  const [shape, setShape] = useState<FilmShape>("fit");
  const [progress, setProgress] = useState<number | null>(null);
  const [msg, setMsg] = useState("");
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    void canMp4().then((ok) => {
      setMp4(ok);
      if (!ok) setFormat("gif");
    });
    return () => abort.current?.abort();
  }, []);

  const fallback: Content = prefer === "steps" && walk ? "steps" : !simProblem && (prefer === "sim" || !flow) ? "sim" : !flow && walk ? "steps" : "flow";
  const content = picked ?? fallback;
  const blocked =
    content === "sim"
      ? simProblem
      : content === "steps"
        ? walk
          ? null
          : "Nothing to play step by step: join shapes or icons with at least two arrows."
        : flow
          ? null
          : "No arrow is animated. Select an arrow and turn on Flow, or choose something else to show.";
  const length = content === "steps" && walk ? walkSeconds(walk, speed) : seconds;

  const go = async () => {
    const ac = new AbortController();
    abort.current = ac;
    setMsg("");
    setProgress(0);
    try {
      const bytes = await renderFilm(eng, { format, content, seconds: length, walk, speed, captions, shape, elements, signal: ac.signal, onProgress: setProgress });
      setProgress(null);
      const saved = await saveFilm(bytes, name, format);
      if (saved) setMsg(`Saved (${(bytes.length / 1048576).toFixed(1)} MB).`);
    } catch (e) {
      if (!ac.signal.aborted) setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      abort.current = null;
      setProgress(null);
    }
  };

  const busy = progress !== null;
  const seg = <T extends string | number>(value: T, options: [T, string, boolean?][], pick: (v: T) => void) => (
    <div className="draw-seg">
      {options.map(([v, l, off]) => (
        <button key={String(v)} className={v === value ? "on" : ""} disabled={busy || off} onClick={() => (pick(v), setMsg(""))}>
          {l}
        </button>
      ))}
    </div>
  );

  return (
    <div className="draw-ui draw-film" onPointerDown={(e) => e.stopPropagation()}>
      <div className="draw-themes-head">
        <b>Export video or GIF{selection ? " (selection)" : ""}</b>
        <span />
        <button className="draw-chip" title="Close" onClick={onClose}>
          ✕
        </button>
      </div>
      <label>Format</label>
      {seg<FilmFormat>(format, [["mp4", "MP4 video", !mp4], ["gif", "GIF"]], setFormat)}
      {!mp4 && <p>This system cannot make MP4 video.</p>}
      <label>Show</label>
      {seg<Content>(content, [["flow", "Arrow flow"], ["sim", "Simulation"], ["steps", "Step by step"]], setPicked)}
      {content === "steps" ? (
        walk && (
          <>
            {walks.length > 1 && (
              <select className="draw-walk-pick" value={walk.key} disabled={busy} onChange={(e) => (setWalkKey(e.target.value), setMsg(""))}>
                {walks.map((w) => (
                  <option key={w.key} value={w.key}>
                    {maskText(w.name)}
                  </option>
                ))}
              </select>
            )}
            <label>Speed</label>
            {seg<number>(speed, [[0.5, "0.5×"], [1, "1×"], [2, "2×"]], setSpeed)}
            <p>
              {walk.steps.length} steps, {Math.round(length)} s
            </p>
            <label>Step text</label>
            {seg<"on" | "off">(captions ? "on" : "off", [["on", "Under the drawing"], ["off", "None"]], (v) => setCaptions(v === "on"))}
          </>
        )
      ) : (
        <>
          <label>Length</label>
          {seg<number>(seconds, [[5, "5 s"], [10, "10 s"], [20, "20 s"]], setSeconds)}
        </>
      )}
      <label>Shape</label>
      {seg<FilmShape>(shape, [["fit", "Drawing"], ["wide", "16:9"], ["tall", "9:16"]], setShape)}
      {shape === "tall" && <p>The drawing stays clear of the Shorts and Reels buttons.</p>}
      {format === "gif" && length >= 20 && <p>A {Math.round(length)} s GIF can be large; MP4 is smaller.</p>}
      {blocked && <p className="bad">{blocked}</p>}
      {busy ? (
        <div className="draw-film-run">
          <progress value={progress} max={1} />
          <span>{Math.round(progress * 100)}%</span>
          <button className="draw-chip" onClick={() => abort.current?.abort()}>
            Cancel
          </button>
        </div>
      ) : (
        <button className="draw-chip on draw-film-go" disabled={!!blocked} onClick={() => void go()}>
          Export {format === "mp4" ? "MP4" : "GIF"}…
        </button>
      )}
      {msg && <p>{msg}</p>}
    </div>
  );
}
