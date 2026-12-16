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
export function scancodeFor(e: KeyboardEvent): number | undefined {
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
  return e.code ? SCANCODES[e.code] : undefined;
}
