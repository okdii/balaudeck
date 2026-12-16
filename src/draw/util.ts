export const randomInteger = () => Math.floor(Math.random() * 2 ** 31);

export function randomId(): string {
  const a = new Uint8Array(15);
  crypto.getRandomValues(a);
  const abc = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-";
  let s = "";
  for (const b of a) s += abc[b & 63];
  return s;
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export type Point = [number, number];

export function rotatePoint(px: number, py: number, cx: number, cy: number, angle: number): Point {
  if (!angle) return [px, py];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = px - cx;
  const dy = py - cy;
  return [cx + dx * c - dy * s, cy + dx * s + dy * c];
}

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Snap an angle to 15° steps (Shift while drawing lines/rotating). */
export const snapAngle = (a: number) => Math.round(a / (Math.PI / 12)) * (Math.PI / 12);

export function readFileAsDataURL(file: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(file);
  });
}

export function readFileAsText(file: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsText(file);
  });
}

/** SHA-1 of a data URL, hex: stable file ids so the same image is stored once. */
export async function fileIdOf(dataURL: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(dataURL));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
