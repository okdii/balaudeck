import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { execSync } from "node:child_process";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// Short git commit the build was made from — shown in the About dialog so a
// given install can be traced back to a commit. Falls back to "dev".
function buildHash(): string {
  try {
    const h = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain", { encoding: "utf8" }).trim().length > 0;
    return dirty ? `${h}+` : h;
  } catch {
    return "dev";
  }
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],
  define: {
    __BUILD_HASH__: JSON.stringify(buildHash()),
    // Self-updater is for direct .dmg/.msi builds only. Store builds (Mac App
    // Store / Play) set BALAUDECK_STORE_BUILD=1 to compile it out of the UI —
    // self-updating binaries are disallowed there.
    // @ts-expect-error process is a nodejs global
    __UPDATER_ENABLED__: JSON.stringify(process.env.BALAUDECK_STORE_BUILD !== "1"),
  },

  // The app's floor is iOS 15 / macOS 12 WKWebView (Safari 15) and Android
  // System WebView. Vite 8's default target (Safari 16.4 / Chrome 111) would let
  // newer syntax through untranspiled, so pin it to what we actually support.
  build: {
    target: ["es2020", "safari15", "chrome100"],
  },
  // pdf.js starts its worker as a module worker ({ type: "module" }).
  worker: {
    format: "es",
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
