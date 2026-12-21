// Export the drawing as a film (MP4 or GIF) with its flow animation or a
// running request simulation. Frames are drawn one by one off screen at exact
// times, not recorded from the screen: the result is smooth however busy the
// computer is, and holds only the drawing (no panels or toolbars).

import type { DrawEngine } from "./engine";
import type { DrawElement } from "./types";
import { commonBounds } from "./geometry";
import { darken, preloadImages, renderStatic } from "./render";
import { buildGraph, graphProblems, LiveSim, restoreSim } from "./sim";
import { SimPlayer } from "./simplay";
import { buildPalette, GifWriter } from "./gif";
import { writeMp4, type H264Sample } from "./mp4";

export type FilmFormat = "mp4" | "gif";
export type FilmShape = "fit" | "wide" | "tall";
export interface FilmOpts {
  format: FilmFormat;
  content: "flow" | "sim";
  seconds: number;
  shape: FilmShape;
  elements: readonly DrawElement[];
  onProgress?: (share: number) => void;
  signal?: AbortSignal;
}

const FPS = 30;
/** GIF frame time in 1/100 s (GIF has no finer clock). */
const GIF_DELAY = 6;
/** Slow motion of the simulation, as in the panel's loop mode. */
const SIM_SLOW = 40;
/** The simulation is already under way in the first frame (ms). */
const SIM_LEAD = 1500;

/** Why the simulation cannot be filmed; null when it can. */
export function filmSimProblem(eng: DrawEngine, els: readonly DrawElement[]): string | null {
  const s = restoreSim(eng.extra.sim);
  const g = buildGraph(els, s);
  return graphProblems(g)[0] ?? new LiveSim(g, s, 1).problems[0] ?? null;
}
export const hasFlow = (els: readonly DrawElement[]) => els.some((e) => !e.isDeleted && (e.type === "arrow" || e.type === "line") && e.customData?.flow === true);

const CODECS = ["avc1.640028", "avc1.4d0028", "avc1.42e028", "avc1.42001f"];
async function encoderConfig(width: number, height: number): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === "undefined") return null;
  for (const codec of CODECS) {
    const c: VideoEncoderConfig = { codec, width, height, bitrate: 8_000_000, framerate: FPS, avc: { format: "avc" } };
    try {
      if ((await VideoEncoder.isConfigSupported(c)).supported) return c;
    } catch {
      // Unknown to this platform: try the next one.
    }
  }
  return null;
}
export const canMp4 = () => encoderConfig(1920, 1080).then((c) => !!c);

/** Size of the film and where the drawing goes in it (all in output pixels). */
export function filmFrame(b: [number, number, number, number], format: FilmFormat, shape: FilmShape) {
  const long = format === "mp4" ? 1920 : 960;
  const bw = Math.max(1, b[2] - b[0]),
    bh = Math.max(1, b[3] - b[1]);
  const short = (long * 9) / 16;
  const m = long * 0.03;
  const a = (bw + bh * 0.06) / (bh + bw * 0.06);
  let [W, H] = shape === "wide" ? [long, short] : shape === "tall" ? [short, long] : a >= 1 ? [long, long / a] : [long * a, long];
  // H.264 needs even sides; keep very long strips a usable height.
  W = Math.max(160, Math.round(W / 2) * 2);
  H = Math.max(160, Math.round(H / 2) * 2);
  // Tall films keep clear of the Shorts / Reels buttons and titles.
  const safe = shape === "tall" ? [W * 0.065, H * 0.115, W * 0.88, H * 0.703] : [m, m, W - m, H - m];
  const scale = Math.min((safe[2] - safe[0]) / bw, (safe[3] - safe[1]) / bh, long / 480);
  return { W, H, scale, cx: (safe[0] + safe[2]) / 2, cy: (safe[1] + safe[3]) / 2 };
}

/**
 * Let the page breathe between frames. Not a timer: those are slowed to one a
 * second while the window is hidden. One lasting channel: WebKit can drop a
 * throwaway one before its message arrives.
 */
const pump = new MessageChannel();
const waiting: (() => void)[] = [];
pump.port1.onmessage = () => waiting.shift()?.();
const breathe = () =>
  new Promise<void>((r) => {
    waiting.push(r);
    pump.port2.postMessage(0);
  });

export async function renderFilm(eng: DrawEngine, o: FilmOpts): Promise<Uint8Array> {
  const els = o.elements.filter((e) => !e.isDeleted);
  const b = commonBounds(els);
  if (!b) throw new Error("The drawing is empty.");
  const dark = eng.isDark;
  await preloadImages(eng.files, dark);
  const { W, H, scale, cx, cy } = filmFrame(b, o.format, o.shape);
  // The film is a small screen (about 1067 points on its long side) in high resolution.
  const dpr = Math.max(W, H) / 1067;
  const zoom = scale / dpr;
  const vp = { zoom, scrollX: cx / scale - (b[0] + b[2]) / 2, scrollY: cy / scale - (b[1] + b[3]) / 2 };

  const canvas = () => {
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    return c;
  };
  const base = canvas();
  renderStatic({
    canvas: base,
    elements: els,
    vp,
    width: W / dpr,
    height: H / dpr,
    dpr,
    background: eng.app.viewBackgroundColor || "#ffffff",
    gridSize: eng.app.gridSize,
    pattern: eng.pattern(),
    opts: { files: eng.files, onImageLoad: () => {}, reinvert: dark },
  });
  const pic = canvas();
  const ctx = pic.getContext("2d", { willReadFrequently: dark || o.format === "gif" })!;

  /** A fresh run of the film; frames must be asked for in time order. */
  const start = () => {
    let anim: ((c: CanvasRenderingContext2D, now: number) => boolean) | null = null;
    const view = eng.offscreen(els, vp, W / dpr, H / dpr, o.content === "flow" ? o.seconds : 0, (fn) => (anim = fn));
    if (o.content === "sim") {
      const s = restoreSim(eng.extra.sim);
      const sim = new LiveSim(buildGraph(els, s), s, 7);
      if (sim.problems.length) throw new Error(sim.problems[0]);
      sim.loop(1000 / s.rate);
      const player = new SimPlayer(view, sim);
      player.setSlow(SIM_SLOW);
      player.start(0);
    }
    return (ms: number): ImageData | null => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(base, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.save();
      view.paintFlow(ctx, ms);
      ctx.restore();
      ctx.save();
      anim?.(ctx, ms + SIM_LEAD);
      ctx.restore();
      if (!dark && o.format === "mp4") return null;
      const img = ctx.getImageData(0, 0, W, H);
      if (dark) {
        darken(img.data);
        ctx.putImageData(img, 0, 0);
      }
      return img;
    };
  };
  const stop = () => {
    if (o.signal?.aborted) throw new DOMException("Cancelled", "AbortError");
  };

  if (o.format === "gif") {
    const total = Math.round((o.seconds * 100) / GIF_DELAY);
    // Colours come from a few moments across the film.
    const scout = start();
    const palette = buildPalette([0.05, 0.3, 0.55, 0.8].map((k) => new Uint8ClampedArray(scout(k * o.seconds * 1000)!.data)));
    const gif = new GifWriter(W, H, palette, GIF_DELAY);
    const frame = start();
    for (let i = 0; i < total; i++) {
      stop();
      gif.add(frame((i * o.seconds * 1000) / total)!.data);
      o.onProgress?.((i + 1) / total);
      await breathe();
    }
    return gif.finish();
  }

  const config = await encoderConfig(W, H);
  if (!config) throw new Error("This system cannot make MP4 video. Choose GIF instead.");
  const samples: H264Sample[] = [];
  let avcC: Uint8Array | null = null;
  let failed: unknown = null;
  const enc = new VideoEncoder({
    output: (chunk, meta) => {
      const d = meta?.decoderConfig?.description;
      if (d && !avcC) avcC = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice() : new Uint8Array(d as ArrayBuffer).slice();
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ data, key: chunk.type === "key", frame: Math.round((chunk.timestamp * FPS) / 1e6) });
    },
    error: (e) => (failed = e),
  });
  try {
    enc.configure(config);
    const total = Math.round(o.seconds * FPS);
    const frame = start();
    for (let i = 0; i < total; i++) {
      stop();
      if (failed) throw failed;
      frame((i * 1000) / FPS);
      const f = new VideoFrame(pic, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
      enc.encode(f, { keyFrame: i % (FPS * 2) === 0 });
      f.close();
      o.onProgress?.((i + 1) / total);
      do await breathe();
      while (enc.encodeQueueSize > 4 && !failed);
    }
    await enc.flush();
    if (failed) throw failed;
    if (!avcC || !samples.length) throw new Error("The video encoder gave no picture. Choose GIF instead.");
    return writeMp4(samples, avcC, W, H, FPS);
  } finally {
    if (enc.state !== "closed") enc.close();
  }
}
