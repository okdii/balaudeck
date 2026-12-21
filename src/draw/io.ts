// Files in and out: .balaudeck / .excalidraw open/save, PNG/SVG export, image insert.
//
// A .balaudeck file is the same JSON as .excalidraw (type "excalidraw", so it
// still opens on excalidraw.com once renamed) — it's BalauDeck's own document:
// isometric icons, simulation settings and story steps all round-trip with it.

import type { DrawElement, SceneDoc } from "./types";
import { restoreDoc } from "./scene";
import { canvasToPng, exportCanvas, exportSvg, preloadImages } from "./render";
import { fileIdOf, readFileAsDataURL, readFileAsText } from "./util";
import { saveBytes, saveText } from "../saveFile";

/** Let the user pick a file with a plain <input type=file> (works on every platform). */
export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";
    let done = false;
    input.onchange = () => {
      done = true;
      resolve(input.files?.[0] ?? null);
      input.remove();
    };
    // No "cancel" event everywhere: resolve null when focus returns without a pick.
    window.addEventListener(
      "focus",
      () =>
        setTimeout(() => {
          if (!done) {
            resolve(null);
            input.remove();
          }
        }, 800),
      { once: true },
    );
    document.body.appendChild(input);
    input.click();
  });
}

export const SCENE_ACCEPT = ".balaudeck,.excalidraw,.json,application/json";

export const isSceneFile = (f: File) => /\.(balaudeck|excalidraw|json)$/i.test(f.name) || f.type === "application/vnd.excalidraw+json";

export async function readSceneFile(f: File): Promise<SceneDoc> {
  const text = await readFileAsText(f);
  const raw = JSON.parse(text);
  if (raw?.type !== "excalidraw") throw new Error("Not a BalauDeck or Excalidraw drawing");
  return restoreDoc(raw);
}

const safeName = (name: string) => (name.trim() || "drawing").replace(/[\\/:*?"<>|]+/g, "-");

export type SceneFormat = "balaudeck" | "excalidraw";

export async function saveSceneFile(doc: SceneDoc, name: string, format: SceneFormat = "balaudeck") {
  const label = format === "balaudeck" ? "BalauDeck drawing" : "Excalidraw";
  return saveText(
    { defaultPath: `${safeName(name)}.${format}`, filters: [{ name: label, extensions: [format] }] },
    JSON.stringify(doc, null, 2),
  );
}

export interface ExportChoice {
  background: boolean;
  dark: boolean;
  scale: number;
  /** Only the selection (when there is one). */
  elements: readonly DrawElement[];
}

/** The canvas pattern exports draw behind the drawing (not the plain snap grid). */
const patternOf = (doc: SceneDoc) => ({
  pattern: doc.appState.gridSize && doc.appState.gridType ? doc.appState.gridType : ("none" as const),
  gridSize: doc.appState.gridSize,
});

export async function exportPng(doc: SceneDoc, name: string, c: ExportChoice) {
  await preloadImages(doc.files, c.dark);
  const canvas = exportCanvas(c.elements, {
    files: doc.files,
    background: c.background ? doc.appState.viewBackgroundColor : null,
    scale: c.scale,
    dark: c.dark,
    ...patternOf(doc),
  });
  const bytes = await canvasToPng(canvas);
  return saveBytes({ defaultPath: `${safeName(name)}.png`, filters: [{ name: "PNG", extensions: ["png"] }] }, bytes);
}

export async function exportSvgFile(doc: SceneDoc, name: string, c: ExportChoice) {
  const svg = exportSvg(c.elements, {
    files: doc.files,
    background: c.background ? doc.appState.viewBackgroundColor : null,
    dark: c.dark,
    ...patternOf(doc),
  });
  return saveText({ defaultPath: `${safeName(name)}.svg`, filters: [{ name: "SVG", extensions: ["svg"] }] }, svg);
}

/** Save a finished video or GIF (see film.ts). */
export const saveFilm = (bytes: Uint8Array, name: string, format: "mp4" | "gif") =>
  saveBytes({ defaultPath: `${safeName(name)}.${format}`, filters: [{ name: format === "mp4" ? "MP4 video" : "GIF", extensions: [format] }] }, bytes);

const MAX_IMAGE_SIDE = 2048;

/**
 * Prepare an image for the scene: downscale to MAX_IMAGE_SIDE and re-encode
 * (WebP where the platform can, else JPEG for photos / PNG for transparency),
 * so a pasted screenshot doesn't bloat the synced profile store.
 */
export async function prepareImage(file: Blob): Promise<{ id: string; dataURL: string; mimeType: string; width: number; height: number }> {
  const src = await readFileAsDataURL(file);
  const img = await new Promise<HTMLImageElement>((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error("Unsupported image"));
    i.src = src;
  });
  let { naturalWidth: w, naturalHeight: h } = img;
  let dataURL = src;
  let mimeType = file.type || "image/png";
  const isSvg = mimeType === "image/svg+xml";
  if (!isSvg && (Math.max(w, h) > MAX_IMAGE_SIDE || file.size > 600_000)) {
    const s = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
    const cw = Math.round(w * s),
      ch = Math.round(h * s);
    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    canvas.getContext("2d")!.drawImage(img, 0, 0, cw, ch);
    const webp = canvas.toDataURL("image/webp", 0.85);
    if (webp.startsWith("data:image/webp")) {
      dataURL = webp;
      mimeType = "image/webp";
    } else {
      const opaque = mimeType === "image/jpeg";
      dataURL = canvas.toDataURL(opaque ? "image/jpeg" : "image/png", 0.85);
      mimeType = opaque ? "image/jpeg" : "image/png";
    }
    w = cw;
    h = ch;
  }
  return { id: await fileIdOf(dataURL), dataURL, mimeType, width: w, height: h };
}

/** Approximate stored size of a scene in bytes (for the "large drawing" hint). */
export const sceneSize = (doc: SceneDoc) => JSON.stringify(doc).length;
