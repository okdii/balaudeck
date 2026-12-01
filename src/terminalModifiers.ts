/** Sticky on-screen modifiers for touch keyboards (no physical Ctrl/Alt): tap
 *  Ctrl or Alt on the keybar, then the next key typed is combined with it. */
export interface Mods {
  ctrl: boolean;
  alt: boolean;
}

/** Ctrl+<key> as the terminal sends it: letters → 0x01–0x1A, plus the usual
 *  punctuation (Ctrl+[ = Esc, Ctrl+Space = NUL, Ctrl+? = DEL). Null when the
 *  key has no control form (it is then sent unchanged). */
export function ctrlChar(ch: string): string | null {
  if (ch.length !== 1) return null;
  const c = ch.toLowerCase();
  if (c >= "a" && c <= "z") return String.fromCharCode(c.charCodeAt(0) - 96);
  const map: Record<string, number> = { " ": 0, "@": 0, "2": 0, "[": 27, "3": 27, "\\": 28, "4": 28, "]": 29, "5": 29, "^": 30, "6": 30, "_": 31, "-": 31, "7": 31, "?": 127, "8": 127 };
  return c in map ? String.fromCharCode(map[c]) : null;
}

/** Apply armed modifiers to one chunk of typed input. Only a single typed
 *  character takes Ctrl; Alt prefixes ESC (meta) to whatever was sent. */
export function applyMods(data: string, mods: Mods): string {
  let out = data;
  if (mods.ctrl) out = ctrlChar(out) ?? out;
  if (mods.alt) out = "\x1b" + out;
  return out;
}
