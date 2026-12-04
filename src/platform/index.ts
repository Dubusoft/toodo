/** The runtime the web app runs in, picked once on first use. */
import { createCapacitorPlatform } from "@/platform/capacitor";
import { createTauriPlatform } from "@/platform/tauri";
import type { Platform, PlatformKind } from "@/platform/types";
import { createWebPlatform } from "@/platform/web";

export type * from "@/platform/types";
export { isDoriFloatWindow, PlatformError } from "@/platform/types";

export function detectPlatformKind(win: Window = window): PlatformKind {
  if (win.__TAURI_INTERNALS__) return "tauri";
  if (win.Capacitor?.isNativePlatform?.()) return "capacitor";
  return "web";
}

function createPlatform(win: Window): Platform {
  switch (detectPlatformKind(win)) {
    case "tauri":
      return createTauriPlatform(win.__TAURI_INTERNALS__!);
    case "capacitor":
      return createCapacitorPlatform(win.Capacitor!);
    case "web":
      return createWebPlatform();
  }
}

let current: Platform | undefined;

/** This runtime's `Platform`, created on the first member read so the shell's globals are in place. */
export const platform: Platform = new Proxy({} as Platform, {
  get: (_target, key) => Reflect.get((current ??= createPlatform(window)), key),
});
