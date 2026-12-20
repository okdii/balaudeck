// Files and pictures the user attaches to a Drawing AI request: a photo of a
// whiteboard, a screenshot of a diagram, a PDF, or a config/code/text file.
// Images are downscaled and re-encoded (PNG/JPEG, which every vision model
// reads); PDFs go as documents; text files are inlined into the prompt.

import type { AiBlock } from "../ai/types";
import { readFileAsDataURL, readFileAsText } from "./util";

export interface AiAttachment {
  id: string;
  name: string;
  kind: "image" | "pdf" | "text";
  /** data: URL for the chip thumbnail (images only). */
  preview?: string;
  /** Image / PDF block sent to the model. */
  block?: AiBlock;
  /** Inlined text (text files). */
  text?: string;
}

export const MAX_ATTACHMENTS = 6;
/** Vision models downscale anything bigger; sending more only costs tokens. */
const MAX_IMAGE_SIDE = 1568;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_CHARS = 150_000;

export const ATTACH_ACCEPT =
  "image/*,.pdf,.txt,.md,.markdown,.json,.yaml,.yml,.toml,.ini,.conf,.env.example,.xml,.csv,.sql,.mmd,.mermaid,.puml,.plantuml,.tf,.hcl,.dockerfile,.sh,.py,.js,.ts,.tsx,.go,.rs,.java,.rb,.php,.excalidraw,.balaudeck,text/*";

const TEXT_EXT = /\.(txt|md|markdown|json|ya?ml|toml|ini|conf|cfg|env|xml|csv|tsv|sql|mmd|mermaid|puml|plantuml|tf|hcl|dockerfile|sh|bash|zsh|py|js|mjs|cjs|ts|tsx|jsx|go|rs|java|kt|rb|php|cs|c|h|cpp|hpp|swift|log|excalidraw|balaudeck|graphql|proto)$/i;

const isTextFile = (f: File) =>
  f.type.startsWith("text/") || /json|yaml|xml|toml|javascript|typescript|sql/.test(f.type) || TEXT_EXT.test(f.name) || /^(Dockerfile|Makefile|Procfile)$/i.test(f.name);

let seq = 0;
const newId = () => `att-${Date.now().toString(36)}-${++seq}`;
const stripDataUrl = (u: string) => u.slice(u.indexOf(",") + 1);

/** Load any browser-readable image and re-encode it small enough to send. */
async function encodeImage(file: Blob): Promise<{ dataURL: string; mediaType: string }> {
  const src = await readFileAsDataURL(file);
  const img = await new Promise<HTMLImageElement>((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error("Unsupported image"));
    i.src = src;
  });
  const w0 = img.naturalWidth || 1024,
    h0 = img.naturalHeight || 768;
  const s = Math.min(1, MAX_IMAGE_SIDE / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * s)),
    h = Math.max(1, Math.round(h0 * s));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  const photo = file.type === "image/jpeg" || file.type === "image/heic";
  if (photo) {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
  }
  ctx.drawImage(img, 0, 0, w, h);
  let dataURL = canvas.toDataURL(photo ? "image/jpeg" : "image/png", 0.85);
  // Screenshots stay PNG (crisp text) unless that's huge.
  if (!photo && dataURL.length > 2_000_000) {
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    dataURL = canvas.toDataURL("image/jpeg", 0.85);
  }
  return { dataURL, mediaType: dataURL.slice(5, dataURL.indexOf(";")) };
}

/** Turn a picked / pasted / dropped file into an attachment, or throw why not. */
export async function toAttachment(file: File): Promise<AiAttachment> {
  const name = file.name || (file.type.startsWith("image/") ? "pasted image" : "file");
  if (file.type.startsWith("image/")) {
    const { dataURL, mediaType } = await encodeImage(file);
    return { id: newId(), name, kind: "image", preview: dataURL, block: { type: "image", mediaType, data: stripDataUrl(dataURL) } };
  }
  if (file.type === "application/pdf" || /\.pdf$/i.test(name)) {
    if (file.size > MAX_PDF_BYTES) throw new Error(`${name} is over 20 MB`);
    const dataURL = await readFileAsDataURL(file);
    return { id: newId(), name, kind: "pdf", block: { type: "document", mediaType: "application/pdf", data: stripDataUrl(dataURL), name } };
  }
  if (isTextFile(file)) {
    let text = await readFileAsText(file);
    if (text.length > MAX_TEXT_CHARS) text = `${text.slice(0, MAX_TEXT_CHARS)}\n… (truncated)`;
    return { id: newId(), name, kind: "text", text };
  }
  throw new Error(`Can't attach ${name}: use an image, a PDF or a text file`);
}

/** Model input for a request: image/PDF blocks, and the prompt with text files inlined. */
export function attachmentPayload(prompt: string, atts: readonly AiAttachment[]): { blocks: AiBlock[]; text: string } {
  const blocks = atts.flatMap((a) => (a.block ? [a.block] : []));
  const files = atts
    .filter((a) => a.kind === "text")
    .map((a) => `Attached file "${a.name}":\n\`\`\`\n${a.text}\n\`\`\``)
    .join("\n\n");
  const ask =
    prompt ||
    (atts.some((a) => a.kind === "image")
      ? "Recreate the attached picture as an editable diagram."
      : "Draw a diagram of what the attached file describes.");
  return { blocks, text: files ? `${files}\n\n${ask}` : ask };
}
