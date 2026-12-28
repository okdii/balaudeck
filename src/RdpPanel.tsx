// Remote Desktop (RDP) and VNC pane. The session itself runs in Rust (rdp.rs on
// IronRDP, vnc.rs on vnc-rs); this pane draws the frames it sends onto a
// <canvas> and turns keyboard / mouse / touch input into input events (the same
// format for both: the VNC backend maps them to X11 keysyms). Passwords never
// pass through here for saved connections — the backend reads the keychain.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type RdpEvent, type RdpInputEv } from "./api";
import { Icon } from "./Icon";
import { ConnectLauncher, type Preset } from "./SessionUI";
import { RESOLUTIONS } from "./RdpEditor";
import { maskText, redactText } from "./privacy";
import {
  CharacterKeys,
  KEYBOARD_MODES,
  KEYBOARD_SHORT,
  keyboardMode,
  RDP_LAYOUTS,
  SC,
  scancodeFor,
  setIsoMac,
  type KeyboardMode,
} from "./rdpKeys";
import { VNC_QUALITIES, type Folder, type RdpProfile, type SshProfile, type VncProfile } from "./types";

type Phase = "idle" | "connecting" | "connected" | "closed";

interface CertPrompt {
  host_key: string;
  fingerprint: string;
  previous: string | null;
  detail: string;
}

interface CredPrompt {
  gateway: boolean;
  message: string;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
const coarse = () => typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;

const CMD_AS_CTRL_KEY = "balaudeck.rdp.cmdAsCtrl";
const TOUCH_MODE_KEY = "balaudeck.rdp.touchMode";

/** Remote desktop size + DPI scale for a stage of `cssW`×`cssH` CSS pixels. */
function desktopSize(profile: RdpProfile | null, cssW: number, cssH: number): { w: number; h: number; scale: number } {
  const fixed = profile?.resolution?.match(/^(\d{3,4})x(\d{3,4})$/);
  if (fixed) return { w: +fixed[1], h: +fixed[2], scale: profile?.scale ?? 100 };
  const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
  if (coarse()) {
    // Phones/tablets: a desktop-sized session (Windows at phone width is unusable),
    // keeping the screen's aspect so it fills the pane when zoomed to fit.
    const aspect = cssH / Math.max(cssW, 1);
    const w = Math.max(1024, Math.round(cssW));
    return { w, h: Math.max(600, Math.round(w * aspect)), scale: profile?.scale ?? 100 };
  }
  if (!profile?.sharp) {
    // Desktop default: the pane's logical size. On a Retina screen physical
    // pixels are 4× the data to encode, send, decode and draw, which is what
    // makes a session feel laggy; "Sharp" in the editor opts into it.
    return { w: Math.round(cssW), h: Math.round(cssH), scale: profile?.scale ?? 100 };
  }
  // Sharp: physical pixels for crisp text, with a matching DPI scale.
  const scale = profile?.scale ?? Math.min(500, Math.max(100, Math.round((dpr * 100) / 25) * 25));
  return { w: Math.round(cssW * dpr), h: Math.round(cssH * dpr), scale };
}

/** Remote pixels per CSS pixel at 1:1: only a "Sharp" RDP desktop is in physical pixels. */
function pixelRatio(proto: string, profile: RdpProfile | null): number {
  return proto === "rdp" && profile?.sharp && !coarse() ? Math.max(1, Math.min(window.devicePixelRatio || 1, 3)) : 1;
}

function rgbaToDataUrl(b64: string, w: number, h: number): string | null {
  try {
    const bin = atob(b64);
    const bytes = new Uint8ClampedArray(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d")!.putImageData(new ImageData(bytes, w, h), 0, 0);
    return c.toDataURL("image/png");
  } catch {
    return null;
  }
}

/** Backend calls for each protocol (same shapes; see api.ts). */
const BACKEND = {
  rdp: {
    input: api.rdpInput,
    ack: api.rdpFrameAck,
    resize: (sid: string, w: number, h: number, scale?: number) => api.rdpResize(sid, w, h, scale),
    disconnect: api.rdpDisconnect,
    clip: api.rdpClipboardPush,
  },
  vnc: {
    input: api.vncInput,
    ack: api.vncFrameAck,
    resize: (sid: string, w: number, h: number) => api.vncResize(sid, w, h),
    disconnect: api.vncDisconnect,
    clip: api.vncClipboardPush,
  },
};

/** Where the remote picture is drawn inside the canvas element. In fit mode the
 *  canvas fills the pane with object-fit: contain, so a desktop whose shape
 *  differs from the pane's (a fixed resolution) is letterboxed: map pointers
 *  against the picture, not the whole element. */
function imageRect(c: HTMLCanvasElement, f: { w: number; h: number }) {
  const r = c.getBoundingClientRect();
  if (!r.width || !r.height || !f.w || !f.h) return r;
  const s = Math.min(r.width / f.w, r.height / f.h);
  const w = f.w * s;
  const h = f.h * s;
  return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
}

export function RdpPanel({
  proto = "rdp",
  paneId,
  profile,
  rdpProfiles,
  sshProfiles,
  folders,
  autoConnect,
  dcSignal,
  onSession,
  onEdit,
  onProfileSaved,
}: {
  /** "vnc": the same pane drives a VNC session (profiles are VncProfile). */
  proto?: "rdp" | "vnc";
  paneId: string;
  profile?: RdpProfile | null;
  rdpProfiles: RdpProfile[];
  sshProfiles: SshProfile[];
  folders: Folder[];
  autoConnect?: boolean;
  dcSignal?: number;
  onSession?: (label: string) => void;
  onEdit?: (p: RdpProfile) => void;
  /** A setting changed from the pane's toolbar was saved (refresh the store). */
  onProfileSaved?: (p: RdpProfile) => void;
}) {
  const vnc = proto === "vnc";
  const P = BACKEND[proto];
  const defaultPort = vnc ? 5900 : 3389;
  const sid = `${proto}-${paneId}`;
  const [selectedId, setSelectedId] = useState(profile?.id ?? "");
  const saved = useMemo(
    () => rdpProfiles.find((p) => p.id === selectedId) ?? (profile && profile.id === selectedId ? profile : null),
    [rdpProfiles, selectedId, profile],
  );
  const [manualOpen, setManualOpen] = useState(!profile && rdpProfiles.length === 0);
  const [adhoc, setAdhoc] = useState<RdpProfile>({ id: "", name: "", host: "", port: defaultPort, user: "" });
  const [adhocPass, setAdhocPass] = useState("");
  // How keys are sent. Switching applies at once, so it needs no reconnect.
  const kbMode = keyboardMode(proto, (saved ?? adhoc).keyboard);
  const kbLayout = (vnc ? null : (saved ?? adhoc).keyboard_layout) ?? null;

  const [phase, setPhase] = useState<Phase>("idle");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [label, setLabel] = useState("");
  const [cert, setCert] = useState<CertPrompt | null>(null);
  const [cred, setCred] = useState<CredPrompt | null>(null);
  const [credUser, setCredUser] = useState("");
  const [credPass, setCredPass] = useState("");
  const [credSave, setCredSave] = useState(true);
  const [fb, setFb] = useState<{ w: number; h: number } | null>(null);
  /** Throughput the backend reports every 2 s (shown on hover over the status). */
  const [stats, setStats] = useState<{ fps: number; kbps: number } | null>(null);
  const [trace, setTrace] = useState<string | null>(null);
  const [audio, setAudio] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [zoom, setZoom] = useState<{ s: number; x: number; y: number }>({ s: 1, x: 0, y: 0 });
  const [fitMode, setFitMode] = useState(true);
  const [cmdAsCtrl, setCmdAsCtrl] = useState(() => localStorage.getItem(CMD_AS_CTRL_KEY) !== "0");
  const [touchMode, setTouchMode] = useState<"trackpad" | "direct">(
    () => (localStorage.getItem(TOUCH_MODE_KEY) as "trackpad" | "direct") || "trackpad",
  );
  const [sticky, setSticky] = useState<{ ctrl: boolean; alt: boolean; shift: boolean; win: boolean }>({
    ctrl: false,
    alt: false,
    shift: false,
    win: false,
  });
  const [kbOpen, setKbOpen] = useState(false);
  const [fkeys, setFkeys] = useState(false);
  /** Where a toolbar menu opens: the toolbar scrolls sideways (overflow-x), which
   *  clips anything hanging below it, so menus are fixed-positioned under their button. */
  const [menuAt, setMenuAt] = useState<{ top: number; right: number }>({ top: 0, right: 0 });
  const placeMenu = (e: { currentTarget: HTMLElement }) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenuAt({ top: r.bottom + 4, right: Math.max(4, window.innerWidth - r.right) });
  };
  const [displayOpen, setDisplayOpen] = useState(false);
  // Local volume for remote sound (0–100), kept per connection on this device.
  const volumeKey = `balaudeck.rdpVolume.${saved?.id ?? "adhoc"}`;
  const [volume, setVolumeState] = useState(() => {
    const v = Number(localStorage.getItem(volumeKey));
    return localStorage.getItem(volumeKey) !== null && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 100;
  });
  const volumeRef = useRef(volume);
  const setVolume = (v: number) => {
    volumeRef.current = v;
    setVolumeState(v);
    localStorage.setItem(volumeKey, String(v));
    if (!vnc) api.rdpAudioVolume(sid, v).catch(() => {});
  };
  const displayRef = useRef<HTMLDivElement>(null);
  // The display menu holds a <select>, whose native list opens outside the
  // menu: close on a click elsewhere or Esc, not on mouse-leave (which fired
  // as soon as the list opened and took the menu, and the choice, away).
  useEffect(() => {
    if (!displayOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!displayRef.current?.contains(e.target as Node)) setDisplayOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setDisplayOpen(false);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [displayOpen]);
  const [cursorUrl, setCursorUrl] = useState<{ url: string; hx: number; hy: number } | null>(null);
  const [cursorHidden, setCursorHidden] = useState(false);
  const [vCursor, setVCursor] = useState<{ x: number; y: number }>({ x: 100, y: 100 });
  const [touchUi] = useState(coarse);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const kbRef = useRef<HTMLTextAreaElement>(null);
  const phaseRef = useRef<Phase>("idle");
  phaseRef.current = phase;
  const fbRef = useRef<{ w: number; h: number } | null>(null);
  fbRef.current = fb;
  const lastReq = useRef<{ password?: string; gatewayPassword?: string } | null>(null);
  const userClosed = useRef(false);
  const resumeReconnect = useRef(false);
  const generation = useRef(0);
  const charKeys = useRef(new CharacterKeys(isMac)).current;
  // "Characters" on a computer: keys go to the hidden text field, where the
  // system composes dead keys (^ then e = ê) and runs input methods.
  const viaText = kbMode === "unicode" && !touchUi;
  const viaTextRef = useRef(viaText);
  viaTextRef.current = viaText;
  const focusInput = useCallback(() => {
    if (viaTextRef.current) kbRef.current?.focus({ preventScroll: true });
    else canvasRef.current?.focus();
  }, []);
  const stickyRef = useRef(sticky);
  stickyRef.current = sticky;
  const vCursorRef = useRef(vCursor);
  vCursorRef.current = vCursor;

  const presets: Preset[] = useMemo(
    () =>
      rdpProfiles.map((p) => ({
        id: p.id,
        label: p.name || p.host,
        sub: `${p.user ? p.user + "@" : ""}${p.host}${p.port && p.port !== defaultPort ? ":" + p.port : ""}`,
        folderId: p.folder_id ?? null,
      })),
    [rdpProfiles, defaultPort],
  );

  // ---- input plumbing ----------------------------------------------------------
  const queue = useRef<RdpInputEv[]>([]);
  const pendingMove = useRef<{ x: number; y: number } | null>(null);
  const flushScheduled = useRef(false);
  const flush = useCallback(() => {
    flushScheduled.current = false;
    if (pendingMove.current) {
      queue.current.push({ t: "move", ...pendingMove.current });
      pendingMove.current = null;
    }
    if (!queue.current.length || phaseRef.current !== "connected") {
      queue.current = [];
      return;
    }
    const batch = queue.current;
    queue.current = [];
    P.input(sid, batch).catch(() => {});
  }, [sid, P]);
  const send = useCallback(
    (evs: RdpInputEv[], now = false) => {
      // A pending pointer move goes first: a click must land where the pointer
      // is now, not where the last flushed move left it.
      if (pendingMove.current) {
        queue.current.push({ t: "move", ...pendingMove.current });
        pendingMove.current = null;
      }
      queue.current.push(...evs);
      if (now) flush();
      else if (!flushScheduled.current) {
        flushScheduled.current = true;
        requestAnimationFrame(flush);
      }
    },
    [flush],
  );
  const moveTo = useCallback(
    (x: number, y: number) => {
      const f = fbRef.current;
      if (!f) return;
      pendingMove.current = {
        x: Math.max(0, Math.min(f.w - 1, Math.round(x))),
        y: Math.max(0, Math.min(f.h - 1, Math.round(y))),
      };
      if (!flushScheduled.current) {
        flushScheduled.current = true;
        requestAnimationFrame(flush);
      }
    },
    [flush],
  );
  const tapKey = useCallback((code: number) => send([{ t: "key", code, down: true }, { t: "key", code, down: false }]), [send]);
  const chord = useCallback(
    (codes: number[]) =>
      send([
        ...codes.map((code) => ({ t: "key" as const, code, down: true })),
        ...[...codes].reverse().map((code) => ({ t: "key" as const, code, down: false })),
      ], true),
    [send],
  );

  // ---- frames --------------------------------------------------------------------
  const ackScheduled = useRef(false);
  const onFrame = useCallback(
    (buf: ArrayBuffer) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dv = new DataView(buf);
      if (dv.byteLength < 8 || dv.getUint8(0) !== 1) return;
      const count = dv.getUint16(2, true);
      const fw = dv.getUint16(4, true);
      const fh = dv.getUint16(6, true);
      if (canvas.width !== fw || canvas.height !== fh) {
        canvas.width = fw;
        canvas.height = fh;
        setFb({ w: fw, h: fh });
      }
      const ctx = canvas.getContext("2d", { alpha: false })!;
      let off = 8;
      for (let i = 0; i < count && off + 8 <= dv.byteLength; i++) {
        const x = dv.getUint16(off, true);
        const y = dv.getUint16(off + 2, true);
        const w = dv.getUint16(off + 4, true);
        const h = dv.getUint16(off + 6, true);
        off += 8;
        const len = w * h * 4;
        if (off + len > dv.byteLength) break;
        ctx.putImageData(new ImageData(new Uint8ClampedArray(buf, off, len), w, h), x, y);
        off += len;
      }
      // Ack once painted: caps the frame rate at the display's and keeps one frame in flight.
      if (!ackScheduled.current) {
        ackScheduled.current = true;
        requestAnimationFrame(() => {
          ackScheduled.current = false;
          P.ack(sid).catch(() => {});
        });
      }
    },
    [sid, P],
  );

  const onEvent = useCallback(
    (gen: number) => (ev: RdpEvent) => {
      if (gen !== generation.current) return;
      switch (ev.type) {
        case "status":
          setStatus(ev.text);
          break;
        case "connected":
          setPhase("connected");
          setStatus("");
          setError("");
          setNotice(ev.reconnected ? "Reconnected" : "");
          focusInput();
          if (!coarse()) P.clip(sid).catch(() => {});
          break;
        case "reconnecting":
          setStatus(`Connection lost — reconnecting (${ev.attempt}/${ev.max})…`);
          break;
        case "size":
          setFb({ w: ev.width, h: ev.height });
          break;
        case "stats":
          setStats({ fps: ev.fps, kbps: ev.kbps });
          break;
        case "audio":
          setAudio(ev.text);
          if (ev.stage === "error") setNotice(ev.text);
          break;
        case "trace":
          setTrace(
            `${ev.req_s} req/s · ${ev.rects_s} rects/s · ${ev.mpx_s} Mpx/s · drain≤${ev.max_drain} · starved ${ev.starved} · gap≤${ev.max_gap_ms} ms` +
              `\ndraw ${ev.ack_avg_ms}/${ev.ack_max_ms} ms (avg/max)${ev.ack_timeouts ? ` · ${ev.ack_timeouts} ack timeouts` : ""}` +
              ` · input ${ev.input_s}/s, wait≤${ev.input_wait_max_ms} ms${ev.jpeg ? ` · ${ev.jpeg} JPEG` : ""}${ev.copies ? ` · ${ev.copies} CopyRect` : ""}`,
          );
          break;
        case "pointer":
          if (ev.mode === "hidden") setCursorHidden(true);
          else if (ev.mode !== "bitmap") {
            setCursorHidden(false);
            setCursorUrl(null);
          } else {
            const url = rgbaToDataUrl(ev.rgba, ev.width, ev.height);
            setCursorHidden(false);
            setCursorUrl(url ? { url, hx: ev.hx, hy: ev.hy } : null);
          }
          break;
        case "clipboard":
          setNotice(`Copied ${ev.chars} character${ev.chars === 1 ? "" : "s"} from the remote computer`);
          break;
        case "notice":
          setNotice(ev.text);
          break;
        case "cert":
          setCert(ev);
          setPhase("idle");
          break;
        case "error":
          setError(ev.message);
          setPhase("closed");
          // Mobile: a link the OS dropped while we were in the background.
          if (!userClosed.current && document.visibilityState === "hidden") resumeReconnect.current = true;
          break;
        case "closed":
          setPhase("closed");
          if (!userClosed.current && document.visibilityState === "hidden") resumeReconnect.current = true;
          if (!userClosed.current && ev.reason && !/user initiated/i.test(ev.reason)) setError((e) => e || `Disconnected: ${ev.reason}`);
          break;
        default:
          break;
      }
    },
    [sid, P, focusInput],
  );

  // ---- connect / disconnect ---------------------------------------------------------
  const connect = useCallback(
    async (extra?: { password?: string; gatewayPassword?: string; user?: string }, override?: RdpProfile) => {
      const stage = stageRef.current;
      if (!stage) return;
      // `override`: the saved profile with a toolbar change applied, before the
      // store (and so `saved`) has caught up.
      const target = override ?? saved ?? (adhoc.host.trim() ? adhoc : null);
      if (!target) {
        setError("Choose a saved connection or enter a host.");
        return;
      }
      const rect = stage.getBoundingClientRect();
      const { w, h, scale } = desktopSize(target, rect.width || 1024, rect.height || 768);
      const gen = ++generation.current;
      userClosed.current = false;
      setError("");
      setCert(null);
      setCred(null);
      setPhase("connecting");
      setStatus("Connecting…");
      setZoom({ s: 1, x: 0, y: 0 });
      const req = {
        session_id: sid,
        profile_id: target.id && (override || saved) ? target.id : null,
        adhoc: override || saved ? null : { ...target, user: extra?.user ?? target.user },
        password: extra?.password ?? (override || saved ? undefined : adhocPass) ?? null,
        gateway_password: extra?.gatewayPassword ?? null,
        width: w,
        height: h,
        scale,
        audio_volume: volumeRef.current,
      };
      lastReq.current = { password: req.password ?? undefined, gatewayPassword: req.gateway_password ?? undefined };
      try {
        const info = vnc
          ? await api.vncConnect(
              { session_id: sid, profile_id: req.profile_id, adhoc: req.adhoc as VncProfile | null, password: req.password, width: w, height: h },
              onFrame,
              onEvent(gen),
            )
          : await api.rdpConnect(req, onFrame, onEvent(gen));
        if (gen !== generation.current) return;
        setLabel(info.via ? `${info.label} via ${info.via}` : info.label);
      } catch (e) {
        if (gen !== generation.current) return;
        const msg = String(e instanceof Error ? e.message : e);
        setPhase("idle");
        if (msg.startsWith("NEED_GATEWAY_CREDENTIALS")) {
          setCred({ gateway: true, message: msg.replace(/^NEED_GATEWAY_CREDENTIALS:\s*/, "") });
          setCredUser(target.gateway_user ?? "");
        } else if (msg.startsWith("NEED_CREDENTIALS")) {
          setCred({ gateway: false, message: msg.replace(/^NEED_CREDENTIALS:\s*/, "") });
          setCredUser(extra?.user ?? target.user ?? "");
        } else {
          setError(msg);
        }
      }
    },
    [saved, adhoc, adhocPass, sid, onFrame, onEvent, vnc],
  );

  /** Toolbar display/sound change: save it to the profile, then reconnect so it
   *  applies (the backend replaces this pane's session). The remote session
   *  itself keeps running, as with Disconnect. */
  const applyDisplay = useCallback(
    async (change: Partial<RdpProfile>) => {
      setDisplayOpen(false);
      if (!saved) return;
      const next = { ...saved, ...change };
      try {
        const stored = vnc
          ? ((await api.vncProfileSave(next as unknown as VncProfile, null)) as unknown as RdpProfile)
          : await api.rdpProfileSave(next, null, null);
        onProfileSaved?.(stored);
        setNotice("Reconnecting with the new settings…");
        await connect(lastReq.current ?? undefined, stored);
      } catch (e) {
        setError(String(e instanceof Error ? e.message : e));
      }
    },
    [saved, vnc, connect, onProfileSaved],
  );

  /** Toolbar keyboard mode: applies to the next key, and is kept for this connection. */
  const setKeyboard = useCallback(
    async (mode: KeyboardMode) => {
      const keyboard = mode === keyboardMode(proto) ? null : mode;
      send([{ t: "release" }], true);
      charKeys.reset();
      if (!saved) {
        setAdhoc((a) => ({ ...a, keyboard }));
        return;
      }
      const next = { ...saved, keyboard };
      try {
        const stored = vnc
          ? ((await api.vncProfileSave(next as unknown as VncProfile, null)) as unknown as RdpProfile)
          : await api.rdpProfileSave(next, null, null);
        onProfileSaved?.(stored);
      } catch (e) {
        setError(String(e instanceof Error ? e.message : e));
      }
    },
    [proto, saved, vnc, send, charKeys, onProfileSaved],
  );

  const disconnect = useCallback(() => {
    userClosed.current = true;
    generation.current++;
    P.disconnect(sid).catch(() => {});
    setPhase("idle");
    setStatus("");
  }, [sid, P]);

  // Session label in the pane head.
  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;
  useEffect(() => {
    onSessionRef.current?.(phase === "connected" ? label : "");
  }, [phase, label]);

  // Auto-connect when opened from the sidebar.
  const autoDone = useRef(false);
  useEffect(() => {
    if (autoConnect && profile && !autoDone.current) {
      autoDone.current = true;
      // Wait a frame so the stage has its size.
      requestAnimationFrame(() => connect());
    }
  }, [autoConnect, profile, connect]);

  // Pane-head Disconnect button.
  useEffect(() => {
    if (dcSignal && dcSignal > 0) disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dcSignal]);

  // Closing the pane ends the session.
  useEffect(() => () => void P.disconnect(sid).catch(() => {}), [sid, P]);

  // Mobile: the OS suspends us in the background and the link drops; reconnect
  // when the app comes back if the session ended while hidden.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === "visible" && resumeReconnect.current && phaseRef.current === "closed") {
        resumeReconnect.current = false;
        connect(lastReq.current ?? undefined);
      } else if (document.visibilityState === "visible" && phaseRef.current === "connected" && !coarse()) {
        P.clip(sid).catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [connect, sid, P]);

  // Follow the pane size ("fit" resolution only), debounced.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let t: number | undefined;
    const ro = new ResizeObserver(() => {
      window.clearTimeout(t);
      t = window.setTimeout(() => {
        if (phaseRef.current !== "connected") return;
        const target = saved ?? adhoc;
        // RDP follows the pane unless a fixed size is set; VNC only when asked to.
        if (vnc ? target.resolution !== "fit" : target.resolution && target.resolution !== "fit") return;
        const r = stage.getBoundingClientRect();
        if (r.width < 50 || r.height < 50) return; // hidden tab / collapsed pane
        const { w, h, scale } = desktopSize(target, r.width, r.height);
        const f = fbRef.current;
        if (f && Math.abs(f.w - w) < 8 && Math.abs(f.h - h) < 8) return;
        P.resize(sid, w, h, scale).catch(() => {});
      }, 400);
    });
    ro.observe(stage);
    return () => {
      ro.disconnect();
      window.clearTimeout(t);
    };
  }, [saved, adhoc, sid, vnc, P]);

  // ---- coordinates -----------------------------------------------------------------
  const toRemote = useCallback((clientX: number, clientY: number) => {
    const c = canvasRef.current;
    const f = fbRef.current;
    if (!c || !f) return null;
    const r = imageRect(c, f);
    return {
      x: Math.min(f.w - 1, Math.max(0, ((clientX - r.left) / r.width) * f.w)),
      y: Math.min(f.h - 1, Math.max(0, ((clientY - r.top) / r.height) * f.h)),
    };
  }, []);

  // ---- keyboard ------------------------------------------------------------------------
  const mapCode = useCallback(
    (code: number | undefined, e: KeyboardEvent): number | undefined => {
      if (code === undefined) return undefined;
      if (isMac && cmdAsCtrl) {
        if (e.code === "MetaLeft") return SC.ctrl;
        if (e.code === "MetaRight") return 0xe01d;
      }
      return code;
    },
    [cmdAsCtrl],
  );

  useEffect(() => {
    if (!viaText) return;
    const c = canvasRef.current;
    const ta = kbRef.current;
    if (!c || !ta) return;
    const kd = (e: KeyboardEvent) => {
      if (phaseRef.current !== "connected") return;
      if (CharacterKeys.composing(e)) {
        const up = charKeys.compose();
        if (up.length) send(up, true);
        return; // not prevented: the text field composes it
      }
      e.preventDefault();
      e.stopPropagation();
      const evs = charKeys.press(e, (code) => mapCode(code, e), kbLayout);
      if (!evs.length) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v") {
        P.clip(sid)
          .catch(() => {})
          .finally(() => send(evs, true));
        return;
      }
      send(evs, true);
    };
    const ku = (e: KeyboardEvent) => {
      if (phaseRef.current !== "connected") return;
      e.stopPropagation();
      const evs = charKeys.release(e, (code) => mapCode(code, e));
      if (evs.length) send(evs, true);
    };
    const blur = () => {
      charKeys.reset();
      ta.value = "";
      send([{ t: "release" }], true);
    };
    const focus = () => {
      if (phaseRef.current === "connected") P.clip(sid).catch(() => {});
    };
    const redirect = () => ta.focus({ preventScroll: true });
    // Already in the session when the mode was switched.
    if (document.activeElement === c) redirect();
    c.addEventListener("focus", redirect);
    ta.addEventListener("keydown", kd);
    ta.addEventListener("keyup", ku);
    ta.addEventListener("blur", blur);
    ta.addEventListener("focus", focus);
    return () => {
      c.removeEventListener("focus", redirect);
      ta.removeEventListener("keydown", kd);
      ta.removeEventListener("keyup", ku);
      ta.removeEventListener("blur", blur);
      ta.removeEventListener("focus", focus);
    };
  }, [viaText, charKeys, mapCode, kbLayout, send, sid, P]);

  // After switching modes in the toolbar, typing goes on in the session.
  useEffect(() => {
    if (phaseRef.current === "connected" && !touchUi) focusInput();
  }, [viaText, touchUi, focusInput]);

  // Which keyboard macOS is reading from decides how two keys are numbered.
  useEffect(() => {
    if (!isMac || touchUi || phase !== "connected") return;
    const check = () => void api.keyboardIsIso().then(setIsoMac).catch(() => {});
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [phase, touchUi]);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c || viaText) return;
    // VNC sends characters unless told to send positions; RDP keys are positions.
    const pos = vnc && kbMode === "scancode" ? { pos: true } : {};
    const onKey = (down: boolean) => (e: KeyboardEvent) => {
      if (phaseRef.current !== "connected") return;
      const code = mapCode(scancodeFor(e), e);
      if (code !== undefined) {
        e.preventDefault();
        e.stopPropagation();
        // Paste: hand the local clipboard to the remote first.
        if (down && e.code === "KeyV" && (e.ctrlKey || e.metaKey)) {
          P.clip(sid)
            .catch(() => {})
            .finally(() => send([{ t: "key", code, down, k: e.key, ...pos }], true));
          return;
        }
        send([{ t: "key", code, down, k: e.key, ...pos }], true);
      } else if (down && e.key.length === 1) {
        e.preventDefault();
        send([{ t: "uni", ch: e.key, down: true }], true);
      }
    };
    const kd = onKey(true);
    const ku = onKey(false);
    const blur = () => send([{ t: "release" }], true);
    const focus = () => {
      if (phaseRef.current === "connected" && !coarse()) P.clip(sid).catch(() => {});
    };
    c.addEventListener("keydown", kd);
    c.addEventListener("keyup", ku);
    c.addEventListener("blur", blur);
    c.addEventListener("focus", focus);
    return () => {
      c.removeEventListener("keydown", kd);
      c.removeEventListener("keyup", ku);
      c.removeEventListener("blur", blur);
      c.removeEventListener("focus", focus);
    };
  }, [mapCode, send, sid, P, vnc, kbMode, viaText]);

  // ---- mouse (precise pointers) ------------------------------------------------------
  const wheelAcc = useRef({ x: 0, y: 0 });
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      if (phaseRef.current !== "connected") return;
      e.preventDefault();
      if (e.ctrlKey && coarse()) return; // pinch on trackpads handled by zoom gestures
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      wheelAcc.current.y += -e.deltaY * k * 1.2;
      wheelAcc.current.x += e.deltaX * k * 1.2;
      const evs: RdpInputEv[] = [];
      for (const axis of ["y", "x"] as const) {
        let v = Math.trunc(wheelAcc.current[axis]);
        while (Math.abs(v) >= 1) {
          const n = Math.max(-240, Math.min(240, v));
          evs.push({ t: "wheel", v: axis === "y", n });
          v -= n;
        }
        wheelAcc.current[axis] -= Math.trunc(wheelAcc.current[axis]);
      }
      if (evs.length) send([...charKeys.modifiers(), ...evs]);
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, [send, charKeys]);

  // ---- touch gestures ------------------------------------------------------------------
  const touches = useRef(new Map<number, { x: number; y: number; sx: number; sy: number; t: number }>());
  const gesture = useRef<{
    kind: "none" | "one" | "two" | "drag";
    moved: boolean;
    startDist: number;
    startZoom: { s: number; x: number; y: number };
    midX: number;
    midY: number;
    longTimer?: number;
    lastTapAt: number;
    scrollAcc: number;
  }>({ kind: "none", moved: false, startDist: 0, startZoom: { s: 1, x: 0, y: 0 }, midX: 0, midY: 0, lastTapAt: 0, scrollAcc: 0 });

  const remoteScale = useCallback(() => {
    // Remote pixels per CSS pixel at the current zoom.
    const c = canvasRef.current;
    const f = fbRef.current;
    if (!c || !f) return 1;
    return f.w / imageRect(c, f).width;
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (phase !== "connected") return;
    const c = e.currentTarget;
    if (e.pointerType !== "touch") {
      focusInput();
      c.setPointerCapture(e.pointerId);
      const p = toRemote(e.clientX, e.clientY);
      if (p) moveTo(p.x, p.y);
      send([...charKeys.modifiers(), { t: "btn", b: e.button, down: true }], true);
      e.preventDefault();
      return;
    }
    e.preventDefault();
    c.setPointerCapture(e.pointerId);
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: Date.now() });
    const g = gesture.current;
    if (touches.current.size === 1) {
      const now = Date.now();
      const tapDrag = now - g.lastTapAt < 300;
      g.kind = tapDrag && touchMode === "trackpad" ? "drag" : "one";
      g.moved = false;
      if (touchMode === "direct") {
        const p = toRemote(e.clientX, e.clientY);
        if (p) {
          moveTo(p.x, p.y);
          setVCursor(p);
        }
        send([{ t: "btn", b: 0, down: true }]);
      } else if (g.kind === "drag") {
        send([{ t: "btn", b: 0, down: true }]);
      } else {
        // Long press = right click.
        window.clearTimeout(g.longTimer);
        g.longTimer = window.setTimeout(() => {
          if (!g.moved && touches.current.size === 1) {
            g.kind = "none";
            send([{ t: "btn", b: 2, down: true }, { t: "btn", b: 2, down: false }], true);
            navigator.vibrate?.(15);
          }
        }, 550);
      }
    } else if (touches.current.size === 2) {
      window.clearTimeout(g.longTimer);
      if (g.kind === "drag" || touchMode === "direct") send([{ t: "btn", b: 0, down: false }]);
      const [a, b] = [...touches.current.values()];
      g.kind = "two";
      g.moved = false;
      g.startDist = Math.hypot(a.x - b.x, a.y - b.y);
      g.startZoom = zoom;
      g.midX = (a.x + b.x) / 2;
      g.midY = (a.y + b.y) / 2;
      g.scrollAcc = 0;
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (phase !== "connected") return;
    if (e.pointerType !== "touch") {
      const p = toRemote(e.clientX, e.clientY);
      if (p) moveTo(p.x, p.y);
      return;
    }
    const t = touches.current.get(e.pointerId);
    if (!t) return;
    const dx = e.clientX - t.x;
    const dy = e.clientY - t.y;
    t.x = e.clientX;
    t.y = e.clientY;
    const g = gesture.current;
    if (Math.hypot(t.x - t.sx, t.y - t.sy) > 8) g.moved = true;
    if (g.kind === "one" || g.kind === "drag") {
      if (touchMode === "direct") {
        const p = toRemote(e.clientX, e.clientY);
        if (p) {
          moveTo(p.x, p.y);
          setVCursor(p);
        }
      } else {
        // Trackpad: relative motion, a little accelerated.
        const k = remoteScale() * (1 + Math.min(2, Math.hypot(dx, dy) / 25));
        const f = fbRef.current;
        if (!f) return;
        const nx = Math.max(0, Math.min(f.w - 1, vCursorRef.current.x + dx * k));
        const ny = Math.max(0, Math.min(f.h - 1, vCursorRef.current.y + dy * k));
        setVCursor({ x: nx, y: ny });
        moveTo(nx, ny);
      }
    } else if (g.kind === "two" && touches.current.size === 2) {
      const [a, b] = [...touches.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const ratio = dist / Math.max(1, g.startDist);
      if (Math.abs(ratio - 1) > 0.08 || zoom.s > 1.01) {
        // Pinch zoom (and pan while zoomed), anchored at the gesture's midpoint.
        g.moved = true;
        const s = Math.max(1, Math.min(5, g.startZoom.s * ratio));
        const stage = stageRef.current!.getBoundingClientRect();
        const ox = g.midX - stage.left;
        const oy = g.midY - stage.top;
        const x = ox - ((ox - g.startZoom.x) * s) / g.startZoom.s + (midX - g.midX);
        const y = oy - ((oy - g.startZoom.y) * s) / g.startZoom.s + (midY - g.midY);
        setZoom(clampZoom({ s, x, y }));
      } else {
        // Two-finger scroll.
        g.scrollAcc += (midY - (g.midY + 0)) * 3;
        g.midY = midY;
        g.midX = midX;
        const n = Math.trunc(g.scrollAcc);
        if (Math.abs(n) >= 30) {
          g.moved = true;
          send([{ t: "wheel", v: true, n: Math.max(-240, Math.min(240, n)) }]);
          g.scrollAcc -= n;
        }
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "touch") {
      if (phase === "connected") send([{ t: "btn", b: e.button, down: false }], true);
      return;
    }
    const g = gesture.current;
    const t = touches.current.get(e.pointerId);
    touches.current.delete(e.pointerId);
    window.clearTimeout(g.longTimer);
    if (phase !== "connected" || !t) return;
    if (touchMode === "direct" && g.kind === "one") {
      send([{ t: "btn", b: 0, down: false }], true);
    } else if (g.kind === "drag") {
      send([{ t: "btn", b: 0, down: false }], true);
      if (!g.moved) send([{ t: "btn", b: 0, down: true }, { t: "btn", b: 0, down: false }], true); // double click
      g.lastTapAt = 0;
    } else if (g.kind === "one" && !g.moved && Date.now() - t.t < 300) {
      send([{ t: "btn", b: 0, down: true }, { t: "btn", b: 0, down: false }], true);
      g.lastTapAt = Date.now();
    } else if (g.kind === "two" && !g.moved && touches.current.size === 1) {
      send([{ t: "btn", b: 2, down: true }, { t: "btn", b: 2, down: false }], true);
    }
    if (touches.current.size === 0) g.kind = "none";
  };

  const clampZoom = (z: { s: number; x: number; y: number }) => {
    const stage = stageRef.current?.getBoundingClientRect();
    if (!stage || z.s <= 1) return { s: 1, x: 0, y: 0 };
    const minX = stage.width - stage.width * z.s;
    const minY = stage.height - stage.height * z.s;
    return { s: z.s, x: Math.min(0, Math.max(minX, z.x)), y: Math.min(0, Math.max(minY, z.y)) };
  };

  // ---- soft keyboard (mobile) --------------------------------------------------------
  const withSticky = useCallback(
    (evs: RdpInputEv[]) => {
      const s = stickyRef.current;
      const mods = [s.ctrl && SC.ctrl, s.alt && SC.alt, s.shift && SC.shift, s.win && SC.win].filter(Boolean) as number[];
      if (!mods.length) return send(evs, true);
      send(
        [
          ...mods.map((code) => ({ t: "key" as const, code, down: true })),
          ...evs,
          ...mods.reverse().map((code) => ({ t: "key" as const, code, down: false })),
        ],
        true,
      );
      setSticky({ ctrl: false, alt: false, shift: false, win: false });
    },
    [send],
  );
  const typeText = useCallback(
    (text: string) => {
      const s = stickyRef.current;
      const anyMod = s.ctrl || s.alt || s.win;
      for (const ch of text) {
        if (ch === "\n") {
          withSticky([{ t: "key", code: SC.enter, down: true }, { t: "key", code: SC.enter, down: false }]);
        } else if (anyMod && /^[a-z0-9]$/i.test(ch)) {
          // Ctrl+C etc. need the physical key, not a Unicode character.
          const code = /[0-9]/.test(ch)
            ? ch === "0"
              ? 0x0b
              : 0x01 + Number(ch)
            : ({ a: 0x1e, b: 0x30, c: 0x2e, d: 0x20, e: 0x12, f: 0x21, g: 0x22, h: 0x23, i: 0x17, j: 0x24, k: 0x25, l: 0x26, m: 0x32, n: 0x31, o: 0x18, p: 0x19, q: 0x10, r: 0x13, s: 0x1f, t: 0x14, u: 0x16, v: 0x2f, w: 0x11, x: 0x2d, y: 0x15, z: 0x2c } as Record<string, number>)[ch.toLowerCase()];
          withSticky([{ t: "key", code, down: true }, { t: "key", code, down: false }]);
        } else {
          withSticky([{ t: "uni", ch, down: true }]);
        }
      }
    },
    [withSticky],
  );

  useEffect(() => {
    const ta = kbRef.current;
    if (!ta) return;
    const onBefore = (e: InputEvent) => {
      if (phaseRef.current !== "connected") return;
      switch (e.inputType) {
        case "insertText":
        case "insertReplacementText":
          if (e.data) typeText(e.data);
          e.preventDefault();
          break;
        case "insertLineBreak":
        case "insertParagraph":
          typeText("\n");
          e.preventDefault();
          break;
        case "deleteContentBackward":
          withSticky([{ t: "key", code: SC.backspace, down: true }, { t: "key", code: SC.backspace, down: false }]);
          e.preventDefault();
          break;
        case "deleteContentForward":
          withSticky([{ t: "key", code: SC.del, down: true }, { t: "key", code: SC.del, down: false }]);
          e.preventDefault();
          break;
        default:
          break;
      }
    };
    const onCompEnd = (e: CompositionEvent) => {
      if (e.data) typeText(e.data);
      ta.value = "";
    };
    // Hardware keys typed while the hidden field has focus (Bluetooth keyboards).
    // On a computer in "characters" mode the handler above has them.
    const onKeyDown = (e: KeyboardEvent) => {
      if (viaTextRef.current) return;
      if (phaseRef.current !== "connected" || e.isComposing) return;
      const code = scancodeFor(e);
      if (code !== undefined && (e.key.length !== 1 || e.ctrlKey || e.altKey || e.metaKey)) {
        e.preventDefault();
        send([{ t: "key", code: mapCode(code, e) ?? code, down: true, k: e.key }], true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (viaTextRef.current) return;
      const code = scancodeFor(e);
      if (code !== undefined && (e.key.length !== 1 || e.ctrlKey || e.altKey || e.metaKey)) {
        e.preventDefault();
        send([{ t: "key", code: mapCode(code, e) ?? code, down: false, k: e.key }], true);
      }
    };
    ta.addEventListener("beforeinput", onBefore as EventListener);
    ta.addEventListener("compositionend", onCompEnd);
    ta.addEventListener("keydown", onKeyDown);
    ta.addEventListener("keyup", onKeyUp);
    return () => {
      ta.removeEventListener("beforeinput", onBefore as EventListener);
      ta.removeEventListener("compositionend", onCompEnd);
      ta.removeEventListener("keydown", onKeyDown);
      ta.removeEventListener("keyup", onKeyUp);
    };
  }, [typeText, withSticky, send, mapCode]);

  const toggleKeyboard = () => {
    const ta = kbRef.current;
    if (!ta) return;
    if (kbOpen) {
      ta.blur();
      setKbOpen(false);
    } else {
      ta.value = "";
      ta.focus();
      setKbOpen(true);
    }
  };

  async function pasteText() {
    const text = window.prompt("Text to send to the remote clipboard (then paste there with Ctrl+V):");
    if (text) {
      await P.clip(sid, text).catch(() => {});
      setNotice("Sent to the remote clipboard");
    }
  }

  async function trustCert() {
    if (!cert) return;
    await api.rdpTrustCert(cert.host_key, cert.fingerprint);
    setCert(null);
    connect(lastReq.current ?? undefined);
  }

  async function submitCred() {
    const target = saved;
    if (vnc) {
      if (target && credSave) await api.vncProfileSave({ ...(target as VncProfile), user: credUser }, credPass);
      else if (!target) setAdhoc((a) => ({ ...a, user: credUser }));
      connect({ password: credPass, user: credUser });
    } else if (cred?.gateway) {
      if (target && credSave) await api.rdpProfileSave({ ...target, gateway_user: credUser || target.gateway_user }, null, credPass);
      connect({ ...(lastReq.current ?? {}), gatewayPassword: credPass });
    } else {
      if (target && credSave) await api.rdpProfileSave({ ...target, user: credUser || target.user }, credPass);
      else if (!target) setAdhoc((a) => ({ ...a, user: credUser }));
      connect({ password: credPass, user: credUser });
    }
    setCredPass("");
  }

  // Notices fade out.
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(""), 2500);
    return () => window.clearTimeout(t);
  }, [notice]);

  const live = phase === "connected" || phase === "connecting";
  const canvasCursor = touchUi ? "none" : cursorHidden ? "none" : cursorUrl ? `url(${cursorUrl.url}) ${cursorUrl.hx} ${cursorUrl.hy}, default` : "default";
  const scaleStyle: React.CSSProperties =
    fitMode || !fb
      ? { width: "100%", height: "100%", objectFit: "contain" }
      : { width: fb.w / pixelRatio(proto, (saved as RdpProfile | null) ?? null), height: fb.h / pixelRatio(proto, (saved as RdpProfile | null) ?? null) };

  const vcPos = (() => {
    const c = canvasRef.current;
    const st = stageRef.current;
    if (!c || !fb || !st) return null;
    const r = imageRect(c, fb);
    const s = st.getBoundingClientRect();
    return { left: r.left - s.left + (vCursor.x / fb.w) * r.width, top: r.top - s.top + (vCursor.y / fb.h) * r.height };
  })();

  return (
    <div className="rdp-panel">
      {phase === "connected" && (
        <div className="rdp-toolbar">
          <span
            className="rdp-status"
            title={stats ? `${fb ? `${fb.w}×${fb.h} · ` : ""}${stats.fps} fps · ${stats.kbps >= 1024 ? `${(stats.kbps / 1024).toFixed(1)} MB/s` : `${stats.kbps} KB/s`}${trace ? `\n${trace}` : ""}${audio ? `\n${audio}` : ""}` : undefined}
          >
            <span className="dot ok" /> {maskText(label)}
          </span>
          <span className="rdp-spacer" />
          {touchUi && (
            <>
              <button className={"ghost sm" + (kbOpen ? " active" : "")} onClick={toggleKeyboard} title="Keyboard">
                <Icon name="keyboard" size={15} />
              </button>
              {(["ctrl", "alt", "shift", "win"] as const).map((k) => (
                <button
                  key={k}
                  className={"ghost sm rdp-mod" + (sticky[k] ? " active" : "")}
                  onClick={() => setSticky((s) => ({ ...s, [k]: !s[k] }))}
                >
                  {k === "win" ? "Win" : k[0].toUpperCase() + k.slice(1)}
                </button>
              ))}
              <button className="ghost sm" onClick={() => withSticky([{ t: "key", code: SC.esc, down: true }, { t: "key", code: SC.esc, down: false }])}>
                Esc
              </button>
              <button className="ghost sm" onClick={() => withSticky([{ t: "key", code: SC.tab, down: true }, { t: "key", code: SC.tab, down: false }])}>
                Tab
              </button>
            </>
          )}
          {!touchUi && (
            <button className="ghost sm" onClick={() => tapKey(SC.win)} title={vnc ? "Super (Windows / Command) key" : "Windows key (Start)"}>
              {vnc ? "Super" : "Win"}
            </button>
          )}
          {saved && (
            <div className="rdp-fkeys" ref={displayRef}>
              <button
                className={"ghost sm" + (displayOpen ? " active" : "")}
                onClick={(e) => {
                  placeMenu(e);
                  setDisplayOpen((v) => !v);
                }}
                title={vnc ? "Picture quality (reconnects to apply)" : "Resolution, keyboard layout & sound (reconnects to apply)"}
              >
                <Icon name="monitor" size={15} />
              </button>
              {displayOpen && (
                <div className="rdp-display-menu" style={menuAt}>
                  {vnc ? (
                    <>
                      <label>
                        Picture quality
                        <select
                          value={(saved as unknown as VncProfile).quality || "medium"}
                          onChange={(e) => applyDisplay({ quality: e.target.value === "medium" ? null : e.target.value } as Partial<RdpProfile>)}
                        >
                          {VNC_QUALITIES.map(([v, l]) => (
                            <option key={v} value={v}>
                              {l}
                            </option>
                          ))}
                        </select>
                      </label>
                      <small>Saved to this connection; the session reconnects to apply it.</small>
                    </>
                  ) : (
                    <>
                      <label>
                        Resolution
                        <select
                          value={saved.resolution || "fit"}
                          onChange={(e) => applyDisplay({ resolution: e.target.value === "fit" ? null : e.target.value })}
                        >
                          {RESOLUTIONS.map((r) => (
                            <option key={r} value={r}>
                              {r === "fit" ? "Fit the window" : r.replace("x", " × ")}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Remote keyboard layout
                        <select value={saved.keyboard_layout ?? ""} onChange={(e) => applyDisplay({ keyboard_layout: e.target.value || null })}>
                          <option value="">Remote computer's default</option>
                          {RDP_LAYOUTS.map(([id, name]) => (
                            <option key={id} value={id}>
                              {name}
                            </option>
                          ))}
                        </select>
                      </label>
                      {/* No RDP audio on Android: the native backend needs API 26+ (see rdp_audio.rs). */}
                      {!/Android/i.test(navigator.userAgent) && (
                        <label className="check-row">
                          <input type="checkbox" checked={!!saved.audio} onChange={(e) => applyDisplay({ audio: e.target.checked })} />
                          <span>Play the remote sound here</span>
                        </label>
                      )}
                      {saved.audio && !/Android/i.test(navigator.userAgent) && (
                        <label>
                          <span className="rdp-volume-head">
                            Volume
                            <button className="ghost sm" onClick={() => setVolume(volume === 0 ? 100 : 0)} title={volume === 0 ? "Unmute" : "Mute"}>
                              {volume === 0 ? "Unmute" : "Mute"}
                            </button>
                            <span>{volume}%</span>
                          </span>
                          <input type="range" min={0} max={100} step={5} value={volume} onChange={(e) => setVolume(+e.target.value)} />
                        </label>
                      )}
                      <small>Resolution, layout and sound on/off are saved to this connection and reconnect the session; volume applies at once.</small>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          {!touchUi && (
            <select
              className="rdp-kbmode"
              value={kbMode}
              onChange={(e) => void setKeyboard(e.target.value as KeyboardMode)}
              title={
                "How keys are sent. Characters: what your keyboard shows is what gets typed, whatever the remote layout. " +
                "Key positions: the remote layout decides."
              }
              aria-label="Keyboard mode"
            >
              {KEYBOARD_MODES.map(([v]) => (
                <option key={v} value={v}>
                  {KEYBOARD_SHORT[v]}
                </option>
              ))}
            </select>
          )}
          <button className="ghost sm" onClick={() => chord([SC.ctrl, SC.alt, SC.del])} title="Send Ctrl+Alt+Del">
            Ctrl+Alt+Del
          </button>
          <div className="rdp-fkeys">
            <button
              className={"ghost sm" + (fkeys ? " active" : "")}
              onClick={(e) => {
                placeMenu(e);
                setFkeys((v) => !v);
              }}
              title="Function & navigation keys"
            >
              F…
            </button>
            {fkeys && (
              <div className="rdp-fkeys-menu" style={menuAt} onMouseLeave={() => setFkeys(false)}>
                {Array.from({ length: 12 }, (_, i) => (
                  <button key={i} className="ghost sm" onClick={() => withSticky([{ t: "key", code: SC.f(i + 1), down: true }, { t: "key", code: SC.f(i + 1), down: false }])}>
                    F{i + 1}
                  </button>
                ))}
                {(
                  [
                    ["↑", SC.up],
                    ["↓", SC.down],
                    ["←", SC.left],
                    ["→", SC.right],
                    ["Home", SC.home],
                    ["End", SC.end],
                    ["PgUp", SC.pgup],
                    ["PgDn", SC.pgdn],
                    ["Del", SC.del],
                  ] as [string, number][]
                ).map(([n, code]) => (
                  <button key={n} className="ghost sm" onClick={() => withSticky([{ t: "key", code, down: true }, { t: "key", code, down: false }])}>
                    {n}
                  </button>
                ))}
                <button className="ghost sm" onClick={() => chord([SC.alt, SC.tab])}>
                  Alt+Tab
                </button>
                <button className="ghost sm" onClick={() => chord([SC.alt, 0x3e])}>
                  Alt+F4
                </button>
                {!vnc && (
                  <button className="ghost sm" onClick={() => chord([SC.ctrl, SC.shift, SC.esc])}>
                    Task Manager
                  </button>
                )}
              </div>
            )}
          </div>
          {touchUi ? (
            <>
              <button className="ghost sm" onClick={pasteText} title="Send text to the remote clipboard">
                <Icon name="paste" size={14} />
              </button>
              <button
                className="ghost sm"
                onClick={() => {
                  const m = touchMode === "trackpad" ? "direct" : "trackpad";
                  setTouchMode(m);
                  localStorage.setItem(TOUCH_MODE_KEY, m);
                }}
                title="Touch: trackpad (move a cursor) or direct (tap where you touch)"
              >
                {touchMode === "trackpad" ? "Trackpad" : "Direct"}
              </button>
              {zoom.s > 1 && (
                <button className="ghost sm" onClick={() => setZoom({ s: 1, x: 0, y: 0 })}>
                  1×
                </button>
              )}
            </>
          ) : (
            <>
              {isMac && (
                <button
                  className={"ghost sm" + (cmdAsCtrl ? " active" : "")}
                  onClick={() => {
                    localStorage.setItem(CMD_AS_CTRL_KEY, cmdAsCtrl ? "0" : "1");
                    setCmdAsCtrl(!cmdAsCtrl);
                  }}
                  title="⌘ acts as Ctrl on the remote computer (⌘C / ⌘V copy and paste)"
                >
                  ⌘=Ctrl
                </button>
              )}
              {(vnc ? (saved ?? adhoc).resolution !== "fit" : (saved ?? adhoc).resolution && (saved ?? adhoc).resolution !== "fit") && (
                <button className="ghost sm" onClick={() => setFitMode((v) => !v)} title="Scale to fit / actual size">
                  {fitMode ? "Fit" : "1:1"}
                </button>
              )}
            </>
          )}
          <button className="ghost sm" onClick={disconnect} title={vnc ? "Disconnect" : "Disconnect (the remote session keeps running)"}>
            <Icon name="power" size={14} />
          </button>
        </div>
      )}

      <div className="rdp-stage" ref={stageRef}>
        <div
          className="rdp-zoom"
          style={{ transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`, visibility: live || fb ? "visible" : "hidden" }}
        >
          <canvas
            ref={canvasRef}
            className="rdp-canvas"
            tabIndex={0}
            style={{ ...scaleStyle, cursor: canvasCursor, opacity: phase === "connected" ? 1 : 0.35 }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onContextMenu={(e) => e.preventDefault()}
          />
        </div>
        {touchUi && phase === "connected" && touchMode === "trackpad" && vcPos && !cursorHidden && (
          <div
            className="rdp-vcursor"
            style={{
              left: vcPos.left - (cursorUrl ? cursorUrl.hx : 0),
              top: vcPos.top - (cursorUrl ? cursorUrl.hy : 0),
              backgroundImage: cursorUrl ? `url(${cursorUrl.url})` : undefined,
            }}
          />
        )}
        <textarea
          ref={kbRef}
          className="rdp-kb"
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          onBlur={() => setKbOpen(false)}
          aria-hidden
        />

        {phase === "connecting" && (
          <div className="rdp-overlay">
            <div className="rdp-spinner" />
            <div>{status ? maskText(status) : "Connecting…"}</div>
            <button className="ghost sm" onClick={disconnect}>
              Cancel
            </button>
          </div>
        )}
        {phase === "connected" && status && <div className="rdp-banner">{maskText(status)}</div>}
        {notice && <div className="rdp-toast">{maskText(notice)}</div>}

        {cert && (
          <div className="rdp-overlay">
            <div className="rdp-dialog">
              <h3>
                <Icon name="lock" size={16} /> {cert.previous ? "The certificate changed" : "Verify this computer"}
              </h3>
              <p>
                {cert.previous ? (
                  <>
                    <b className="pv-endpoint">{maskText(cert.host_key)}</b> now presents a different certificate than the one you trusted. This happens
                    after a reinstall or certificate renewal — or if someone is intercepting the connection.
                  </>
                ) : (
                  <>
                    <b className="pv-endpoint">{maskText(cert.host_key)}</b> uses a certificate that isn't signed by a trusted authority (normal for
                    Remote Desktop). Compare its fingerprint with the server's before trusting it.
                  </>
                )}
              </p>
              <code className="rdp-fp">{cert.fingerprint}</code>
              {cert.previous && (
                <>
                  <small>Previously trusted:</small>
                  <code className="rdp-fp old">{cert.previous}</code>
                </>
              )}
              <details>
                <summary>Details</summary>
                <small>{cert.detail}</small>
              </details>
              <div className="rdp-dialog-actions">
                <button className="ghost" onClick={() => setCert(null)}>
                  Cancel
                </button>
                <button className={cert.previous ? "danger" : "primary"} onClick={trustCert}>
                  Trust &amp; connect
                </button>
              </div>
            </div>
          </div>
        )}

        {cred && (
          <div className="rdp-overlay">
            <form
              className="rdp-dialog"
              onSubmit={(e) => {
                e.preventDefault();
                submitCred();
              }}
            >
              <h3>
                <Icon name="user" size={16} /> {cred.gateway ? "RD Gateway sign-in" : vnc ? "VNC sign-in" : "Sign in"}
              </h3>
              <p className="muted">{maskText(cred.message)}</p>
              <label>
                User name{" "}
                <small>{vnc ? "— only for a Mac (Screen Sharing); leave empty for a VNC password" : "— DOMAIN\\user, user@domain or a local account"}</small>
                <input value={credUser} onChange={(e) => setCredUser(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
              </label>
              <label>
                Password
                <input type="password" value={credPass} onChange={(e) => setCredPass(e.target.value)} autoFocus />
              </label>
              {saved && (
                <label className="check">
                  <input type="checkbox" checked={credSave} onChange={(e) => setCredSave(e.target.checked)} /> Save in the
                  keychain
                </label>
              )}
              <div className="rdp-dialog-actions">
                <button type="button" className="ghost" onClick={() => setCred(null)}>
                  Cancel
                </button>
                <button type="submit" className="primary" disabled={!credPass}>
                  Connect
                </button>
              </div>
            </form>
          </div>
        )}

        {(phase === "idle" || phase === "closed") && !cert && !cred && (
          <ConnectLauncher
            overlay={!!fb}
            icon={vnc ? "screenShare" : "monitor"}
            title={vnc ? "VNC" : "Remote Desktop"}
            presets={presets}
            folders={folders}
            presetLabel="Choose a saved computer…"
            selectedId={selectedId}
            onSelect={setSelectedId}
            onConnect={() => connect()}
            connecting={false}
            manualOpen={manualOpen}
            onToggleManual={() => setManualOpen((v) => !v)}
            error={error}
            errorAction={
              saved && onEdit ? (
                <button className="ghost sm" onClick={() => onEdit(saved)}>
                  <Icon name="edit" size={13} /> Edit connection
                </button>
              ) : undefined
            }
          >
            <form
              className="rdp-adhoc"
              onSubmit={(e) => {
                e.preventDefault();
                setSelectedId("");
                connect();
              }}
            >
              <div className="row">
                <label className="grow">
                  Computer
                  <input
                    value={adhoc.host}
                    onChange={(e) => setAdhoc({ ...adhoc, host: e.target.value })}
                    placeholder={vnc ? "mac.local or 10.0.0.5" : "server.example.com or 10.0.0.5"}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </label>
                <label style={{ width: 90 }}>
                  Port
                  <input
                    value={String(adhoc.port || "")}
                    onChange={(e) => setAdhoc({ ...adhoc, port: Number(e.target.value.replace(/\D/g, "")) || 0 })}
                    inputMode="numeric"
                  />
                </label>
              </div>
              <div className="row">
                <label className="grow">
                  {vnc ? "Mac user (optional)" : "User name"}
                  <input
                    value={adhoc.user}
                    onChange={(e) => setAdhoc({ ...adhoc, user: e.target.value })}
                    placeholder={vnc ? "only for macOS Screen Sharing" : "DOMAIN\\user"}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </label>
                <label className="grow">
                  Password
                  <input type="password" value={adhocPass} onChange={(e) => setAdhocPass(e.target.value)} />
                </label>
              </div>
              {sshProfiles.length > 0 && (
                <label>
                  Through SSH host
                  <select
                    value={adhoc.via_ssh_profile_id ?? ""}
                    onChange={(e) => setAdhoc({ ...adhoc, via_ssh_profile_id: e.target.value || null })}
                  >
                    <option value="">— direct —</option>
                    {sshProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name || redactText(`${p.user}@${p.host}`)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {vnc && !adhoc.via_ssh_profile_id && (
                <small className="muted">VNC isn't encrypted — go through an SSH host for anything outside your own network.</small>
              )}
              <button type="submit" disabled={!adhoc.host.trim()}>
                <Icon name="play" size={14} /> Connect
              </button>
            </form>
          </ConnectLauncher>
        )}
      </div>
    </div>
  );
}
