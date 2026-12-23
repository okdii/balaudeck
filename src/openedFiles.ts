// Which drawing a file opened from Finder became, so opening the same file
// again goes back to it instead of adding a copy. Kept on this device only.

const KEY = "balaudeck.openedFiles";
const KEEP = 100;
type Entry = { path: string; sum: string; id: string };

const load = (): Entry[] => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
/** Length and a 32-bit FNV-1a hash: enough to notice that a file changed. */
function sum(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}-${(h >>> 0).toString(16)}`;
}

export const openedBefore = (path: string, text: string): string | undefined => load().find((e) => e.path === path && e.sum === sum(text))?.id;

export function rememberOpened(path: string, text: string, id: string) {
  try {
    localStorage.setItem(KEY, JSON.stringify([{ path, sum: sum(text), id }, ...load().filter((e) => e.path !== path)].slice(0, KEEP)));
  } catch {
    /* storage full: the next open makes a copy */
  }
}
