// Settings > Agent's work computers: the server host and the runner machines Dori knows, each
// runner's runner-config.json, the jobs that install or update hc and omo on the host or a
// runner or sign the provider accounts omo uses in there, and adding another computer as a runner: over ssh from the host, or by a
// one-line command pasted on the new computer (`/runner-enroll/...`). The web app calls the core (`GET /api/machines`, `GET
// /api/machines/<label>/config`, `POST /api/machines`, and the job stream `GET
// /api/machines/jobs`); the core hands each request to the host and the host to the supervisor
// Worker, which runs every command. The core runs none and keeps only the latest jobs in memory.
// Types and constants only: the server, the host, the web app, and the supervisor in `dori/`
// all import this file.

import type { DoriConfigEntry } from "./dori-config.ts";
import type { SupervisorMachine } from "./supervisor-status.ts";

/** The tools a job installs, updates, or signs in. */
export const MACHINE_TOOLS = ["hc", "omo"] as const;
export type MachineTool = (typeof MACHINE_TOOLS)[number];

/** The label of the runner on the server host itself. */
export const HOST_MACHINE = "local";

/** A tool's version on a machine; `null` when it is not installed there. */
export type MachineTools = { readonly hc: string | null; readonly omo: string | null };

/**
 * git and gh on a machine: their versions (`null`: not installed) and GitHub sign-ins, which its lanes work with.
 * `pushAuth` says whether git has a sign-in for https (`null`: unknown; absent from an older runner, which does not
 * check gh either), `ghAuth` whether gh is signed in (`null`: gh is missing or GitHub could not be asked). Dori itself
 * reads and merges pull requests with gh on the server host.
 */
export type MachineGit = {
  readonly git: string | null; readonly gh: string | null; readonly ghAuth: boolean | null; readonly pushAuth?: boolean | null;
};

/** How omo signs a provider in: an OAuth sign-in on the provider's page, or an API key. */
export const PROVIDER_AUTH_TYPES = ["oauth", "api_key"] as const;
export type ProviderAuthType = (typeof PROVIDER_AUTH_TYPES)[number];

/** An omo provider id (`anthropic-subscription`, `openrouter`, ...). */
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Why an OAuth sign-in cannot be finished from the web app: omo passes on the device-code
 * page without the code to enter there (`device-code-hidden`), or the sign-in returns only to
 * a browser on that machine and offers no field to paste its address into (`browser-only`).
 */
const SIGN_IN_BLOCKS = ["device-code-hidden", "browser-only"] as const;
export type SignInBlock = (typeof SIGN_IN_BLOCKS)[number];

/** The provider account a sign-in is for: omo's provider id, its name, and how it signs in. */
export type MachineProvider = { readonly id: string; readonly name: string; readonly authType: ProviderAuthType };

/**
 * One account omo holds for a provider on a machine, as `omo auth check` lists it: `name`, which never changes, names
 * it to omo; `displayName` is the name its owner gave it, `email` and `plan` (the subscription) what the provider said
 * of it, each `null` when omo reports none. `state` is `needs-sign-in` when its sign-in expired or the provider
 * rejected it, and `limited` while omo passes over it for now, as at a usage limit. `environment` marks one set by an
 * environment variable on that machine, which omo can neither sign in again nor remove.
 */
export type SignedInAccount = {
  readonly name: string;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly plan: string | null;
  readonly state: "ready" | "needs-sign-in" | "limited";
  readonly environment: boolean;
  /** When the sign-in ends for good (epoch ms); absent where the machine cannot tell and from an older runner. */
  readonly endsAt?: number;
};

/**
 * One provider omo can sign in on a machine, as omo lists it (`get_auth_providers`): whether it
 * is signed in (`configured`) and from where (`source`: `stored` for a sign-in omo keeps,
 * `environment` for a key in its environment, named by `envName`), how many accounts
 * `omo auth check` reports for it (`null` while it is not signed in), which of them omo says must
 * sign in again because their sign-in expired or the provider rejected it (`needsSignIn`, absent
 * from a runner older than this list), each of its accounts (`signedIn`, absent while none is known and from a
 * runner older than this list, which only counts them), and why it cannot be signed in from here (`blocked`,
 * `null` when it can).
 */
export type MachineAccount = MachineProvider & {
  readonly configured: boolean;
  readonly source: string | null;
  readonly envName: string | null;
  readonly accounts: number | null;
  readonly needsSignIn?: readonly string[];
  readonly signedIn?: readonly SignedInAccount[];
  /**
   * Whether a sign-in can add one more account beside those in `signedIn` (a `login` with `add`); absent while its
   * accounts are not known and from a runner that does not take `add` yet, which could renew an account instead.
   */
  readonly canAdd?: boolean;
  readonly blocked: SignInBlock | null;
};

/**
 * What a running sign-in waits on: the provider's sign-in page to open (`url`, once omo has
 * one) and the question whose answer it needs (`ask`: paste the code or the address the page
 * ends on, a value such as a region or an API key); `options` lists the answers a choice takes
 * (`null` for a typed answer), and `secret` marks an answer the field hides (an API key).
 * `ask` is `null` while omo prepares or checks an answer.
 */
export type SignInPrompt = {
  readonly url: string | null;
  readonly ask: string | null;
  readonly options: readonly string[] | null;
  readonly secret: boolean;
};

/**
 * Why hc and omo cannot be installed, updated or signed in on a machine from the web app:
 * its runner predates the tool jobs (`dori update` updates it), or its OS has no installer
 * the jobs can run (Windows).
 */
export const MACHINE_JOBS_UNAVAILABLE = ["runner-outdated", "unsupported-os"] as const;
export type MachineJobsUnavailable = (typeof MACHINE_JOBS_UNAVAILABLE)[number];

/** One machine as the section lists it: the server host (`local`) first, then every enrolled runner. */
export type MachineRow = {
  readonly label: string;
  /** The name the owner gave it (`rename`), shown in place of the label; `null` when it has none. */
  readonly name: string | null;
  readonly state: SupervisorMachine["state"];
  /** The Dori runner's version (the commit it runs), when it reported one. */
  readonly version: string | null;
  readonly os: string | null;
  /** hc and omo on that machine; `null` when it could not be asked, with `toolsError` saying why. */
  readonly tools: MachineTools | null;
  readonly toolsError: string | null;
  /** git there; `null` when the machine could not be asked or its runner predates this field. */
  readonly git: MachineGit | null;
  /** Why its tools cannot be installed or updated from here; `null` when they can (once `tools` is known). */
  readonly jobsUnavailable: MachineJobsUnavailable | null;
  /**
   * The providers omo there can sign in, as omo lists them; `null` when omo is not installed there,
   * could not be asked, or the runner predates this list (its tools can still be shown).
   */
  readonly accounts: readonly MachineAccount[] | null;
  /** Whether the host can read its runner-config.json: the host's own, or a runner it reaches over ssh. */
  readonly config: boolean;
  /**
   * Whether its omo category models can be read and changed from here (`omo-models`, `omo-model-set`): the host's own,
   * a connected runner that edits its omo.jsonc itself (a runner older than that cannot), or a runner the host reaches
   * over ssh.
   */
  readonly omo: boolean;
};

/** A runner's runner-config.json, its keys in the shape of the Dori config entries. */
export type RunnerConfigView = {
  readonly machine: string;
  /** Where the file is (a path on the host, `label:~/.dori/runner/...` for another machine). */
  readonly where: string;
  readonly present: boolean;
  readonly entries: readonly DoriConfigEntry[];
};

/** omo's built-in categories (omo 5.1.108), shown on every machine; a file may add others under `categories`. */
export const OMO_BUILT_IN_CATEGORIES = [
  "architect", "visual-engineering", "artistry", "writing", "ultrabrain", "deep", "quick", "unspecified-low", "unspecified-high",
] as const;

/** The name a category takes in omo.jsonc. */
export const OMO_CATEGORY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * One category of a machine's ~/.omo/omo.jsonc: the first model of its `models` list and that model's reasoning level
 * (`null` when the file sets none, so omo's own default applies), how many fallback models follow it (`extraModels`;
 * setting a model replaces the whole list), and whether it is one of OMO_BUILT_IN_CATEGORIES.
 */
export type OmoCategoryModel = {
  readonly category: string;
  readonly model: string | null;
  readonly reasoning: string | null;
  readonly extraModels: number;
  readonly builtIn: boolean;
};

/** A machine's ~/.omo/omo.jsonc categories, and the models omo there can run now. */
export type OmoModelsView = {
  readonly machine: string;
  /**
   * Where the file is: a path on the host; for another machine `label:<its path there>` when its runner reads it, or
   * `label:~/.omo/omo.jsonc` over ssh.
   */
  readonly where: string;
  readonly present: boolean;
  /** Why the file could not be read as a JSONC object; `categories` then lists the built-in ones unset. */
  readonly error: string | null;
  /** The built-in categories in OMO_BUILT_IN_CATEGORIES order, then the file's other categories in file order. */
  readonly categories: readonly OmoCategoryModel[];
  /** The `provider/model` ids omo on that machine can run, sorted; empty when they could not be listed. */
  readonly models: readonly string[];
  readonly modelsError: string | null;
};

export type MachineJobState = "running" | "succeeded" | "failed" | "cancelled";

/**
 * Why a computer cannot be added as a runner, as the pre-check or a failed install found it;
 * the web app explains each in plain words.
 */
export const RUNNER_PROBLEMS = [
  "target-invalid",
  "label-invalid",
  "label-taken",
  "unreachable",
  "unsupported",
  "no-bun",
  "no-hc",
  "not-private",
  "enroll-failed",
  "install-failed",
] as const;
export type RunnerProblemCode = (typeof RUNNER_PROBLEMS)[number];
export type RunnerProblem = { readonly code: RunnerProblemCode; readonly detail: string };

/** What the host found out about an ssh target before installing a runner there. */
export type RunnerPrecheck = {
  readonly target: string;
  /** The runner's label: the one asked for, or one derived from the host name. */
  readonly label: string;
  /** `linux`, `darwin` or `windows` once the host reached it. */
  readonly os: string | null;
  /** The private host:port the supervisor dials the runner on, once the target resolved to one. */
  readonly listen: string | null;
  /** Empty when the install can start. */
  readonly problems: readonly RunnerProblem[];
};

/** The shells a pasted enrollment command is written for. */
export const ENROLL_SHELLS = ["posix", "windows"] as const;
export type EnrollShell = (typeof ENROLL_SHELLS)[number];

/** A one-time enrollment code for a computer without ssh access, valid until `expiresAt`. */
export type Enrollment = {
  readonly label: string;
  readonly code: string;
  /** The supervisor key's fingerprint, which the new computer checks the installer against. */
  readonly fingerprint: string;
  /** The private host:port the supervisor will dial the runner on; null until the new computer sends its address. */
  readonly listen: string | null;
  /**
   * Whether the new computer also links to the server's toodo.dev account, so the supervisor reaches it through the
   * relay when its private address does not answer: true when this server is signed in to toodo.dev.
   */
  readonly relay: boolean;
  /** Why the server could not get the new computer a relay link (toodo.dev refused or did not answer); null otherwise. */
  readonly relayError: string | null;
  readonly expiresAt: number;
};

/**
 * What a pasted enrollment links the new computer to the relay with: a one-time toodo.dev link code for the account
 * this server is signed in to (`POST /api/v1/relay/link-code`), that service, and the relay the runner uplinks to. The
 * core gets it from the host's remote access and adds it to an `enroll-code` request; the web app never sends it.
 */
export type RunnerRelayLink = { readonly service: string; readonly relay: string; readonly linkCode: string };

/** How a runner enrolled by a pasted command is connected, as the bootstrap asks for it until it is. */
export type EnrollStatus = {
  /** Whether the supervisor admitted the runner's hello. */
  readonly connected: boolean;
  /** The endpoint the supervisor reached it on (`host:port` or `relay:<hostId>`), once connected. */
  readonly endpoint: string | null;
};

/** The header that carries a pasted enrollment's download token (`/runner-enroll/script`, `/exchange`). */
export const ENROLL_TOKEN_HEADER = "x-dori-enroll";

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const psQuote = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** Where toodo.dev serves the bootstrap that enrolls through the relay (site/public/runner-enroll.sh and .ps1). */
const PUBLIC_ENROLL_ORIGIN = "https://toodo.dev";

/**
 * Where the new computer reaches the server: through the relay at the server's host id, from toodo.dev's bootstrap,
 * or at `server`, an address of the server itself.
 */
export type EnrollSource = { readonly relayHost: string } | { readonly server: string };

/**
 * The one-line commands that enroll the new computer: the code and the fingerprint go in its
 * environment (not an argv), and the script it downloads does the rest.
 */
export function enrollCommands(source: EnrollSource, enrollment: Enrollment): Record<EnrollShell, string> {
  const relayed = "relayHost" in source;
  const server = relayed ? "" : source.server.replace(/\/+$/, "");
  const script = relayed ? `${PUBLIC_ENROLL_ORIGIN}/runner-enroll` : `${server}/runner-enroll/install`;
  const vars = {
    ...(relayed ? { DORI_HOST: source.relayHost } : { DORI_SERVER: server }),
    DORI_LABEL: enrollment.label, DORI_CODE: enrollment.code, DORI_FINGERPRINT: enrollment.fingerprint,
  };
  const entries = Object.entries(vars);
  return {
    posix: `curl -fsSL ${shellQuote(`${script}.sh`)} | ${entries.map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ")} sh`,
    windows: `${entries.map(([k, v]) => `$env:${k}=${psQuote(v)}`).join("; ")}; irm ${psQuote(`${script}.ps1`)} | iex`,
  };
}

/** One install, update, sign-in, or runner install, run by the supervisor on the host or through a runner on its machine. */
export type MachineJob = {
  readonly id: string;
  /**
   * `install` installs a missing tool or updates an installed one; `login` signs a provider's
   * account in inside omo (with an OAuth sign-in or an API key); `account-remove` removes one of a
   * provider's accounts from omo; `runner` adds a computer over ssh.
   */
  readonly kind: "install" | "login" | "account-remove" | "runner";
  /** The tool an install is for (`omo` for a sign-in or a removal, which run in it); `null` for a runner install. */
  readonly tool: MachineTool | null;
  /** The provider a sign-in or a removal is for; `null` for any other job. */
  readonly provider: MachineProvider | null;
  /** The account (`SignedInAccount.name`) a sign-in signs in again or a removal removes; `null` when none is named. */
  readonly account: string | null;
  /** Where it runs: the host, a runner's machine, or the computer a runner install adds. */
  readonly machine: string;
  readonly state: MachineJobState;
  /** The command line it runs, for the log's first line. */
  readonly command: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
  /** The last MACHINE_JOB_LOG_LIMIT characters of its output, credentials masked. */
  readonly log: string;
  readonly exitCode: number | null;
  /** The tool's version once the job ended; `null` while it runs or when it is not installed. */
  readonly version: string | null;
  /** What a running sign-in waits on; `null` for other jobs and once it ended. */
  readonly signIn: SignInPrompt | null;
  /** Why a failed runner install failed, read from its output. */
  readonly problem: RunnerProblemCode | null;
};

/** The output a job keeps, in characters. */
export const MACHINE_JOB_LOG_LIMIT = 32 * 1024;

/** The event the job stream sends with each job's latest state. */
export const MACHINE_JOB_EVENT = "job";

/** The job updates a new stream replays, so it catches up on the jobs that ran last. */
export const MACHINE_JOB_KEPT_UPDATES = 64;

/** The requests the web app makes (`POST /api/machines`). */
export const MACHINE_OPS = [
  "list", "config", "config-set", "omo-models", "omo-model-set", "install", "login", "login-answer", "account-remove", "cancel", "precheck", "add-ssh", "enroll-code", "revoke", "rename",
] as const;

/**
 * The longest name a machine takes, in characters. A name is shown in place of the machine's label everywhere and is
 * accepted wherever Dori takes a machine (`--machine`); the label, which lanes, keys and placement use, never changes.
 */
export const MACHINE_NAME_LIMIT = 40;

/** The longest answer a sign-in takes: a pasted code, the address the sign-in page ended on, or an API key. */
export const SIGN_IN_ANSWER_LIMIT = 4096;

/**
 * The requests a computer being enrolled makes through the core's `/runner-enroll/` routes:
 * the bootstrap script, the installer (its download token proves it holds the code), and
 * the enrollment exchange. They never come from `POST /api/machines`.
 */
export type EnrollRequest =
  | { readonly op: "enroll-bootstrap"; readonly shell: EnrollShell }
  /** `address`: the private IP the new computer found for itself, for a code issued without one. */
  | { readonly op: "enroll-script"; readonly label: string; readonly shell: EnrollShell; readonly token: string; readonly address?: string }
  /**
   * `request`: the `RUNNER_ENROLL_REQUEST` frame the installer's first pass printed; `relayHost`: the relay host id it
   * printed (`RUNNER_RELAY_HOST`), the supervisor's fallback endpoint when the code came with a relay link.
   */
  | { readonly op: "enroll-exchange"; readonly label: string; readonly token: string; readonly request: string; readonly relayHost?: string }
  /** Whether the runner of an enrollment, its code used up or not, has connected; the bootstrap waits on it to say Done. */
  | { readonly op: "enroll-status"; readonly label: string; readonly token: string };

export type MachineRequest =
  | EnrollRequest
  | { readonly op: "list" }
  | { readonly op: "config"; readonly machine: string }
  /** One key's new value as text, "" to unset it. */
  | { readonly op: "config-set"; readonly machine: string; readonly key: string; readonly value: string }
  /** `machine`'s ~/.omo/omo.jsonc categories and the models omo there can run; read where `MachineRow.omo` is true. */
  | { readonly op: "omo-models"; readonly machine: string }
  /**
   * Sets `category`'s model in `machine`'s ~/.omo/omo.jsonc to `model` (`provider/model`) with `reasoning` (a
   * DORI_THINKING_LEVELS value, "" for none), replacing its whole `models` list; `model` "" unsets the category's models.
   */
  | { readonly op: "omo-model-set"; readonly machine: string; readonly category: string; readonly model: string; readonly reasoning: string }
  /** `machine`: the host (`HOST_MACHINE`) or a runner's label. */
  | { readonly op: "install"; readonly machine: string; readonly tool: MachineTool }
  /**
   * Signs omo provider `provider` in on `machine` the way `authType` names: an OAuth sign-in, or an
   * API key the job then asks for. `account` (`SignedInAccount.name`) signs that account alone in again,
   * a new API key taking its key's place; `add` adds one more account and leaves the others as they are, where
   * `MachineAccount.canAdd` is true. With neither, Claude signs its first account in again, or a first one; no request
   * has both.
   */
  | {
    readonly op: "login"; readonly machine: string; readonly provider: string; readonly authType: ProviderAuthType;
    readonly account?: string; readonly add?: true;
  }
  /** Removes `account` (`SignedInAccount.name`) of `provider` from omo on `machine`; its other accounts stay. */
  | { readonly op: "account-remove"; readonly machine: string; readonly provider: string; readonly authType: ProviderAuthType; readonly account: string }
  /** Answers what sign-in `job` asks (`SignInPrompt.ask`); the answer is passed on to omo and never kept or logged. */
  | { readonly op: "login-answer"; readonly job: string; readonly value: string }
  | { readonly op: "cancel"; readonly job: string }
  /** `label` "" derives one from the host name. */
  | { readonly op: "precheck"; readonly target: string; readonly label: string }
  | { readonly op: "add-ssh"; readonly target: string; readonly label: string }
  /**
   * `address`: the new computer's private IP address on the LAN or Tailscale. Left out, the
   * new computer finds it and sends it with its first installer download.
   */
  | { readonly op: "enroll-code"; readonly label: string; readonly address?: string; readonly relay?: RunnerRelayLink; readonly relayError?: string }
  /**
   * Removes an added machine: revokes its runner's key, closes its connection and forgets it. The
   * host (`HOST_MACHINE`) and a machine an open lane runs on are refused.
   */
  | { readonly op: "revoke"; readonly machine: string }
  /**
   * Gives `machine` (the host or a runner's label) the name `name`, "" to go back to its label. Refused when the name
   * is another machine's label or name, so `--machine` still names one machine.
   */
  | { readonly op: "rename"; readonly machine: string; readonly name: string };

export type MachineOp = MachineRequest["op"];

/** What each request answers with. */
export type MachineResults = {
  readonly list: { readonly machines: readonly MachineRow[]; readonly jobs: readonly MachineJob[] };
  readonly config: { readonly config: RunnerConfigView };
  readonly "config-set": { readonly config: RunnerConfigView };
  readonly "omo-models": { readonly omo: OmoModelsView };
  readonly "omo-model-set": { readonly omo: OmoModelsView };
  readonly install: { readonly job: MachineJob };
  readonly login: { readonly job: MachineJob };
  readonly "login-answer": { readonly job: MachineJob };
  readonly "account-remove": { readonly job: MachineJob };
  readonly cancel: { readonly job: MachineJob };
  readonly precheck: { readonly precheck: RunnerPrecheck };
  readonly "add-ssh": { readonly job: MachineJob };
  readonly "enroll-code": { readonly enrollment: Enrollment };
  readonly revoke: { readonly revoked: string };
  /** The name it has now; `null` once it goes by its label again. */
  readonly rename: { readonly name: string | null };
  readonly "enroll-bootstrap": { readonly script: string };
  readonly "enroll-script": { readonly script: string };
  readonly "enroll-exchange": { readonly enrolled: string };
  readonly "enroll-status": { readonly status: EnrollStatus };
};

/**
 * `GET /api/machines/addresses`: the addresses a new computer can download the runner from, as `http://<ip>:<port>`,
 * the ones this server listens on in the LAN's or Tailscale's private ranges; empty when it listens on none of them.
 */
export type MachineAddresses = { readonly ok: true; readonly addresses: readonly string[] };

/** The answer to a request, or why it was refused; `refused` when a download token or code did not match. */
export type MachineReply<O extends MachineOp = MachineOp> =
  | ({ readonly ok: true } & MachineResults[O])
  | { readonly ok: false; readonly error: string; readonly refused?: boolean };
