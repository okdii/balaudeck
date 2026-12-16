// Excalidraw's numeric font families → CSS stacks. Bundled .woff2 files in
// src/assets/fonts/ (named after the family, e.g. Excalifont.woff2) are
// registered at load; without them the stacks fall back to system fonts, so
// drawings always render, offline and inside the App Store sandbox.

const HAND = `"Segoe Print", "Bradley Hand", "Chalkboard SE", "Comic Sans MS", cursive`;

export const FONT_FAMILIES: Record<number, { name: string; css: string }> = {
  1: { name: "Virgil", css: `Virgil, Excalifont, ${HAND}` },
  2: { name: "Helvetica", css: `Helvetica, Arial, sans-serif` },
  3: { name: "Cascadia", css: `Cascadia, "Cascadia Code", Menlo, Consolas, monospace` },
  4: { name: "Assistant", css: `Assistant, system-ui, sans-serif` },
  5: { name: "Excalifont", css: `Excalifont, Virgil, ${HAND}` },
  6: { name: "Nunito", css: `Nunito, system-ui, -apple-system, "Segoe UI", sans-serif` },
  7: { name: "Lilita One", css: `"Lilita One", Impact, sans-serif` },
  8: { name: "Comic Shanns", css: `"Comic Shanns", "Comic Sans MS", Menlo, monospace` },
};

/** The three families offered in the style panel (hand-drawn, normal, code). */
export const PICKER_FONTS: { id: number; label: string }[] = [
  { id: 5, label: "Hand-drawn" },
  { id: 6, label: "Normal" },
  { id: 8, label: "Code" },
];

export const DEFAULT_FONT_FAMILY = 5;
export const DEFAULT_LINE_HEIGHT = 1.25;

export function fontCss(family: number): string {
  return (FONT_FAMILIES[family] ?? FONT_FAMILIES[DEFAULT_FONT_FAMILY]).css;
}

export function fontString(size: number, family: number): string {
  return `${size}px ${fontCss(family)}`;
}

const bundled = import.meta.glob("../assets/fonts/*.woff2", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

let loading: Promise<void> | null = null;

/** Register the bundled fonts once; resolves when they're usable. */
export function loadFonts(): Promise<void> {
  if (loading) return loading;
  const faces = Object.entries(bundled).map(([path, url]) => {
    const family = path.split("/").pop()!.replace(/\.woff2$/, "");
    const face = new FontFace(family, `url(${url}) format("woff2")`, { display: "swap" });
    document.fonts.add(face);
    return face.load().catch(() => undefined);
  });
  loading = Promise.all(faces).then(() => undefined);
  return loading;
}

let measureCtx: CanvasRenderingContext2D | null = null;

export function measureLine(text: string, font: string): number {
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d")!;
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

/** Width/height of (already wrapped) multi-line text. */
export function measureText(text: string, size: number, family: number, lineHeight: number) {
  const font = fontString(size, family);
  const lines = text.split("\n");
  const width = Math.max(0, ...lines.map((l) => measureLine(l, font)));
  return { width, height: lines.length * size * lineHeight };
}

/** Word-wrap `text` to `maxWidth` (container labels). Long words break by character. */
export function wrapText(text: string, size: number, family: number, maxWidth: number): string {
  if (maxWidth <= 0) return text;
  const font = fontString(size, family);
  const out: string[] = [];
  for (const para of text.split("\n")) {
    const words = para.split(/(\s+)/);
    let line = "";
    for (const w of words) {
      const next = line + w;
      if (measureLine(next, font) <= maxWidth || !line.trim()) {
        if (measureLine(next, font) > maxWidth && !line.trim()) {
          // A single word wider than the box: break it by character.
          let chunk = "";
          for (const ch of w) {
            if (measureLine(chunk + ch, font) > maxWidth && chunk) {
              out.push(chunk);
              chunk = ch;
            } else chunk += ch;
          }
          line = chunk;
        } else line = next;
      } else {
        out.push(line.trimEnd());
        line = w.trimStart();
      }
    }
    out.push(line.trimEnd());
  }
  return out.join("\n");
}
