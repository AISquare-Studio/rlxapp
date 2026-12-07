import process from "node:process";
import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";
import pkg from "./package.json" with { type: "json" };

// Set by `tauri dev` when targeting a device on the network (mobile); unset on desktop.
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/ and https://v2.tauri.app/start/frontend/vite/
export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  // Keep Rust compiler output visible when running under `tauri dev`.
  clearScreen: false,
  server: {
    // Tauri's devUrl points at this port, so fail instead of silently picking another.
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: {
      ignored: ["**/src-tauri/**", "**/deprecated/**"],
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.mjs", "e2e/native/**/*.test.mjs"],
    // The general-user app's code and tests are kept in deprecated/, out of every run (deprecated/README.md).
    exclude: [...configDefaults.exclude, "deprecated/**"],
    // Vitest stubs CSS imports by default; the theme and repo tests read these files with `?raw`.
    css: { include: [/src\/theme\/tokens\.css/, /src\/App\.css/, /src\/theme\/fixtures\/.+\.css/] },
  },
});
