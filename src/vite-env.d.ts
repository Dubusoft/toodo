/// <reference types="vite/client" />

/** The app's version, fixed at build time: `TOODO_VERSION` when set, else the `version` of `package.json`, e.g. `2.0.1-dev.470`. */
declare const __TOODO_VERSION__: string;

interface ImportMetaEnv {
  /** The relay the app built for https://app.toodo.dev reaches its host through, e.g. `wss://relay.toodo.dev`. */
  readonly VITE_TOODO_RELAY?: string;
}
