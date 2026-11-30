/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The relay the app built for https://app.toodo.dev reaches its host through, e.g. `wss://relay.toodo.dev`. */
  readonly VITE_TOODO_RELAY?: string;
}
