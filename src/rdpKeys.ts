// Keyboard mapping for Remote Desktop panes: DOM `KeyboardEvent.code` (the
// physical key, independent of the local layout) → PC/AT set-1 scancode, the
// unit RDP sends. Extended keys carry the 0xE0 prefix in the high byte. The
// remote computer applies its own keyboard layout, as with mstsc.

export const SCANCODES: Record<string, number> = {
  Escape: 0x01,
  Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06,
  Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
  Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f,
  KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15,
  KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a, BracketRight: 0x1b,
  Enter: 0x1c, ControlLeft: 0x1d,
  KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23,
  KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29,
  ShiftLeft: 0x2a, Backslash: 0x2b,
  KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32,
  Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36, NumpadMultiply: 0x37,
  AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a,
  F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44,
  NumLock: 0x45, ScrollLock: 0x46,
  Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a,
  Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e,
  Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51, Numpad0: 0x52, NumpadDecimal: 0x53,
  IntlBackslash: 0x56, F11: 0x57, F12: 0x58,
  F13: 0x64, F14: 0x65, F15: 0x66, F16: 0x67, F17: 0x68, F18: 0x69, F19: 0x6a, F20: 0x6b,
  F21: 0x6c, F22: 0x6d, F23: 0x6e, F24: 0x76,
  IntlRo: 0x73, IntlYen: 0x7d, KanaMode: 0x70, Convert: 0x79, NonConvert: 0x7b,
  NumpadEqual: 0x59, NumpadComma: 0x7e,
  // Extended (E0-prefixed)
  NumpadEnter: 0xe01c, ControlRight: 0xe01d, NumpadDivide: 0xe035, PrintScreen: 0xe037,
  AltRight: 0xe038, Home: 0xe047, ArrowUp: 0xe048, PageUp: 0xe049, ArrowLeft: 0xe04b,
  ArrowRight: 0xe04d, End: 0xe04f, ArrowDown: 0xe050, PageDown: 0xe051, Insert: 0xe052,
  Delete: 0xe053, MetaLeft: 0xe05b, MetaRight: 0xe05c, OSLeft: 0xe05b, OSRight: 0xe05c,
  ContextMenu: 0xe05d, Power: 0xe05e, Sleep: 0xe05f, WakeUp: 0xe063,
  BrowserSearch: 0xe065, BrowserFavorites: 0xe066, BrowserRefresh: 0xe067, BrowserStop: 0xe068,
  BrowserForward: 0xe069, BrowserBack: 0xe06a, LaunchApp1: 0xe06b, LaunchMail: 0xe06c,
  MediaSelect: 0xe06d, MediaTrackNext: 0xe019, MediaTrackPrevious: 0xe010, MediaStop: 0xe024,
  MediaPlayPause: 0xe022, AudioVolumeMute: 0xe020, AudioVolumeDown: 0xe02e, AudioVolumeUp: 0xe030,
  Pause: 0xe11d,
};

export const SC = {
  ctrl: 0x1d,
  alt: 0x38,
  shift: 0x2a,
  win: 0xe05b,
  del: 0xe053,
  esc: 0x01,
  tab: 0x0f,
  enter: 0x1c,
  backspace: 0x0e,
  up: 0xe048,
  down: 0xe050,
  left: 0xe04b,
  right: 0xe04d,
  home: 0xe047,
  end: 0xe04f,
  pgup: 0xe049,
  pgdn: 0xe051,
  f: (n: number) => (n <= 10 ? 0x3a + n : n === 11 ? 0x57 : 0x58),
} as const;

/** Scancode for a DOM key event, or undefined for keys with no physical code
 *  (soft keyboards / IME), which are sent as Unicode characters instead. */
export function scancodeFor(e: KeyLike): number | undefined {
  // Synthetic keystrokes (password-manager auto-type, remote-control tools) post
  // macOS virtual key 0 — which the browser reports as "KeyA" — with the real
  // character in `key`. Send those as Unicode so they don't all arrive as "a".
  if (
    e.code === "KeyA" &&
    e.key.length === 1 &&
    e.key.toLowerCase() !== "a" &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.metaKey
  )
    return undefined;
  return e.code ? SCANCODES[isoSwap(e.code)] : undefined;
}

/** The parts of a KeyboardEvent this file reads. */
export type KeyLike = Pick<
  KeyboardEvent,
  "code" | "key" | "ctrlKey" | "altKey" | "metaKey" | "repeat" | "isComposing" | "keyCode" | "getModifierState"
>;

// macOS reports the key left of 1 and the key beside the left Shift swapped on
// ISO (European) keyboards; other systems report them right.
let isoMac = false;
export function setIsoMac(on: boolean) {
  isoMac = on;
}
function isoSwap(code: string): string {
  if (!isoMac) return code;
  return code === "Backquote" ? "IntlBackslash" : code === "IntlBackslash" ? "Backquote" : code;
}

/** "scancode": send key positions, the remote layout decides what they type.
 *  "unicode": send the characters this keyboard types, whatever the remote layout. */
export type KeyboardMode = "scancode" | "unicode";

/** Shorter names, for the pane's toolbar. */
export const KEYBOARD_SHORT: Record<KeyboardMode, string> = { scancode: "Keys: positions", unicode: "Keys: characters" };

export const KEYBOARD_MODES: [KeyboardMode, string][] = [
  ["scancode", "Key positions (scancode)"],
  ["unicode", "Characters (Unicode)"],
];

/** RDP sends positions unless told otherwise; VNC is built around characters. */
export function keyboardMode(proto: "rdp" | "vnc", saved?: string | null): KeyboardMode {
  if (saved === "scancode" || saved === "unicode") return saved;
  return proto === "vnc" ? "unicode" : "scancode";
}

/** Windows layouts the RDP session can be asked to use: id, name, letter order. */
export const RDP_LAYOUTS: [string, string, ("qwertz" | "azerty")?][] = [
  ["0813", "Belgian (Dutch)", "azerty"],
  ["080c", "Belgian (French)", "azerty"],
  ["0416", "Brazilian Portuguese (ABNT)"],
  ["1009", "Canadian French"],
  ["0405", "Czech", "qwertz"],
  ["0406", "Danish"],
  ["0409", "English (US)"],
  ["0809", "English (UK)"],
  ["040b", "Finnish"],
  ["040c", "French", "azerty"],
  ["0407", "German", "qwertz"],
  ["040e", "Hungarian", "qwertz"],
  ["0410", "Italian"],
  ["0411", "Japanese"],
  ["0412", "Korean"],
  ["080a", "Latin American"],
  ["0414", "Norwegian"],
  ["0415", "Polish (Programmers)"],
  ["0816", "Portuguese"],
  ["0419", "Russian"],
  ["040a", "Spanish"],
  ["041d", "Swedish"],
  ["100c", "Swiss French", "qwertz"],
  ["0807", "Swiss German", "qwertz"],
  ["041f", "Turkish Q"],
];

const SWAPS: Record<string, Record<string, string>> = {
  qwertz: { y: "KeyZ", z: "KeyY" },
  azerty: { a: "KeyQ", q: "KeyA", z: "KeyW", w: "KeyZ", m: "Semicolon" },
};
const US_PUNCT: Record<string, string> = {
  "-": "Minus", _: "Minus", "=": "Equal", "+": "Equal", "[": "BracketLeft", "]": "BracketRight",
  ";": "Semicolon", "'": "Quote", "`": "Backquote", "\\": "Backslash", ",": "Comma", ".": "Period", "/": "Slash",
};

/** Position to press on the remote for a shortcut's key: a letter goes where the
 *  remote layout has it, so Ctrl+A stays Ctrl+A between AZERTY and QWERTY. */
export function shortcutCode(e: KeyLike, layout?: string | null): number | undefined {
  const ch = e.key.length === 1 ? e.key.toLowerCase() : "";
  if (/^[a-z]$/.test(ch)) {
    const order = RDP_LAYOUTS.find(([id]) => id === layout)?.[2];
    return SCANCODES[(order && SWAPS[order][ch]) || `Key${ch.toUpperCase()}`];
  }
  if (!/^(Digit|Numpad)/.test(e.code) && US_PUNCT[ch] && !layout) return SCANCODES[US_PUNCT[ch]];
  return scancodeFor(e);
}

type Ev =
  | { t: "key"; code: number; down: boolean; k?: string }
  | { t: "uni"; ch: string; down: boolean };

const HELD_BACK = new Set(["ControlLeft", "ControlRight", "AltLeft", "AltRight"]);

/** Turns key events into "characters" mode input.
 *
 *  Ctrl and Alt are held back until the next key shows what they are for:
 *  Option+5 on a French Mac or AltGr+8 on a German PC only selects a character
 *  ("{", "["), and a remote that also saw Alt go down would take it as a
 *  shortcut. For a real shortcut, a named key or a click they are sent first. */
export class CharacterKeys {
  private waiting = new Map<string, number>();
  private sent = new Map<string, number>();
  private typed = new Set<string>();
  private down = new Map<string, { code: number; k: string }>();

  constructor(private mac: boolean) {}

  reset() {
    this.waiting.clear();
    this.sent.clear();
    this.typed.clear();
    this.down.clear();
  }

  /** Press the modifiers held back so far (before a click, wheel or shortcut). */
  modifiers(): Ev[] {
    const out: Ev[] = [];
    for (const [c, code] of this.waiting) {
      out.push({ t: "key", code, down: true });
      this.sent.set(c, code);
    }
    this.waiting.clear();
    return out;
  }

  /** Let go of modifiers that only select a character; they stay held here. */
  private lift(): Ev[] {
    const out: Ev[] = [];
    for (const [c, code] of this.sent) {
      out.push({ t: "key", code, down: false });
      this.waiting.set(c, code);
    }
    this.sent.clear();
    for (const c of this.waiting.keys()) this.typed.add(c);
    return out;
  }

  /** The key starts or continues a composition (dead key, input method). */
  static composing(e: KeyLike): boolean {
    return e.isComposing || e.keyCode === 229 || e.key === "Dead" || e.key === "Process";
  }

  /** Before a composition: modifiers that only selected the dead key go up. */
  compose(): Ev[] {
    return this.lift();
  }

  /** `map`: the scancode after the pane's own remapping (⌘ as Ctrl).
   *  Composition keys don't come here: leave those to the browser, the finished
   *  text arrives through the text field. */
  press(e: KeyLike, map: (code: number | undefined) => number | undefined, layout?: string | null): Ev[] {
    if (HELD_BACK.has(e.code)) {
      const code = map(scancodeFor(e));
      if (code !== undefined && !this.sent.has(e.code) && !this.waiting.has(e.code)) this.waiting.set(e.code, code);
      return [];
    }
    const printable = [...e.key].length === 1;
    if (printable && this.isText(e)) {
      const up = this.lift();
      // Space is in the same place everywhere, and apps expect the real key
      // (buttons, checkboxes, media players).
      if (e.key === " ") return [...up, { t: "key", code: 0x39, down: true, k: " " }, { t: "key", code: 0x39, down: false, k: " " }];
      return [...up, { t: "uni", ch: e.key, down: true }];
    }
    const code = map(printable ? shortcutCode(e, layout) : scancodeFor(e));
    if (code === undefined) return [];
    const before = this.modifiers();
    this.down.set(e.code, { code, k: e.key });
    return [...before, { t: "key", code, down: true, k: e.key }];
  }

  release(e: KeyLike, map: (code: number | undefined) => number | undefined): Ev[] {
    if (HELD_BACK.has(e.code)) {
      const waiting = this.waiting.get(e.code);
      const sent = this.sent.get(e.code);
      const typed = this.typed.delete(e.code);
      this.waiting.delete(e.code);
      this.sent.delete(e.code);
      if (sent !== undefined) return [{ t: "key", code: sent, down: false }];
      // Pressed and released on its own (Alt opens a menu bar).
      if (waiting !== undefined && !typed)
        return [{ t: "key", code: waiting, down: true }, { t: "key", code: waiting, down: false }];
      return [];
    }
    const held = this.down.get(e.code);
    this.down.delete(e.code);
    const out: Ev[] = held ? [{ t: "key", code: held.code, down: false, k: held.k }] : [];
    if (e.code === "MetaLeft" || e.code === "MetaRight") {
      // macOS sends no key-up for keys released while ⌘ is held.
      for (const [c, h] of this.down) {
        if (!/^(Shift|Meta)/.test(c)) {
          out.unshift({ t: "key", code: h.code, down: false, k: h.k });
          this.down.delete(c);
        }
      }
    }
    if (!held && /^(Shift|Meta)/.test(e.code)) {
      const code = map(scancodeFor(e));
      if (code !== undefined) out.push({ t: "key", code, down: false, k: e.key });
    }
    return out;
  }

  private isText(e: KeyLike): boolean {
    if (e.metaKey) return false;
    if (this.mac) return !e.ctrlKey;
    if (e.getModifierState("AltGraph")) return true;
    // Some systems report AltGr as Ctrl+Alt; a plain letter or digit is a shortcut then.
    if (e.ctrlKey && e.altKey) return !/^[a-z0-9 ]$/i.test(e.key);
    return !e.ctrlKey && !e.altKey;
  }
}
