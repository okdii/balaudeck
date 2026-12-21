// "Export video / GIF" panel: what to film, how long, which shape.

import { useEffect, useRef, useState } from "react";
import type { DrawElement } from "./types";
import type { DrawEngine } from "./engine";
import { canMp4, filmSimProblem, hasFlow, renderFilm, type FilmFormat, type FilmShape } from "./film";
import { saveFilm } from "./io";

interface Props {
  eng: DrawEngine;
  name: string;
  elements: readonly DrawElement[];
  selection: boolean;
  /** Start with the simulation chosen (its panel is open). */
  preferSim: boolean;
  onClose: () => void;
}

export function FilmPanel({ eng, name, elements, selection, preferSim, onClose }: Props) {
  const flow = hasFlow(elements);
  const simProblem = filmSimProblem(eng, elements);
  const [format, setFormat] = useState<FilmFormat>("mp4");
  const [mp4, setMp4] = useState(true);
  const [picked, setPicked] = useState<"flow" | "sim" | null>(null);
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

  const content = picked ?? (!simProblem && (preferSim || !flow) ? "sim" : "flow");
  const blocked = content === "sim" ? simProblem : flow ? null : "No arrow is animated. Select an arrow and turn on Flow, or choose Simulation.";

  const go = async () => {
    const ac = new AbortController();
    abort.current = ac;
    setMsg("");
    setProgress(0);
    try {
      const bytes = await renderFilm(eng, { format, content, seconds, shape, elements, signal: ac.signal, onProgress: setProgress });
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
      {seg<"flow" | "sim">(content, [["flow", "Arrow flow"], ["sim", "Simulation"]], setPicked)}
      <label>Length</label>
      {seg<number>(seconds, [[5, "5 s"], [10, "10 s"], [20, "20 s"]], setSeconds)}
      <label>Shape</label>
      {seg<FilmShape>(shape, [["fit", "Drawing"], ["wide", "16:9"], ["tall", "9:16"]], setShape)}
      {shape === "tall" && <p>The drawing stays clear of the Shorts and Reels buttons.</p>}
      {format === "gif" && seconds === 20 && <p>A 20 s GIF can be large; MP4 is smaller.</p>}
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
