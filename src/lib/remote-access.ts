// Toodo remote access: a Toodo account on toodo.dev reserves a handle, and a signed-in machine
// keeps an uplink to the relay (docs/relay.md). `https://<handle>.<suffix>` opens the web app built
// for the relay at the relay host id of the handle's primary machine; nothing else carries a
// request to the machine. The names (account, handle, hostname, machine token) belong to the service.
// Types and constants only: the toodo.dev Worker (`site/src/`), the server, the host, and the
// web app all import this file.

/** The service that issues remote access, unless `TOODO_REMOTE_SERVICE` names another. */
export const DEFAULT_REMOTE_SERVICE = "https://toodo.dev";

/** A handle: 3 to 32 lowercase letters, digits, and inner single hyphens, starting with a letter. */
export const HANDLE_PATTERN = /^(?=.{3,32}$)[a-z](?:[a-z0-9]|-(?!-))*[a-z0-9]$/;

// The service's API, under `/api/v1/` on the service origin. A machine signs in with the
// device authorization flow: it starts a request, the owner approves it in a browser signed in
// on toodo.dev and picks the handle, and the machine trades its device code for a machine token.

/** `POST /api/v1/connect` with {@link ConnectStart}: a new sign-in request for a machine. */
export type ConnectStart = { readonly machine: string };
export type ConnectRequest = {
  readonly deviceCode: string;
  /** The code the owner checks on the approval page, e.g. `WDJB-MJHT`. */
  readonly userCode: string;
  /** The approval page with the user code filled in. */
  readonly verificationUrl: string;
  /** Unix seconds. */
  readonly expiresAt: number;
  /** Seconds to wait between two {@link ConnectPoll} requests. */
  readonly interval: number;
};

/** `POST /api/v1/connect/token` with {@link ConnectPoll}. */
export type ConnectPoll = { readonly deviceCode: string };
export type ConnectPollReply =
  | { readonly status: "pending" }
  | { readonly status: "approved"; readonly machineToken: string; readonly handle: string; readonly hostname: string }
  | { readonly status: "denied" | "expired" };

/** `POST /api/v1/remote/enable` with the machine token as a bearer token and an empty object: turns
 * the hostname on. A handle links several machines and the hostname opens its primary one;
 * `primary` says whether that is the asking machine. Every machine is reached through the relay
 * under its own host id as well. `connector` is always `null`: hosts that ran a connector read
 * it as "reached through the relay alone". */
export type EnableReply = {
  readonly handle: string;
  readonly hostname: string;
  readonly primary: boolean;
  readonly connector: null;
};

/** `GET /api/v1/handles/<handle>/host`, public: the relay host id `https://<hostname>` opens, while
 * the handle's hostname is on and its primary machine has uplinked; 404 otherwise. */
export type HandleHostReply = { readonly hostId: string };

/** The `<meta name>` with which app.toodo.dev's Worker names, in each page of `https://<handle>.<suffix>`, the host
 * that page opens (app/src/worker.ts); the web app built for the relay reads it (src/web/server.ts). */
export const RELAY_HOST_META = "toodo-relay-host";

/** One machine linked to a handle; `hostId` is its relay host id, known once it has uplinked. */
export type LinkedMachine = { readonly id: number; readonly name: string; readonly hostId: string | null; readonly primary: boolean };

/** `GET /api/v1/relay/machines` with a machine token: the machines of that machine's handle,
 * the way one machine finds another's relay host id. `self` marks the asking machine. */
export type RelayMachinesReply = {
  readonly handle: string;
  readonly machines: readonly (LinkedMachine & { readonly self: boolean })[];
};

/** `GET /api/v1/remote` with the machine token: the handle as the service sees it. */
export type HandleStatus = "active" | "suspended";
export type RemoteStatus = { readonly handle: string; readonly hostname: string; readonly status: HandleStatus; readonly enabled: boolean };

/** The providers a browser signs in with: `POST /api/v1/auth/<provider>` starts the round trip. */
export const SIGN_IN_PROVIDERS = ["google", "apple"] as const;
export type SignInProvider = (typeof SIGN_IN_PROVIDERS)[number];
/** A provider account that signs an account in; `email` only when the provider verified it. */
export type AccountIdentity = { readonly provider: SignInProvider; readonly email: string | null; readonly name: string | null };
export type AccountHandle = RemoteStatus & {
  /** The primary machine's name. */
  readonly machine: string | null;
  readonly machines: readonly LinkedMachine[];
  /** Whether the handle's address opens a host now: its hostname is on and the primary machine has uplinked. */
  readonly online: boolean;
};
export type AccountReply = { readonly identities: readonly AccountIdentity[]; readonly handles: readonly AccountHandle[] };
/** `GET /api/v1/account/session`: the signed-in account, if any, and the providers this service offers. */
export type AccountSessionReply = { readonly account: AccountReply | null; readonly providers: readonly SignInProvider[] };
export type ReserveHandleRequest = { readonly handle: string };
export type ConnectDetails = { readonly machine: string; readonly expiresAt: number };
export type ConnectDeny = { readonly userCode: string };
export type ConnectApprove = ConnectDeny & { readonly handle: string };
export type SuspendRequest = { readonly reason: string };
export type AdminHandleReply = Omit<RemoteStatus, "status"> & {
  readonly status: HandleStatus | "released";
  /** Unix seconds, or null for a handle that is not in quarantine. */
  readonly quarantineUntil: number | null;
  readonly reason: string | null;
};
export type OkReply = { readonly ok: true };

/** Every failure of the service's API: a stable code and a sentence for people. */
export type ServiceError = {
  readonly error:
    | "bad_request"
    | "unauthorized"
    | "forbidden"
    | "not_found"
    | "conflict"
    | "rate_limited"
    | "suspended"
    | "upstream";
  readonly message: string;
};

// The core's `/api/remote` for Settings > Machines & accounts (`server/src/http/remote.ts`),
// answered by the host (`host/src/remote/`).

/** What the host's remote access is doing. */
export type RemoteAccessState =
  | { readonly state: "off" }
  /** Waiting for the owner to approve this machine on the service. */
  | { readonly state: "connecting"; readonly userCode: string; readonly verificationUrl: string; readonly expiresAt: number }
  /** Signed in with a handle; remote access is off. */
  | { readonly state: "stopped"; readonly handle: string; readonly url: string }
  /** Turning remote access on (`starting`), or on with the address opening this machine (`online`). */
  | { readonly state: "starting" | "online"; readonly handle: string; readonly url: string }
  /** Remote access is on, but the address opens another machine of the handle: this one is reached by its own relay link. */
  | { readonly state: "relay"; readonly handle: string; readonly url: string }
  | { readonly state: "failed"; readonly handle: string | null; readonly url: string | null; readonly error: string };

export type RemoteAccessView = RemoteAccessState & {
  /** The service this host signs in to. */
  readonly service: string;
  /** The host id the app built for the relay reaches this machine at, while remote access is on and the host keeps a
   * relay uplink (docs/relay.md). */
  readonly relayHost?: string;
};

/** `POST /api/remote`: one change. `connect` starts signing this machine in (or, once it is,
 * turns remote access on); `disconnect` turns it off, closing the relay uplink and, from the
 * primary machine, the hostname; `forget` also signs the machine out of the service. */
export const REMOTE_OPS = ["connect", "disconnect", "forget"] as const;
export type RemoteOp = (typeof REMOTE_OPS)[number];
export type RemoteChange = { readonly op: RemoteOp };
