/**
 * The `toodo-server` the app talks to. The app a server serves reaches that server with relative URLs. The app built
 * for the relay (`VITE_TOODO_RELAY` names the relay; https://app.toodo.dev serves it) reaches a host through an
 * end-to-end session of `toodo-relay/1` (docs/relay.md) instead: the host is the one a link names with `#host=<hostId>`
 * (the pairing QR code, the link Settings shows while remote access is on, or the one a sign-in on toodo.dev opens),
 * kept in local storage, and the app's local storage keys are that host's own.
 */
import { type ClientSession, connectSession, type ConnectOptions } from "@/lib/relay/session";
import { HOST_ID_PATTERN } from "@/lib/relay/wire";
import { RELAY_APP } from "@/lib/remote-access";

export interface Server {
  /** The local storage key of `name` for this server. */
  key(name: string): string;
  /** `fetch` for `path` (starting with "/") on the server. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** The local storage key of the host the app built for the relay reaches. */
const HOST_KEY = "toodo-relay-host";

/** How long opening a session may take before the host counts as unreachable. */
const CONNECT_TIMEOUT_MS = 15_000;

/** The host id a link's `hash` names (`#host=<id>`, also after a pairing code: `#pair=<code>&host=<id>`), if any. */
export function hostIn(hash: string): string | null {
  const id = new URLSearchParams(hash.replace(/^#/, "")).get("host");
  return id !== null && HOST_ID_PATTERN.test(id) ? id : null;
}

/** The link that opens the app built for the relay at `hostId`. */
export function relayLink(hostId: string): string {
  return `${RELAY_APP}/#host=${hostId}`;
}

function failure(error: unknown): TypeError {
  // `connection.ts` takes a TypeError for an unreachable server, as `fetch` throws it.
  return new TypeError(`could not reach the host through the relay: ${error instanceof Error ? error.message : String(error)}`, {
    cause: error,
  });
}

/**
 * The host `hostId` through `relay`: one session at a time, opened on the first request and again after it closed.
 * A request that cannot reach the host rejects with a TypeError; an aborted one with its signal's reason.
 */
export function relayedServer(
  relay: string,
  hostId: string,
  connect: (options: ConnectOptions) => Promise<ClientSession> = connectSession,
): Server {
  let session: Promise<ClientSession> | null = null;
  const open = (): Promise<ClientSession> => {
    if (session !== null) return session;
    const opening = new Promise<ClientSession>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no session within ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS);
      connect({ relay, hostId }).then(
        (opened) => {
          clearTimeout(timer);
          // A session that came after the wait was given up is not used.
          if (session === opening) resolve(opened);
          else opened.close();
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
    session = opening;
    opening.catch(() => {
      if (session === opening) session = null;
    });
    return opening;
  };
  const current = async (signal: AbortSignal | undefined): Promise<ClientSession> => {
    const opening = open();
    const opened = await (signal === undefined
      ? opening
      : Promise.race([
          opening,
          new Promise<never>((_, reject) => {
            signal.throwIfAborted();
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]));
    if (opened.closed === undefined) return opened;
    if (session === opening) session = null;
    return open();
  };
  return {
    key: (name) => `relay:${hostId}:${name}`,
    async fetch(path, init = {}) {
      const signal = init.signal ?? undefined;
      try {
        const opened = await current(signal);
        return await opened.fetch({
          path,
          ...(init.method === undefined ? {} : { method: init.method }),
          ...(init.headers === undefined ? {} : { headers: init.headers }),
          ...(init.body === undefined ? {} : { body: init.body }),
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw failure(error);
      }
    },
  };
}

/** The server that serves this app, reached with relative URLs. */
const servingServer: Server = {
  key: (name) => name,
  fetch: (path, init) => fetch(path, init),
};

/** The relay the app was built for, or null for the app a server serves. */
const relay: string | null = import.meta.env.VITE_TOODO_RELAY || null;

/** The host the app built for the relay reaches: the one the link names, else the one it reached before. */
function chosenHost(): string | null {
  const linked = hostIn(location.hash);
  if (linked !== null) localStorage.setItem(HOST_KEY, linked);
  return linked ?? localStorage.getItem(HOST_KEY);
}

/** The host id this app reaches through the relay, or null for the app a server serves. */
export const relayHost: string | null = relay === null ? null : chosenHost();

/** Whether the app was built for the relay and no link has named its host yet. */
export const needsRelayHost = relay !== null && relayHost === null;

/** Keeps `hostId` as the host the app built for the relay reaches; the app reloads to reach it. */
export function chooseRelayHost(hostId: string): void {
  localStorage.setItem(HOST_KEY, hostId);
}

/**
 * The one-time grant a sign-in on toodo.dev hands the app built for the relay with its link (`#host=<id>&grant=<grant>`),
 * taken out of the address at once so it is neither kept in the history nor shared with the link.
 */
function takeGrant(): string | null {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const grant = params.get("grant");
  if (grant === null) return null;
  params.delete("grant");
  history.replaceState(history.state, "", `${location.pathname}${location.search}${params.size > 0 ? `#${params}` : ""}`);
  return /^[0-9a-f]{64}$/.test(grant) ? grant : null;
}

/** The grant this page was opened with, which signs this browser in to the host it names; null for any other page. */
export const accountGrant: string | null = relayHost === null ? null : takeGrant();

/** The server this app talks to. A relay build without a host has none: it shows only `RelayHostForm`. */
export const activeServer: Server = relay !== null && relayHost !== null ? relayedServer(relay, relayHost) : servingServer;
