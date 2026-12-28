/**
 * The `toodo-server` the app talks to. The app a server serves reaches that server with relative URLs. The app built
 * for the relay (`VITE_TOODO_RELAY` names the relay; the origins in `RELAY_APPS` serve it) reaches a host through an
 * end-to-end session of `toodo-relay/1` (docs/relay.md) instead: the host is the one a link names with `#host=<hostId>`
 * (the pairing QR code, the app link `toodo remote status` prints, or the one a sign-in on toodo.dev opens),
 * kept in local storage, and the app's local storage keys are that host's own. When the host advertises direct
 * endpoints (its listener of the same protocol on loopback or the LAN, learned from `GET /api/host`), the session is
 * opened there first and through the relay only if none connects soon. In a native shell the OS hands the app
 * such a link (`followOpenedLinks`). In demo mode (`enterDemo`) the app talks to the demo server instead, which holds
 * sample data in memory and needs no network (`src/web/demo/`).
 */
import { type ClientSession, connectSession, type ConnectOptions } from "@/lib/relay/session";
import { HOST_ID_PATTERN } from "@/lib/relay/wire";
import { platform, type Platform } from "@/platform";
import { demoServer } from "@/web/demo/server";
import { sharedStream } from "@/web/shared-streams";
import { isSharedPath } from "@/web/stream-hub";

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

/** How long the direct endpoints of a host have to open a session before the relay is tried as well. */
export const DIRECT_HEAD_START_MS = 1000;

/** The local storage key name (under `Server.key`) of the direct endpoints of a host. */
const DIRECT_KEY = "toodo-direct";

/**
 * Whether `hostname` is an IPv4 literal on loopback or a private network: the ranges the host's direct listener accepts
 * peers from (`isPrivateNetwork` in `server/src/http/auth.ts`), so the app dials only addresses it can serve.
 */
function isLocalIPv4(hostname: string): boolean {
  const octets = hostname.split(".");
  if (octets.length !== 4 || !octets.every((octet) => /^\d{1,3}$/.test(octet))) return false;
  const [a = 0, b = 0] = octets.map(Number);
  return (
    a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * The direct endpoints in `value`: the base URLs of a host's direct listener, `ws:` or `wss:` with no path beyond "/",
 * as `ws://<host:port>`, whose host is an IPv4 address on loopback or a private network (the host advertises no other).
 * Anything else is ignored, so a malformed list or entry, or a public address or name, never reaches `connect`.
 */
function directEndpoints(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry !== "string" || !URL.canParse(entry)) return [];
    const url = new URL(entry);
    const bare = url.pathname === "/" && url.search === "" && url.hash === "" && url.username === "" && url.password === "";
    const direct = (url.protocol === "ws:" || url.protocol === "wss:") && bare && isLocalIPv4(url.hostname);
    return direct ? [`${url.protocol}//${url.host}`] : [];
  });
}

/**
 * Whether a page may dial `endpoint` and stay secure: a browser page served over https treats a `ws:` socket to anything
 * but loopback as mixed content and marks the whole page "Not secure", so there only `wss:` and loopback endpoints are
 * dialed. `securePage` is false for the native shells and for pages served over http, which dial every endpoint.
 */
function dialable(endpoint: string, securePage: boolean): boolean {
  if (!securePage) return true;
  const url = new URL(endpoint);
  return url.protocol === "wss:" || url.hostname.startsWith("127.");
}

/** The direct endpoints kept under `storageKey`, or none when nothing valid is kept there. */
function storedEndpoints(storageKey: string): string[] {
  const stored = localStorage.getItem(storageKey);
  if (stored === null) return [];
  try {
    return directEndpoints(JSON.parse(stored));
  } catch {
    return [];
  }
}

/**
 * The first session to open to `hostId`: every direct endpoint is tried at once, and the relay after
 * `DIRECT_HEAD_START_MS`, or as soon as every direct attempt has failed. Each session that opens after the first is
 * closed when it arrives. When every attempt fails, this rejects with the relay attempt's error, the one that says
 * whether the host is online at all. Without direct endpoints, only the relay is tried.
 */
function firstSession(
  connect: (options: ConnectOptions) => Promise<ClientSession>,
  relay: string,
  hostId: string,
  endpoints: string[],
): Promise<ClientSession> {
  if (endpoints.length === 0) return connect({ relay, hostId });
  return new Promise<ClientSession>((resolve, reject) => {
    let won = false;
    let relayStarted = false;
    let directLeft = endpoints.length;
    let pending = endpoints.length + 1;
    let relayError: unknown;
    const arrived = (opened: ClientSession) => {
      if (won) return opened.close();
      won = true;
      clearTimeout(headStart);
      resolve(opened);
    };
    const failed = () => {
      pending -= 1;
      if (pending === 0) reject(relayError);
    };
    const startRelay = () => {
      clearTimeout(headStart);
      if (relayStarted || won) return;
      relayStarted = true;
      connect({ relay, hostId }).then(arrived, (error: unknown) => {
        relayError = error;
        failed();
      });
    };
    const headStart = setTimeout(startRelay, DIRECT_HEAD_START_MS);
    for (const endpoint of endpoints) {
      connect({ relay: endpoint, hostId }).then(arrived, () => {
        directLeft -= 1;
        if (directLeft === 0) startRelay();
        failed();
      });
    }
  });
}

/** The host id a link's `hash` names (`#host=<id>`, also after a pairing code: `#pair=<code>&host=<id>`), if any. */
export function hostIn(hash: string): string | null {
  const id = new URLSearchParams(hash.replace(/^#/, "")).get("host");
  return id !== null && HOST_ID_PATTERN.test(id) ? id : null;
}

/**
 * Why a toodo.dev sign-in in the system browser opened no machine, as the deep link that brought the app back says:
 * `machine`, the account has no server to open (`toodo://open#error=machine`), or `serverOffline`, the account has a
 * server that is not online (`toodo://open#error=machine&server=offline`).
 */
export type AccountSignInError = "machine" | "serverOffline";

function signInErrorIn(hash: string): AccountSignInError | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  if (params.get("error") !== "machine") return null;
  return params.get("server") === "offline" ? "serverOffline" : "machine";
}

/**
 * The hash of a link the OS opened the app with (`https://app.toodo.dev/#host=<id>`, or `toodo://<anything>#host=<id>`)
 * when it names a host or says why a sign-in opened none (`#error=machine`), else null.
 */
export function openedLinkHash(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const { hash } = new URL(url);
  return hostIn(hash) === null && signInErrorIn(hash) === null ? null : hash;
}

/** The session storage key of the last link the app followed, kept across the reload that follows it. */
const FOLLOWED_LINK_KEY = "toodo-followed-link";

/**
 * Follows each link naming a host that the OS opens the app with as if the page had been opened with it: the page
 * reloads with the link's hash, so the host, its grant, and its pairing code are taken as on any start, and so is a
 * sign-in's error (`accountSignInError`). The shell's launch link outlives that reload, so the same link is followed once.
 */
export function followOpenedLinks(onOpenUrl: Platform["onOpenUrl"]): void {
  onOpenUrl((url) => {
    const hash = openedLinkHash(url);
    if (hash === null || sessionStorage.getItem(FOLLOWED_LINK_KEY) === url) return;
    sessionStorage.setItem(FOLLOWED_LINK_KEY, url);
    history.replaceState(history.state, "", `${location.pathname}${location.search}${hash}`);
    location.reload();
  });
}

function failure(error: unknown): TypeError {
  // `connection.ts` takes a TypeError for an unreachable server, as `fetch` throws it.
  return new TypeError(`could not reach the host through the relay: ${error instanceof Error ? error.message : String(error)}`, {
    cause: error,
  });
}

/**
 * The host `hostId` through `relay`: one session at a time, opened on the first request and again after it closed.
 * In the mobile shell the session closes when the app goes to the background, so the first request after it returns
 * opens a new one with a new handshake instead of waiting on a socket the OS may have cut (docs/relay.md: a reconnect
 * is a new session). The OS can also cut a socket without a close reaching the app, such as the one a request opened
 * while the app was in the background, so the session is dropped again when the app returns: the session any request
 * after that uses is opened in the foreground. Dropping a session forgets it at once, closes it once it opened, and
 * fails at once what waits for one still opening, which is closed when it arrives; the next request opens a new one.
 * A browser tab keeps its session while hidden: the browser does not cut it.
 * A session is opened directly when the host's direct endpoints are known (kept under `key("toodo-direct")`): each is
 * tried at once, and the relay too once they had `DIRECT_HEAD_START_MS` or all failed, so a host on the same machine
 * or LAN is reached without the relay's round trip while one out of reach costs a second at most. Only loopback and
 * private-network addresses are used. A browser page served over https (`securePage`) dials only `wss:` and loopback
 * endpoints (`dialable`): a `ws:` socket to a LAN address would mark the page "Not secure" as mixed content. The
 * desktop shell and the Android shell dial every endpoint. The client pins
 * the host id in the handshake either way, so a direct endpoint is trusted no more than the relay. Once a session
 * opens, the app learns the endpoints in the background from `GET /api/host` when it is signed in, keeping them for
 * the next session and forgetting them when the host has its direct listener off.
 * A request that cannot reach the host rejects with a TypeError; an aborted one with its signal's reason.
 */
export function relayedServer(
  relay: string,
  hostId: string,
  connect: (options: ConnectOptions) => Promise<ClientSession> = connectSession,
  onPause: Platform["onPause"] = (cb) => (platform.kind === "capacitor" ? platform.onPause(cb) : () => undefined),
  onResume: Platform["onResume"] = (cb) => (platform.kind === "capacitor" ? platform.onResume(cb) : () => undefined),
  securePage: boolean = platform.kind === "web" && location.protocol === "https:",
): Server {
  const key = (name: string) => `relay:${hostId}:${name}`;
  /**
   * Asks the host through `opened` for its direct endpoints and keeps them, without delaying any request. Only a
   * signed-in app can ask; an answer that is not a 200 with JSON leaves what is kept as it was.
   */
  const discover = (opened: ClientSession) => {
    const token = localStorage.getItem(key("toodo-server-token"));
    if (token === null) return;
    opened
      .fetch({ path: "/api/host", headers: { Authorization: `Bearer ${token}` } })
      .then(async (response) => {
        if (response.status !== 200) {
          void response.body?.cancel();
          throw new Error(`GET /api/host answered ${response.status}`);
        }
        const answer: unknown = await response.json();
        const direct = typeof answer === "object" && answer !== null ? (answer as { direct?: unknown }).direct : undefined;
        if (typeof direct === "object" && direct !== null && (direct as { state?: unknown }).state === "on") {
          localStorage.setItem(key(DIRECT_KEY), JSON.stringify(directEndpoints((direct as { endpoints?: unknown }).endpoints)));
        } else {
          localStorage.removeItem(key(DIRECT_KEY));
        }
      })
      .catch((error: unknown) => console.debug("could not learn the host's direct endpoints", error));
  };
  let session: Promise<ClientSession> | null = null;
  /** Fails what waits for the latest opening; nothing once it settled. */
  let abandon: (error: Error) => void = () => undefined;
  const drop = () => {
    const dropped = session;
    session = null;
    abandon(new Error("the session was dropped as the app left or returned to the foreground"));
    void dropped?.then((opened) => opened.close(), () => undefined);
  };
  onPause(drop);
  onResume(drop);
  const open = (): Promise<ClientSession> => {
    if (session !== null) return session;
    const opening = new Promise<ClientSession>((resolve, reject) => {
      abandon = reject;
      const timer = setTimeout(() => reject(new Error(`no session within ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS);
      const endpoints = storedEndpoints(key(DIRECT_KEY)).filter((endpoint) => dialable(endpoint, securePage));
      firstSession(connect, relay, hostId, endpoints).then(
        (opened) => {
          clearTimeout(timer);
          // A session that came after the wait was given up is not used.
          if (session !== opening) return opened.close();
          resolve(opened);
          discover(opened);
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
    // A session dropped while this request waited for it is not used either.
    if (opened.closed === undefined && session === opening) return opened;
    if (session === opening) session = null;
    return open();
  };
  return {
    key,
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

/**
 * Whether the tabs of this browser share their long-lived streams: over plain HTTP, where the browser speaks HTTP/1.1
 * and opens only six connections to the server for all of them. Some phone browsers have no SharedWorker.
 */
const sharesStreams = location.protocol === "http:" && "SharedWorker" in globalThis;

/** The server that serves this app, reached with relative URLs. */
const servingServer: Server = {
  key: (name) => name,
  fetch: (path, init) => (sharesStreams && isSharedPath(path) ? sharedStream(path, init) : fetch(path, init)),
};

/** The relay the app was built for, or null for the app a server serves. */
const relay: string | null = import.meta.env.VITE_TOODO_RELAY || null;

/** The host the app built for the relay reaches: the one the link names, else the one it reached before. */
function chosenHost(): string | null {
  const linked = hostIn(location.hash);
  if (linked !== null) localStorage.setItem(HOST_KEY, linked);
  return linked ?? localStorage.getItem(HOST_KEY);
}

/** The local storage key of the flag that puts the app in demo mode. */
const DEMO_KEY = "toodo-demo";

/** Whether the app talks to the demo server: set by `enterDemo`, until `leaveDemo`. */
export const demoMode = localStorage.getItem(DEMO_KEY) !== null;

/** Puts the app in demo mode; the app reloads to enter it. */
export function enterDemo(): void {
  localStorage.setItem(DEMO_KEY, "on");
}

/** Takes the app out of demo mode, forgetting the demo's sign-in; the app reloads to leave it. */
export function leaveDemo(): void {
  localStorage.removeItem(DEMO_KEY);
  if (demoMode) localStorage.removeItem(activeServer.key("toodo-server-token"));
}

/** The host id this app reaches through the relay, or null for the app a server serves or the demo. */
export const relayHost: string | null = relay === null || demoMode ? null : chosenHost();

/** Whether the app was built for the relay, is not in demo mode, and no link has named its host yet. */
export const needsRelayHost = relay !== null && !demoMode && relayHost === null;

/** Keeps `hostId` as the host the app built for the relay reaches; the app reloads to reach it. */
export function chooseRelayHost(hostId: string): void {
  localStorage.setItem(HOST_KEY, hostId);
}

/**
 * Forgets the host the app built for the relay reaches, and the link in the address that named it, so the app asks for
 * another (`RelayHostForm`) once it reloads.
 */
export function forgetRelayHost(): void {
  localStorage.removeItem(HOST_KEY);
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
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

/** The sign-in error this page was opened with (`#error=machine`), taken out of the address at once; else null. */
function takeSignInError(): AccountSignInError | null {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const error = signInErrorIn(location.hash);
  if (error === null) return null;
  params.delete("error");
  params.delete("server");
  history.replaceState(history.state, "", `${location.pathname}${location.search}${params.size > 0 ? `#${params}` : ""}`);
  return error;
}

/** Why the toodo.dev sign-in that reopened the app built for the relay opened no machine, if it did not. */
export const accountSignInError: AccountSignInError | null = relay === null || demoMode ? null : takeSignInError();

/** The session storage key that carries a server disconnect from Settings > Account & devices across the reload after it. */
const LEFT_SERVER_KEY = "toodo-left-server";

/**
 * Forgets the account's server in this app once Settings > Account & devices has handed its disconnect to toodo.dev; the app
 * reloads into `RelayHostForm`, which then says how to connect the next server (`leftServer`).
 */
export function leaveServer(): void {
  sessionStorage.setItem(LEFT_SERVER_KEY, "1");
  forgetRelayHost();
}

function takeLeftServer(): boolean {
  const left = sessionStorage.getItem(LEFT_SERVER_KEY) !== null;
  sessionStorage.removeItem(LEFT_SERVER_KEY);
  return left;
}

/** Whether this page loaded right after `leaveServer`. */
export const leftServer: boolean = relay !== null && !demoMode && takeLeftServer();

/** The server this app talks to. A relay build without a host has none: it shows only `RelayHostForm`. */
export const activeServer: Server = demoMode
  ? demoServer()
  : relay !== null && relayHost !== null
    ? relayedServer(relay, relayHost)
    : servingServer;

// The demo needs no sign-in: its token is there from the start, so `ServerAccess` shows the app.
if (demoMode && localStorage.getItem(activeServer.key("toodo-server-token")) === null) {
  localStorage.setItem(activeServer.key("toodo-server-token"), "demo");
}
