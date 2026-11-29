// Toodo remote access: a Toodo account on toodo.dev reserves a handle, and the host of a
// signed-in machine serves its web app at `https://<handle>.<suffix>` through a connector the
// service issues. The names (account, handle, hostname, machine token) belong to the service and
// never to the transport: the service answers with a `connector` of some `kind`, and a later
// transport (a relay of our own) is a new kind under the same hostnames.
// Types and constants only: the toodo.dev Worker (`site/src/`), the server, the host, and the
// web app all import this file.

/** The service that issues remote access, unless `TOODO_REMOTE_SERVICE` names another. */
export const DEFAULT_REMOTE_SERVICE = "https://toodo.dev";

/** A handle: 3 to 32 lowercase letters, digits, and inner single hyphens, starting with a letter. */
export const HANDLE_PATTERN = /^(?=.{3,32}$)[a-z](?:[a-z0-9]|-(?!-))*[a-z0-9]$/;

/** The connector a machine runs to carry its hostname's traffic to its tunnel port. */
export type Connector = {
  readonly kind: "cloudflared";
  /** The tunnel token `cloudflared tunnel run` takes (in `TUNNEL_TOKEN`, never on the command line). */
  readonly token: string;
};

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

/** `POST /api/v1/remote/enable` with the machine token as a bearer token: the hostname's
 * connector, created or reused, carrying traffic to `http://127.0.0.1:<port>`. A handle links
 * several machines and only its primary one serves the hostname: any other machine gets no
 * connector (`null`) and is reached through the relay alone. */
export type EnableRequest = { readonly port: number };
export type EnableReply = { readonly handle: string; readonly hostname: string; readonly connector: Connector | null };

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
  /** Whether the handle's address answers now: remote access is on and the machine's connector is connected. */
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
  readonly transport: string | null;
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
  /** Signed in with a handle; the connector does not run. */
  | { readonly state: "stopped"; readonly handle: string; readonly url: string }
  | { readonly state: "starting" | "online"; readonly handle: string; readonly url: string }
  /** Remote access is on, but another machine of the handle serves its address: this one is reached through the relay. */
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
 * turns the connector on); `disconnect` stops the connector and drops the hostname's route;
 * `forget` also signs the machine out of the service. */
export const REMOTE_OPS = ["connect", "disconnect", "forget"] as const;
export type RemoteOp = (typeof REMOTE_OPS)[number];
export type RemoteChange = { readonly op: RemoteOp };
