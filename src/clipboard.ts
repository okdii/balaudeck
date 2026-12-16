import { readImage, readText, writeText } from "@tauri-apps/plugin-clipboard-manager";

/**
 * Write text to the system clipboard. Goes through the Tauri clipboard plugin
 * first: navigator.clipboard is missing or rejects in the iOS WKWebView (and
 * needs a user gesture elsewhere), while the plugin works on every platform.
 * Falls back to the web API (e.g. plain-browser dev). Rejects if both fail.
 */
export async function copyToClipboard(text: string): Promise<void> {
  try {
    await writeText(text);
  } catch (e) {
    if (!navigator.clipboard?.writeText) throw e;
    await navigator.clipboard.writeText(text);
  }
}

/** Read text from the system clipboard (plugin first, web API fallback). */
export async function readClipboard(): Promise<string> {
  try {
    return (await readText()) ?? "";
  } catch (e) {
    if (!navigator.clipboard?.readText) throw e;
    return navigator.clipboard.readText();
  }
}

/**
 * Read an image from the system clipboard as a PNG blob (desktop only), or
 * null when the clipboard holds no image. Goes through the Tauri plugin: in
 * WKWebView a paste into a non-editable element never reaches the page.
 */
export async function readClipboardImage(): Promise<Blob | null> {
  let img;
  try {
    img = await readImage();
  } catch {
    return null; // no image on the clipboard, or not supported (mobile/browser)
  }
  try {
    const { width, height } = await img.size();
    if (!width || !height) return null;
    const rgba = await img.rgba();
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    return await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
  } finally {
    void img.close?.();
  }
}
