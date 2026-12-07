/// <reference types="vitest/config" />
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { pwa } from "./vite-pwa.ts";

/** Where `npm run dev` forwards API and MCP requests: a running `toodo-server`. */
const server = process.env.TOODO_SERVER ?? "http://127.0.0.1:47616";

/** The app's version: `TOODO_VERSION` when CI sets it for the channel, else the `version` of `package.json`. */
const version =
  process.env.TOODO_VERSION ||
  (JSON.parse(readFileSync(path.resolve(import.meta.dirname, "package.json"), "utf8")) as { version: string }).version;

/**
 * `vite build --mode shell` (`npm run build:shell`) builds the app the native shells bundle (Tauri 2 desktop,
 * Capacitor mobile): the same `dist-web`, with relative asset URLs because the page loads from `tauri://` or
 * `capacitor://`, not from the root of a server. `pwa()` stays on: `src/main.tsx` registers the service worker only
 * on the web, so the shell never runs it. The page's origin is the bundle, not a `toodo-server`, so `src/web/server.ts`
 * would send relative requests to the bundle; the shell must build with `VITE_TOODO_RELAY` (the relay build, which
 * reaches the host a `#host=<id>` link names) or otherwise provide a server. This mode adds no server selection.
 */
export default defineConfig(({ mode }) => ({
  ...(mode === "shell" ? { base: "./" } : {}),
  define: { __TOODO_VERSION__: JSON.stringify(version) },
  plugins: [react(), tailwindcss(), pwa()],
  resolve: {
    alias: [{ find: "@", replacement: path.resolve(import.meta.dirname, "./src") }],
  },
  build: {
    // `toodo-server`, the release package, CI, and the E2E tests serve this directory.
    outDir: "dist-web",
  },
  server: {
    // `ws` passes the pane view's WebSocket through; the Host header stays the dev server's,
    // which is what the server compares the Origin with.
    proxy: { "/api": { target: server, ws: true }, "/mcp": server },
  },

  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    // scripts/ and npm/ hold the release tooling; their tests set the node environment.
    include: ["src/**/*.{test,spec}.{ts,tsx}", "scripts/**/*.test.ts", "npm/**/*.test.ts"],
  },
}));
