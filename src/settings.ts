// App-wide user settings — theme, accent, and terminal look. Persisted per
// device in localStorage (like the other `balaudeck.*` prefs). A tiny store +
// subscribe (mirrors broadcast.ts) so live terminals and the app chrome react
// without a restart.

import { isSupporter, onSupporterChange } from "./supporter";

export type ThemeMode = "system" | "light" | "dark";
export type Accent =
  | "teal" | "blue" | "purple" | "green" | "orange" | "pink"
  // Supporter extras (cosmetic, see supporter.ts).
  | "gold" | "ruby" | "indigo" | "graphite";
export type TermScheme =
  | "default"
  | "solarized"
  | "dracula"
  | "nord"
  | "onelight"
  | "monokai"
  // Supporter extras.
  | "balaugold"
  | "midnight"
  | "gruvbox"
  | "tokyonight"
  | "catppuccin";

/** App icon choice (supporter perk; see src-tauri/src/appicon.rs). */
export type AppIconId = "default" | "gold" | "midnight" | "light" | "mono";

/** Which on-screen sections privacy mode blurs. Both the master on/off
 *  (`privacyOn`) and which sections to hide persist across restarts. */
export interface PrivacySections {
  folders: boolean;
  names: boolean;
  endpoints: boolean;
  data: boolean;
}

export type AiProvider = "anthropic" | "openai" | "ollama";

/** A saved terminal command. `{{name}}` placeholders are asked for on use. */
export interface Snippet {
  id: string;
  name: string;
  command: string;
  /** Press Enter after sending (otherwise it's left at the prompt to edit). */
  run: boolean;
}

/** Non-secret AI-assistant config. The API key lives in the OS keychain (see
 *  `api.aiKeySave`), never here. */
export interface AiSettings {
  /** Master on/off — when off, no AI toggle appears in panels. */
  enabled: boolean;
  provider: AiProvider;
  /** Model id (Anthropic: a picker; OpenAI/Ollama: free-text or discovered). */
  model: string;
  /** OpenAI-compatible base URL (OpenAI provider only). */
  openaiBaseUrl: string;
  /** Local Ollama OpenAI-compatible base URL (Ollama provider only). */
  ollamaBaseUrl: string;
  /** Auto-run commands the classifier deems read-only; writes always ask. */
  autoRunReadOnly: boolean;
}

/** Claude model setting that follows Anthropic's newest model automatically
 * (resolved by the backend from /v1/models on each request). */
export const AI_ANTHROPIC_AUTO = "auto";

/** Offline fallback for the picker when the model list can't be fetched. */
export const AI_ANTHROPIC_MODELS: { id: string; label: string }[] = [
  { id: "claude-opus-4-8", label: "Claude Opus 4.8 — most capable" },
  { id: "claude-sonnet-5", label: "Claude Sonnet 5 — balanced" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5 — fast & cheap" },
];

/** Sensible default model when switching provider. */
export function defaultModelFor(p: AiProvider): string {
  if (p === "anthropic") return AI_ANTHROPIC_AUTO;
  if (p === "ollama") return "llama3.1";
  return "gpt-4o";
}

export const PRIVACY_SECTIONS: { id: keyof PrivacySections; label: string; hint: string }[] = [
  { id: "folders", label: "Folder names", hint: "Group names in the sidebar" },
  { id: "names", label: "Connection names", hint: "Connection labels, tab + pane titles, note titles" },
  { id: "endpoints", label: "Host, IP & user", hint: "user@host:port and live session endpoints" },
  { id: "data", label: "Data & content", hint: "Terminal, files, query results, keys/values, notes" },
];

export interface Settings {
  theme: ThemeMode;
  accent: Accent;
  /** 0 = Auto (responsive default); otherwise a fixed px size in [10, 20]. */
  termFontSize: number;
  termScheme: TermScheme;
  /** App icon (supporters). Desktop re-applies it on launch; iOS/Android
   *  remember it themselves. */
  appIcon: AppIconId;
  /** Terminal font family (an installed font's name). Empty = the built-in
   *  monospace stack. A Nerd Font here is what makes powerlevel10k / agnoster
   *  prompt glyphs render instead of boxes. */
  termFont: string;
  /** Privacy-mode master toggle. Persisted so it survives a restart. */
  privacyOn: boolean;
  privacy: PrivacySections;
  /** Glob patterns whose matching text is blurred anywhere it appears as a label
   *  (independent of the section toggles). `*` matches one word/number segment,
   *  e.g. `*.*.*.*` blurs IPv4 addresses. */
  privacyPatterns: string[];
  /** Require a biometric / device-credential unlock on mobile launch. Opt-in
   *  (off by default) so a device whose biometric prompt misbehaves can never
   *  trap the user on the lock screen. Desktop ignores this. */
  appLock: boolean;
  /** Desktop direct-download builds only: silently check GitHub for a newer
   *  release on launch and surface an "Update" pill (never auto-installs — the
   *  user clicks to download). On by default; store builds ignore this. */
  autoUpdate: boolean;
  /** Which shell new Local terminals open (a path from `list_shells`). Empty =
   *  Auto, i.e. let the backend pick ($SHELL on Unix, PowerShell on Windows). */
  localShell: string;
  /** Default tmux session name for SSH connections that leave their own name
   *  blank. Empty = the built-in "balaudeck". Worth setting to something unique
   *  (e.g. your username): teammates hitting the SAME server would otherwise all
   *  default to "balaudeck" and attach to each other's session. A connection's
   *  own tmux session name always wins over this. */
  tmuxSession: string;
  /** Terminal: copy a mouse selection to the clipboard the moment it's made
   *  (X11 / iTerm "copy on select"). On by default — it's what most users mean
   *  by "copying is hard". Paste is always ⌘V / Ctrl+Shift+V or the right-click
   *  menu; this only governs the auto-copy. */
  copyOnSelect: boolean;
  /** SSH: ask before trusting a host key we've never seen (shows the
   *  fingerprint). Off = classic trust-on-first-use, pinned silently. A
   *  CHANGED key is always refused regardless. */
  askNewHosts: boolean;
  /** Built-in AI assistant config (non-secret; the key lives in the keychain). */
  ai: AiSettings;
  /** Desktop: lock after this many idle minutes (0 = off). Unlock with
   *  Touch ID / login password (macOS) or the BalauDeck PIN. */
  idleLockMinutes: number;
  /** Terminal snippets (pane header → Snippets). */
  snippets: Snippet[];
}

const KEY = "balaudeck.settings";

const DEFAULTS: Settings = {
  theme: "system",
  accent: "teal",
  termFontSize: 0,
  termScheme: "default",
  appIcon: "default",
  termFont: "",
  privacyOn: false,
  privacy: { folders: true, names: true, endpoints: true, data: true },
  privacyPatterns: [],
  appLock: false,
  autoUpdate: true,
  localShell: "",
  tmuxSession: "",
  copyOnSelect: true,
  askNewHosts: false,
  ai: {
    enabled: false,
    provider: "anthropic",
    model: AI_ANTHROPIC_AUTO,
    openaiBaseUrl: "https://api.openai.com/v1",
    ollamaBaseUrl: "http://localhost:11434/v1",
    autoRunReadOnly: true,
  },
  idleLockMinutes: 0,
  snippets: [],
};

/** The built-in tmux session name, used when nothing overrides it. */
export const TMUX_SESSION_FALLBACK = "balaudeck";

/** Effective default tmux session name: the Settings override, else the
 *  built-in. Shown as the placeholder on the per-connection field, which still
 *  wins when the user fills it in. */
export function defaultTmuxSession(s: Settings = current): string {
  return s.tmuxSession.trim() || TMUX_SESSION_FALLBACK;
}

/** Keep a tmux session name to what the backend accepts (it filters to
 *  [A-Za-z0-9_-]), so what the user types is what they actually get. */
export function sanitizeTmuxSession(v: string): string {
  return v.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
}

export const ACCENTS: { id: Accent; label: string; swatch: string; supporter?: boolean }[] = [
  { id: "teal", label: "Teal", swatch: "#14a596" },
  { id: "blue", label: "Blue", swatch: "#2f6fed" },
  { id: "purple", label: "Purple", swatch: "#9333ea" },
  { id: "green", label: "Green", swatch: "#16a34a" },
  { id: "orange", label: "Orange", swatch: "#ef8a45" },
  { id: "pink", label: "Pink", swatch: "#db2777" },
  { id: "gold", label: "Gold", swatch: "#c8901a", supporter: true },
  { id: "ruby", label: "Ruby", swatch: "#c8283f", supporter: true },
  { id: "indigo", label: "Indigo", swatch: "#4f46e5", supporter: true },
  { id: "graphite", label: "Graphite", swatch: "#5b6470", supporter: true },
];

export const APP_ICONS: { id: AppIconId; label: string }[] = [
  { id: "default", label: "Classic" },
  { id: "gold", label: "Gold" },
  { id: "midnight", label: "Midnight" },
  { id: "light", label: "Light" },
  { id: "mono", label: "Mono" },
];

/** xterm ITheme presets. Kept loose (string map) to avoid coupling to xterm's
 *  type; the panels pass this straight to `new Terminal({ theme })`. */
type TermTheme = Record<string, string>;

export const TERM_SCHEMES: { id: TermScheme; label: string; theme: TermTheme; supporter?: boolean }[] = [
  {
    id: "default",
    label: "Default (dark)",
    theme: {
      background: "#0b0f12", foreground: "#d7dee2", cursor: "#14a596", cursorAccent: "#0b0f12",
      selectionBackground: "#264b47",
      black: "#0b0f12", red: "#ef6f6a", green: "#57c7a3", yellow: "#e0a32e", blue: "#5aa9e6",
      magenta: "#c589e8", cyan: "#4ec9b0", white: "#d7dee2",
      brightBlack: "#5f6b73", brightRed: "#ff8b86", brightGreen: "#7ddcbc", brightYellow: "#f0c65a",
      brightBlue: "#82c0ff", brightMagenta: "#d6a6f0", brightCyan: "#79e0cd", brightWhite: "#ffffff",
    },
  },
  {
    id: "solarized",
    label: "Solarized Dark",
    theme: {
      background: "#002b36", foreground: "#839496", cursor: "#93a1a1", cursorAccent: "#002b36",
      selectionBackground: "#073642",
      black: "#073642", red: "#dc322f", green: "#859900", yellow: "#b58900", blue: "#268bd2",
      magenta: "#d33682", cyan: "#2aa198", white: "#eee8d5",
      brightBlack: "#586e75", brightRed: "#cb4b16", brightGreen: "#586e75", brightYellow: "#657b83",
      brightBlue: "#839496", brightMagenta: "#6c71c4", brightCyan: "#93a1a1", brightWhite: "#fdf6e3",
    },
  },
  {
    id: "dracula",
    label: "Dracula",
    theme: {
      background: "#282a36", foreground: "#f8f8f2", cursor: "#f8f8f2", cursorAccent: "#282a36",
      selectionBackground: "#44475a",
      black: "#21222c", red: "#ff5555", green: "#50fa7b", yellow: "#f1fa8c", blue: "#bd93f9",
      magenta: "#ff79c6", cyan: "#8be9fd", white: "#f8f8f2",
      brightBlack: "#6272a4", brightRed: "#ff6e6e", brightGreen: "#69ff94", brightYellow: "#ffffa5",
      brightBlue: "#d6acff", brightMagenta: "#ff92df", brightCyan: "#a4ffff", brightWhite: "#ffffff",
    },
  },
  {
    id: "nord",
    label: "Nord",
    theme: {
      background: "#2e3440", foreground: "#d8dee9", cursor: "#d8dee9", cursorAccent: "#2e3440",
      selectionBackground: "#434c5e",
      black: "#3b4252", red: "#bf616a", green: "#a3be8c", yellow: "#ebcb8b", blue: "#81a1c1",
      magenta: "#b48ead", cyan: "#88c0d0", white: "#e5e9f0",
      brightBlack: "#4c566a", brightRed: "#bf616a", brightGreen: "#a3be8c", brightYellow: "#ebcb8b",
      brightBlue: "#81a1c1", brightMagenta: "#b48ead", brightCyan: "#8fbcbb", brightWhite: "#eceff4",
    },
  },
  {
    id: "monokai",
    label: "Monokai",
    theme: {
      background: "#272822", foreground: "#f8f8f2", cursor: "#f8f8f0", cursorAccent: "#272822",
      selectionBackground: "#49483e",
      black: "#272822", red: "#f92672", green: "#a6e22e", yellow: "#f4bf75", blue: "#66d9ef",
      magenta: "#ae81ff", cyan: "#a1efe4", white: "#f8f8f2",
      brightBlack: "#75715e", brightRed: "#f92672", brightGreen: "#a6e22e", brightYellow: "#f4bf75",
      brightBlue: "#66d9ef", brightMagenta: "#ae81ff", brightCyan: "#a1efe4", brightWhite: "#f9f8f5",
    },
  },
  {
    id: "onelight",
    label: "One Light",
    theme: {
      background: "#fafafa", foreground: "#383a42", cursor: "#526fff", cursorAccent: "#fafafa",
      selectionBackground: "#e5e5e6",
      black: "#383a42", red: "#e45649", green: "#50a14f", yellow: "#c18401", blue: "#4078f2",
      magenta: "#a626a4", cyan: "#0184bc", white: "#a0a1a7",
      brightBlack: "#4f525d", brightRed: "#e06c75", brightGreen: "#98c379", brightYellow: "#e5c07b",
      brightBlue: "#61afef", brightMagenta: "#c678dd", brightCyan: "#56b6c2", brightWhite: "#ffffff",
    },
  },
  // Supporter extras -------------------------------------------------------
  {
    id: "balaugold",
    label: "Balau Gold",
    supporter: true,
    theme: {
      background: "#14110c", foreground: "#eadfc8", cursor: "#e0a526", cursorAccent: "#14110c",
      selectionBackground: "#3b2f17",
      black: "#14110c", red: "#e0675a", green: "#a7c46a", yellow: "#e9b949", blue: "#6fa3d6",
      magenta: "#c98bd0", cyan: "#6fc2b0", white: "#eadfc8",
      brightBlack: "#6b5f4a", brightRed: "#f0857a", brightGreen: "#c3dc88", brightYellow: "#f7d27a",
      brightBlue: "#93c0ef", brightMagenta: "#dcaae2", brightCyan: "#93dccc", brightWhite: "#fffaf0",
    },
  },
  {
    id: "midnight",
    label: "Midnight",
    supporter: true,
    theme: {
      background: "#0b1020", foreground: "#c9d4f0", cursor: "#5ad1e8", cursorAccent: "#0b1020",
      selectionBackground: "#1f2c52",
      black: "#0b1020", red: "#f07178", green: "#7fd99a", yellow: "#f2c879", blue: "#6aa8ff",
      magenta: "#b69cf5", cyan: "#5ad1e8", white: "#c9d4f0",
      brightBlack: "#4a5578", brightRed: "#ff8f96", brightGreen: "#a0ebb6", brightYellow: "#ffdc9c",
      brightBlue: "#93c1ff", brightMagenta: "#cdb8ff", brightCyan: "#8de3f2", brightWhite: "#ffffff",
    },
  },
  {
    id: "gruvbox",
    label: "Gruvbox Dark",
    supporter: true,
    theme: {
      background: "#282828", foreground: "#ebdbb2", cursor: "#ebdbb2", cursorAccent: "#282828",
      selectionBackground: "#504945",
      black: "#282828", red: "#cc241d", green: "#98971a", yellow: "#d79921", blue: "#458588",
      magenta: "#b16286", cyan: "#689d6a", white: "#a89984",
      brightBlack: "#928374", brightRed: "#fb4934", brightGreen: "#b8bb26", brightYellow: "#fabd2f",
      brightBlue: "#83a598", brightMagenta: "#d3869b", brightCyan: "#8ec07c", brightWhite: "#ebdbb2",
    },
  },
  {
    id: "tokyonight",
    label: "Tokyo Night",
    supporter: true,
    theme: {
      background: "#1a1b26", foreground: "#c0caf5", cursor: "#c0caf5", cursorAccent: "#1a1b26",
      selectionBackground: "#33467c",
      black: "#15161e", red: "#f7768e", green: "#9ece6a", yellow: "#e0af68", blue: "#7aa2f7",
      magenta: "#bb9af7", cyan: "#7dcfff", white: "#a9b1d6",
      brightBlack: "#414868", brightRed: "#f7768e", brightGreen: "#9ece6a", brightYellow: "#e0af68",
      brightBlue: "#7aa2f7", brightMagenta: "#bb9af7", brightCyan: "#7dcfff", brightWhite: "#c0caf5",
    },
  },
  {
    id: "catppuccin",
    label: "Catppuccin Mocha",
    supporter: true,
    theme: {
      background: "#1e1e2e", foreground: "#cdd6f4", cursor: "#f5e0dc", cursorAccent: "#1e1e2e",
      selectionBackground: "#585b70",
      black: "#45475a", red: "#f38ba8", green: "#a6e3a1", yellow: "#f9e2af", blue: "#89b4fa",
      magenta: "#f5c2e7", cyan: "#94e2d5", white: "#bac2de",
      brightBlack: "#585b70", brightRed: "#f38ba8", brightGreen: "#a6e3a1", brightYellow: "#f9e2af",
      brightBlue: "#89b4fa", brightMagenta: "#f5c2e7", brightCyan: "#94e2d5", brightWhite: "#a6adc8",
    },
  },
];

// The old built-in default was pinned to claude-opus-4-8, so a new Claude
// release never reached anyone who hadn't picked a model. Move those onto
// "Latest (auto)"; an explicit pick of any other model is kept.
function migrateAi(ai: AiSettings): AiSettings {
  if (ai.provider === "anthropic" && ai.model === "claude-opus-4-8") {
    return { ...ai, model: AI_ANTHROPIC_AUTO };
  }
  return ai;
}

function load(): Settings {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || "{}");
    return {
      ...DEFAULTS,
      ...stored,
      // Deep-merge nested prefs so a new sub-key still gets its default.
      privacy: { ...DEFAULTS.privacy, ...(stored.privacy || {}) },
      ai: migrateAi({ ...DEFAULTS.ai, ...(stored.ai || {}) }),
    };
  } catch {
    return { ...DEFAULTS };
  }
}

let current: Settings = load();
const subs = new Set<() => void>();

function notify() {
  subs.forEach((f) => f());
}

export function getSettings(): Settings {
  return current;
}

export function setSettings(patch: Partial<Settings>): void {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* private mode / quota — settings still apply for this session */
  }
  applyAppTheme();
  notify();
}

export function subscribeSettings(cb: () => void): () => void {
  subs.add(cb);
  return () => {
    subs.delete(cb);
  };
}

const prefersDark = () =>
  typeof window !== "undefined" &&
  !!window.matchMedia?.("(prefers-color-scheme: dark)").matches;

/** Resolved dark/light after applying the "system" preference. */
export function isDark(s: Settings = current): boolean {
  return s.theme === "dark" || (s.theme === "system" && prefersDark());
}

/** Reflect theme + accent onto <html> so the CSS ([data-theme]/[data-accent])
 *  takes over. Called at startup and on every change. */
export function applyAppTheme(s: Settings = current): void {
  const root = document.documentElement;
  root.dataset.theme = isDark(s) ? "dark" : "light";
  root.dataset.accent = effectiveAccent(s);
  // Privacy master + which sections are armed. Applied here (at load + on every
  // change) so a persisted "on" blurs before first paint — no unblurred flash.
  root.dataset.privacy = s.privacyOn ? "on" : "off";
  root.dataset.pvFolders = s.privacy.folders ? "on" : "off";
  root.dataset.pvNames = s.privacy.names ? "on" : "off";
  root.dataset.pvEndpoints = s.privacy.endpoints ? "on" : "off";
  root.dataset.pvData = s.privacy.data ? "on" : "off";
  // Publish the active terminal scheme's background so the padding around the
  // xterm grid matches it instead of showing a hardcoded black frame.
  const theme = termTheme(s);
  if (theme.background) root.style.setProperty("--term-bg", theme.background);
  // Text colour too, for terminal text shown outside xterm (the touch Copy view).
  if (theme.foreground) root.style.setProperty("--term-fg", theme.foreground);
}

/** Terminal font size after resolving Auto to the responsive default. */
export function resolveFontSize(s: Settings = current): number {
  if (s.termFontSize >= 10 && s.termFontSize <= 40) return s.termFontSize;
  return window.matchMedia("(max-width: 430px)").matches ? 11 : 14;
}

const DEFAULT_TERM_FONT = 'Menlo, Monaco, Consolas, "Courier New", monospace';

/** CSS font-family for xterm: the chosen font first, then the default stack so
 *  glyphs it lacks (and a font that isn't installed) still fall back cleanly. */
export function termFontFamily(s: Settings = current): string {
  const f = s.termFont.trim().replace(/["\\]/g, "");
  return f ? `"${f}", ${DEFAULT_TERM_FONT}` : DEFAULT_TERM_FONT;
}

/** Monospace fonts offered in Settings → Terminal; only installed ones show. */
export const TERM_FONT_PRESETS = [
  "MesloLGS NF",
  "MesloLGS Nerd Font",
  "JetBrainsMono Nerd Font",
  "JetBrainsMono NF",
  "FiraCode Nerd Font",
  "Hack Nerd Font",
  "CaskaydiaCove Nerd Font",
  "SF Mono",
  "Menlo",
  "Monaco",
  "JetBrains Mono",
  "Fira Code",
  "Cascadia Code",
  "Cascadia Mono",
  "Consolas",
  "Source Code Pro",
  "IBM Plex Mono",
  "Ubuntu Mono",
  "DejaVu Sans Mono",
  "Courier New",
];

/** Whether a font is installed: text in it measures differently from the
 *  generic fallbacks (checked against two, in case it happens to match one). */
export function fontInstalled(name: string): boolean {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return false;
  const sample = "mmmmmmmmmlli10OQ@#";
  return ["monospace", "serif"].some((base) => {
    ctx.font = `72px ${base}`;
    const w0 = ctx.measureText(sample).width;
    ctx.font = `72px "${name}", ${base}`;
    return ctx.measureText(sample).width !== w0;
  });
}

export function termTheme(s: Settings = current): TermTheme {
  const sc = TERM_SCHEMES.find((x) => x.id === s.termScheme);
  // Supporter schemes fall back to the default once the purchase is gone
  // (refund / another device); the saved pick comes back if it's restored.
  return (sc && (!sc.supporter || isSupporter()) ? sc : TERM_SCHEMES[0]).theme;
}

/** The accent actually shown: supporter accents fall back to teal for others. */
export function effectiveAccent(s: Settings = current): Accent {
  const a = ACCENTS.find((x) => x.id === s.accent);
  return a && (!a.supporter || isSupporter()) ? a.id : "teal";
}

/** The app icon that should be showing (supporter perk; default otherwise). */
export function effectiveAppIcon(s: Settings = current): AppIconId {
  return isSupporter() && APP_ICONS.some((i) => i.id === s.appIcon) ? s.appIcon : "default";
}

// Re-apply perks when the supporter state changes (purchase / restore / refund).
onSupporterChange(() => {
  applyAppTheme();
  notify();
});

// Follow the OS when the user picked "system".
if (typeof window !== "undefined") {
  window
    .matchMedia?.("(prefers-color-scheme: dark)")
    .addEventListener?.("change", () => {
      if (current.theme === "system") {
        applyAppTheme();
        notify();
      }
    });
  // Apply once at module load (imported early from main.tsx) to avoid a flash.
  applyAppTheme();
}
