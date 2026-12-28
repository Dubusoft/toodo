// Toodo remote access: a Toodo account on toodo.dev has a handle, the account's name, and a signed-in
// machine keeps an uplink to the relay (docs/relay.md). The web app built for the relay, at the
// origin in `RELAY_APPS` for the machine's channel, opens a machine at its relay host id
// (`#host=<hostId>`); nothing else carries a request to the machine. The names (account, handle,
// machine token) belong to the service.
// Types and constants only: the toodo.dev Worker (`site/src/`), the server, the host, and the
// web app all import this file.

/** The service that issues remote access, unless `TOODO_REMOTE_SERVICE` names another. */
export const DEFAULT_REMOTE_SERVICE = "https://toodo.dev";

/** The account page on toodo.dev, where a signed-in account is managed in a browser. */
export const ACCOUNT_URL = `${DEFAULT_REMOTE_SERVICE}/account/`;

/** The page where a signed-in account deletes itself (its `#delete` section). Deleting happens on toodo.dev, in a browser,
 * so the apps only link to it. */
export const ACCOUNT_DELETE_URL = `${DEFAULT_REMOTE_SERVICE}/account/#delete`;

/** The account page's server, where a signed-in account disconnects it to switch to another. */
export const ACCOUNT_SERVER_URL = `${DEFAULT_REMOTE_SERVICE}/account/#server`;

/** Where the web app built for the relay is served for a machine of each npm channel (`channelOf` in
 * server/src/commands/updates.ts): `dev.toodo.dev` is deployed from every push to `dev`, `app.toodo.dev` only by hand. */
export const RELAY_APPS = { latest: "https://app.toodo.dev", dev: "https://dev.toodo.dev" } as const;
export type RelayApp = (typeof RELAY_APPS)[keyof typeof RELAY_APPS];

/** Whether `origin` is one of {@link RELAY_APPS}. */
export const isRelayApp = (origin: unknown): origin is RelayApp => Object.values(RELAY_APPS).some((app) => app === origin);

/** The link that opens the app at `app` on the machine `hostId`. A host from before `relayApp` was added names no app:
 * those are reached at `app.toodo.dev`. */
export const relayLink = (hostId: string, app: string = RELAY_APPS.latest): string => `${app}/#host=${hostId}`;

/** A handle: 3 to 32 lowercase letters, digits, and inner single hyphens, starting with a letter. */
export const HANDLE_PATTERN = /^(?=.{3,32}$)[a-z](?:[a-z0-9]|-(?!-))*[a-z0-9]$/;

// The service's API, under `/api/v1/` on the service origin. A machine signs in with the
// device authorization flow: it starts a request, the owner approves it in a browser signed in
// on toodo.dev and picks the handle, and the machine trades its device code for a machine token.

/** What a machine links to an account as: its Toodo `server`, the one machine a sign-in opens (an account has one), or a
 * Dori `runner` that works for that server. */
export const MACHINE_ROLES = ["server", "runner"] as const;
export type MachineRole = (typeof MACHINE_ROLES)[number];

/** `POST /api/v1/connect` with {@link ConnectStart}: a new sign-in request for a machine. With a `linkCode` from
 * {@link LinkCodeReply} the request is approved for that code's account at once, and the code is used up. A `server`
 * is refused while the account has a server; a machine from before `role` was sent links as the server while the
 * account has none and as a runner after that. */
export type ConnectStart = { readonly machine: string; readonly linkCode?: string; readonly role?: MachineRole };

/** `POST /api/v1/account/link-code` by a signed-in account: the code its install command links a machine with, once,
 * until `expiresAt` (Unix seconds). */
export type LinkCodeReply = { readonly linkCode: string; readonly expiresAt: number };

/** `GET /api/v1/account/open?host=<hostId>` by a signed-in account: answers `303` to the app at that machine with a
 * one-time grant (`#host=<hostId>&grant=<grant>`). The machine trades the grant with {@link GrantRedeem} before it gives
 * the browser a device token, so signing in to the account is all a browser needs. */
export const ACCOUNT_OPEN_PATH = "/api/v1/account/open";

/** `POST /api/v1/account/logout`: ends the browser's account session and expires its cookie, signed in or not. Besides
 * toodo.dev's own pages, the apps at `RELAY_APPS` may call it with their cookie (all are on toodo.dev), since logging
 * out there must end the account sign-in that opened it. */
export const ACCOUNT_LOGOUT_PATH = "/api/v1/account/logout";

/** `POST /api/v1/relay/grant` with the machine token as a bearer token: uses up a grant issued to the account that
 * holds this machine's handle for this machine's host id; 403 for any other grant. */
export type GrantRedeem = { readonly grant: string };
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
/** `hostname` in this and the other replies of the service is `<handle>.<suffix>`, which opens nothing: hosts installed
 * before the handle's address was removed still read it. */
export type ConnectPollReply =
  | { readonly status: "pending" }
  | { readonly status: "approved"; readonly machineToken: string; readonly handle: string; readonly hostname: string }
  | { readonly status: "denied" | "expired" };

/** `POST /api/v1/remote/enable` with the machine token as a bearer token and {@link EnableRequest}: turns
 * remote access on. A handle links several machines and a sign-in on the service opens its primary
 * one; `primary` says whether that is the asking machine. Every machine is reached through the relay
 * under its own host id. `connector` is always `null`: hosts that ran a connector read it as
 * "reached through the relay alone". */
export type EnableRequest = {
  /** The app in {@link RELAY_APPS} for this machine's channel: a sign-in on the service opens the machine there. A host
   * from before it was added sends none, which stands for `app.toodo.dev`. */
  readonly app?: RelayApp;
};
export type EnableReply = {
  readonly handle: string;
  readonly hostname: string;
  readonly primary: boolean;
  readonly connector: null;
};

/** One machine linked to a handle; `hostId` is its relay host id, known once it has uplinked. `primary` marks the
 * account's server and `runner` a Dori runner; a server that was signed out leaves neither. */
export type LinkedMachine = {
  readonly id: number;
  readonly name: string;
  readonly hostId: string | null;
  readonly primary: boolean;
  readonly runner: boolean;
};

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
/** The account's remote access as its own page shows it: no name, only the state and the machines. */
export type AccountRemote = {
  readonly status: HandleStatus;
  /** Whether remote access is on. */
  readonly enabled: boolean;
  /** The account's server: the primary machine's name, or null when no server is connected. */
  readonly machine: string | null;
  readonly machines: readonly LinkedMachine[];
  /** Whether a sign-in opens a host now: remote access is on and the primary machine has uplinked. */
  readonly online: boolean;
};
/** `remote` is null for an account that holds no machine links yet (approving a machine gives it some). */
export type AccountReply = { readonly identities: readonly AccountIdentity[]; readonly remote: AccountRemote | null };
/** `GET /api/v1/account/session`: the signed-in account, if any, and the providers this service offers. */
export type AccountSessionReply = { readonly account: AccountReply | null; readonly providers: readonly SignInProvider[] };
export type ConnectDetails = { readonly machine: string; readonly expiresAt: number };
/** `POST /api/v1/connect/approve`: the {@link LinkedMachine} `id` the approval links, whose `hostId` shows once it uplinks. */
export type ConnectApproveReply = { readonly machineId: number };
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

// The core's `/api/remote` for Settings > Dori's work computers (`server/src/http/remote.ts`),
// answered by the host (`host/src/remote/`).

/** What the host's remote access is doing. */
export type RemoteAccessState =
  | { readonly state: "off" }
  /** Waiting for the owner to approve this machine on the service. */
  | { readonly state: "connecting"; readonly userCode: string; readonly verificationUrl: string; readonly expiresAt: number }
  /** Signed in with a handle: remote access is off (`stopped`), turning on (`starting`), or on (`online`). */
  | { readonly state: "stopped" | "starting" | "online"; readonly handle: string }
  | { readonly state: "failed"; readonly handle: string | null; readonly error: string };

export type RemoteAccessView = RemoteAccessState & {
  /** The service this host signs in to. */
  readonly service: string;
  /** The host id the app built for the relay reaches this machine at, while remote access is on and the host keeps a
   * relay uplink (docs/relay.md). */
  readonly relayHost?: string;
  /** The app in {@link RELAY_APPS} for this host's channel, which opens it at `relayHost`. A host from before it was
   * added names none: see {@link relayLink}. */
  readonly relayApp?: RelayApp;
};

/** `POST /api/remote`: one change. `connect` starts signing this machine in (or, once it is,
 * turns remote access on); `disconnect` turns it off, closing the relay uplink; `forget` also
 * signs the machine out of the service. */
export const REMOTE_OPS = ["connect", "disconnect", "forget"] as const;
export type RemoteOp = (typeof REMOTE_OPS)[number];

/** A GitHub App webhook as toodo.dev queues it for the account's server: a summary, never repository content. */
export type GitHubEvent = {
  readonly id: number; readonly deliveryId: string; readonly event: string; readonly action: string | null;
  readonly repo: string | null; readonly number: number | null; readonly headSha: string | null;
  readonly ref: string | null; readonly state: string | null; readonly merged: boolean | null;
  readonly actor: string | null; readonly installationId: number; readonly receivedAt: number;
};
export type GitHubEventsReply = { readonly events: readonly GitHubEvent[]; readonly cursor: number };
export type GitHubAckRequest = { readonly cursor: number };

/** One GitHub App installation the account bound, as GET /api/v1/account/github lists it. */
export type GitHubInstallation = {
  readonly installationId: number;
  /** The GitHub user or organization login the App is installed on. */
  readonly account: string;
  /** "all" or "selected" repositories; null when GitHub could not be asked. */
  readonly repositorySelection: "all" | "selected" | null;
  /** Full names (owner/name) of the repositories the installation reaches, first 100 only; null when unknown. */
  readonly repositories: readonly string[] | null;
  /** How many repositories the installation reaches in total; null when unknown. */
  readonly repositoryCount: number | null;
  /** The installation's settings on GitHub, where its repositories are changed or the App is uninstalled. */
  readonly manageUrl: string;
  /** Unix seconds the account bound it. */
  readonly connectedAt: number;
};
/** GET /api/v1/account/github: where a browser installs the App (null while it is not configured) and what is bound. */
export type AccountGitHubReply = {
  readonly installUrl: string | null;
  readonly installations: readonly GitHubInstallation[];
};

/**
 * `GET /api/github` on the core: the account's GitHub App state, which the host reads from toodo.dev
 * (`GET /api/v1/github/installations`, the same reply as the account page's) with this machine's token. `signed-out`
 * while this machine is not signed in to toodo.dev, so there is no account to ask.
 */
export type GitHubView = { readonly state: "signed-out" } | ({ readonly state: "connected" } & AccountGitHubReply);

/**
 * Whether the account's installations reach `repo` (`owner/name`, any case): true when one reaches it, false when none
 * does, null when an installation of that owner could not list its repositories, so the answer is unknown.
 */
export function installationReaches(installations: readonly GitHubInstallation[], repo: string): boolean | null {
  const wanted = repo.toLowerCase();
  const owner = wanted.split("/")[0];
  let unknown = false;
  for (const installation of installations) {
    if (installation.account.toLowerCase() !== owner) continue;
    if (installation.repositorySelection === "all") return true;
    if (installation.repositories === null) unknown = true;
    else if (installation.repositories.some((name) => name.toLowerCase() === wanted)) return true;
    else if (installation.repositoryCount !== null && installation.repositoryCount > installation.repositories.length) unknown = true;
  }
  return unknown ? null : false;
}

/**
 * The site keeps the token endpoint and this contract for older servers. Current hosts use gh instead.
 * What a short-lived GitHub App installation token may do. Each purpose is a fixed permission profile the site mints
 * for one repository only, so a caller never picks permissions itself:
 * - `observe`: read pull requests, issues, checks, commit statuses and workflows.
 * - `pr-create`: open a pull request (pull requests: write; contents: read, which GitHub needs to read the head
 *   and base refs of a private repository).
 * - `merge`: merge a pull request at its expected head (contents: write, pull requests: write).
 * - `issue-close`: comment on and close an issue (issues: write).
 * - `push`: push a lane's branch over HTTPS (contents: write, workflows: write; contents only where the
 *   installation has not granted workflows).
 */
export const GITHUB_TOKEN_PURPOSES = ["observe", "pr-create", "merge", "issue-close", "push"] as const;
export type GitHubTokenPurpose = (typeof GITHUB_TOKEN_PURPOSES)[number];

/** POST /api/v1/github/installation-token with the server machine's token: one repository (`owner/name`), one purpose. */
export type GitHubTokenRequest = { readonly repo: string; readonly purpose: GitHubTokenPurpose };

/** Why toodo.dev minted no token: the reply's `error` code. */
export const GITHUB_TOKEN_ERRORS = [
  "invalid", "sign-in", "not-primary", "suspended", "not-installed", "permissions", "throttled", "upstream",
] as const;
export type GitHubTokenError = (typeof GITHUB_TOKEN_ERRORS)[number];

/** A minted installation token for exactly `repo`, valid until `expiresAt` (Unix milliseconds, as GitHub reports it). */
export type GitHubTokenReply = {
  readonly token: string;
  readonly expiresAt: number;
  readonly installationId: number;
  readonly repo: string;
  readonly purpose: GitHubTokenPurpose;
  /** The App's bot login (`<slug>[bot]`), the author of what the token writes. */
  readonly botLogin: string;
};
