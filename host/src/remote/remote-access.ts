// Remote access on the host (src/lib/remote-access.ts): signs this machine in to the service with
// the device authorization flow and turns remote access on there. While it is on, the relay uplink
// (host/src/relay/uplink.ts) proves the machine's link with its machine token, and the web app built
// for the relay opens the machine at its host id. Remote access is on by default: signing in turns it on, and it comes
// back on after every restart until it is turned off (`disconnect`, under Settings > Advanced). What it needs to come
// back (the machine token, the handle, whether it is on, whether it was turned off) is kept in `remote-access.json` in
// the data directory, readable by the owner only; a file from before the handle's address was removed also holds a
// `hostname`, which nothing reads.

import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AccountGitHubReply,
  ConnectPollReply,
  ConnectRequest,
  ConnectStart,
  EnableReply,
  EnableRequest,
  GitHubInstallation,
  GitHubView,
  RelayApp,
  RemoteAccessState,
  RemoteAccessView,
  RemoteOp,
  ServiceError,
} from "../../../src/lib/remote-access.ts";
import type { RunnerRelayLink } from "../../../src/lib/machines.ts";
import type { LinkCodeReply } from "../../../src/lib/remote-access.ts";
import { relayLink } from "../../../src/lib/remote-access.ts";

export const STATE_FILE = "remote-access.json";

type Saved = {
  readonly service: string;
  readonly machineToken: string;
  readonly handle: string;
  /** Whether the service turned remote access on for this machine: the relay uplink runs only while it did. */
  readonly enabled: boolean;
  /** Whether it was turned off here; until it is, every restart turns it on, even after a start that never finished. */
  readonly turnedOff: boolean;
};

export type RemoteAccessOptions = {
  readonly dataDir: string;
  /** The service origin, e.g. `https://toodo.dev`. */
  readonly service: string;
  /** The name the approval page shows for this machine. */
  readonly machine: string;
  /** The host id of the relay uplink, when the host keeps one: the view names it while remote access is on. */
  readonly relayHost?: string;
  /** The relay's origin (`TOODO_RELAY`) when the host keeps an uplink: a Dori runner this machine adds uplinks there too. */
  readonly relay?: string;
  /** The app for this host's channel (`RELAY_APPS`): the view names it, and the service opens this machine there. */
  readonly relayApp: RelayApp;
  /** The first wait before a start the service or the network failed is tried again; it doubles up to five minutes. */
  readonly retryMs?: number;
  readonly fetch?: typeof fetch;
  readonly log?: (line: string) => void;
};

const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;

class ServiceFailure extends Error {
  constructor(readonly status: number, readonly code: ServiceError["error"] | null, message: string) {
    super(message);
  }
}

/** The file as saved, also by a host from before `turnedOff` was kept. */
type SavedFile = Omit<Saved, "turnedOff"> & { readonly turnedOff?: boolean };

const isSaved = (value: unknown): value is SavedFile => {
  if (typeof value !== "object" || value === null) return false;
  const saved = value as Record<string, unknown>;
  return ["service", "machineToken", "handle"].every((key) => typeof saved[key] === "string") && typeof saved.enabled === "boolean"
    && (saved.turnedOff === undefined || typeof saved.turnedOff === "boolean");
};

const isInstallation = (value: unknown): value is GitHubInstallation => {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  const repositories = entry.repositories;
  return Number.isSafeInteger(entry.installationId) && typeof entry.account === "string"
    && (entry.repositorySelection === "all" || entry.repositorySelection === "selected" || entry.repositorySelection === null)
    && (repositories === null || (Array.isArray(repositories) && repositories.every((name) => typeof name === "string")))
    && (entry.repositoryCount === null || Number.isSafeInteger(entry.repositoryCount))
    && typeof entry.manageUrl === "string" && typeof entry.connectedAt === "number";
};

/**
 * The service's reply to `GET /api/v1/github/installations`, checked field by field: one malformed installation rejects
 * the whole reply rather than being dropped, since a missing installation would read as a repository the App does not
 * reach.
 */
function parseGitHubReply(value: unknown, origin: string): AccountGitHubReply {
  const reply = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  if (reply === null || !(reply.installUrl === null || typeof reply.installUrl === "string")
    || !Array.isArray(reply.installations) || !reply.installations.every(isInstallation)) {
    throw new Error(`${origin}/api/v1/github/installations answered with something other than the account's installations`);
  }
  return {
    installUrl: reply.installUrl,
    installations: reply.installations.map(({ installationId, account, repositorySelection, repositories, repositoryCount, manageUrl, connectedAt }) => ({
      installationId, account, repositorySelection, repositories, repositoryCount, manageUrl, connectedAt,
    })),
  };
}

export class RemoteAccess {
  #state: RemoteAccessState = { state: "off" };
  #saved: Saved | null;
  #poll: ReturnType<typeof setTimeout> | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #retryDelay: number;
  /** Bumped by every change, so a sign-in or start that a later change overtook drops its result. */
  #generation = 0;
  readonly #listeners = new Set<(view: RemoteAccessView) => void>();
  readonly #fetch: typeof fetch;
  readonly #log: (line: string) => void;

  private constructor(private readonly options: RemoteAccessOptions, saved: Saved | null) {
    this.#saved = saved;
    this.#retryDelay = options.retryMs ?? FIRST_RETRY_MS;
    this.#fetch = options.fetch ?? fetch;
    this.#log = options.log ?? ((line) => { console.log(line); });
    if (saved !== null) this.#set({ state: "stopped", handle: saved.handle });
  }

  /** The remote access of `options.dataDir`, as it was left; {@link resume} turns it back on. */
  static async load(options: RemoteAccessOptions): Promise<RemoteAccess> {
    let saved: Saved | null = null;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(options.dataDir, STATE_FILE), "utf8"));
      // A file from before `turnedOff` was kept is off only when it was turned off: that was the way to leave it off.
      if (isSaved(parsed) && parsed.service === options.service) saved = { ...parsed, turnedOff: parsed.turnedOff ?? !parsed.enabled };
    } catch {
      saved = null;
    }
    return new RemoteAccess(options, saved);
  }

  /** Calls `listener` with every new state until the returned function is called. */
  subscribe(listener: (view: RemoteAccessView) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #set(state: RemoteAccessState): void {
    this.#state = state;
    const view = this.view();
    for (const listener of this.#listeners) listener(view);
  }

  view(): RemoteAccessView {
    const relayHost = this.relayToken() === null ? undefined : this.options.relayHost;
    return {
      ...this.#state,
      service: this.options.service,
      ...(relayHost === undefined ? {} : { relayHost, relayApp: this.options.relayApp }),
    };
  }

  /** The machine token while remote access is on: the relay uplink proves this machine's toodo.dev link with it. */
  relayToken(): string | null {
    return this.#saved?.enabled === true ? this.#saved.machineToken : null;
  }

  /**
   * The machine token while this machine is signed in to the service, whether remote access is on or off: the GitHub
   * event queue (host/src/github-feed.ts) is read with it either way. Null while it is not signed in.
   */
  machineToken(): string | null {
    return this.#saved?.machineToken ?? null;
  }

  /** Turns remote access back on after a restart unless it was turned off. */
  async resume(): Promise<void> {
    if (this.#saved !== null && !this.#saved.turnedOff) await this.#enable(this.#generation).catch(() => undefined);
  }

  /**
   * Checks a grant a browser brought from its toodo.dev sign-in: true once the service used it up for this machine,
   * false when it refused it or remote access is off. A failure of the service or the network throws.
   */
  async redeemGrant(grant: string): Promise<boolean> {
    const token = this.relayToken();
    if (token === null) return false;
    try {
      await this.#call("/api/v1/relay/grant", { grant }, token);
      return true;
    } catch (error) {
      if (error instanceof ServiceFailure && error.status < 500) return false;
      throw error;
    }
  }

  /**
   * A one-time link code for the account this machine is signed in to, for a Dori runner a pasted command adds: it links
   * itself with it and uplinks to the same relay, so the supervisor reaches it there when its private address does not
   * answer. Null while this machine is not signed in or keeps no relay uplink; a refusal or a failure of the service
   * throws.
   */
  async relayLink(): Promise<RunnerRelayLink | null> {
    const saved = this.#saved;
    const relay = this.options.relay;
    if (saved === null || relay === undefined) return null;
    const { linkCode } = await this.#call<LinkCodeReply>("/api/v1/relay/link-code", {}, saved.machineToken);
    return { service: saved.service, relay, linkCode };
  }

  /**
   * The GitHub App installations of the account this machine is signed in to, read from the service with the machine
   * token, whether remote access is on or off; `signed-out` while it is not signed in. A refusal of the service, a
   * failure, or a reply of another shape throws.
   */
  async github(): Promise<GitHubView> {
    const saved = this.#saved;
    if (saved === null) return { state: "signed-out" };
    const reply = await this.#call("/api/v1/github/installations", undefined, saved.machineToken);
    return { state: "connected", ...parseGitHubReply(reply, saved.service) };
  }

  /** One change; a `connect` with `linkCode` signs a machine not yet signed in to the code's account at once. */
  async change(op: RemoteOp, linkCode?: string): Promise<RemoteAccessView> {
    const generation = ++this.#generation;
    this.#cancelTimers();
    switch (op) {
      case "connect":
        // A machine the service no longer knows (its server link was disconnected on toodo.dev) is signed out by the
        // enable it tries first, and signs in again at once.
        if (this.#saved !== null) await this.#enable(generation).catch((error: unknown) => { if (this.#saved !== null) throw error; });
        if (this.#saved === null && generation === this.#generation) await this.#startSignIn(generation, linkCode);
        break;
      case "disconnect":
        if (this.#saved !== null) {
          await this.#call("/api/v1/remote/disable", {}, this.#saved.machineToken).catch((error: unknown) => {
            if (!(error instanceof ServiceFailure && error.status === 401)) throw error;
          });
          await this.#save({ ...this.#saved, enabled: false, turnedOff: true });
          this.#set({ state: "stopped", handle: this.#saved.handle });
        } else {
          this.#set({ state: "off" });
        }
        break;
      case "forget":
        if (this.#saved !== null) {
          // Signing out is this machine's to decide: a service that cannot answer does not keep it signed in. The
          // route and token left on the service go when the handle is released there.
          await this.#call("/api/v1/remote/forget", {}, this.#saved.machineToken).catch((error: unknown) => {
            if (error instanceof ServiceFailure && error.status === 401) return;
            this.#log(`REMOTE_ACCESS_FORGET_UNCONFIRMED ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        await this.#save(null);
        this.#set({ state: "off" });
        break;
    }
    return this.view();
  }

  async stop(): Promise<void> {
    this.#generation++;
    this.#cancelTimers();
  }

  async #startSignIn(generation: number, linkCode: string | undefined): Promise<void> {
    // This machine links as the account's server, which toodo.dev refuses while the account has another one.
    const start: ConnectStart = { machine: this.options.machine, role: "server", ...(linkCode === undefined ? {} : { linkCode }) };
    const request = await this.#call<ConnectRequest>("/api/v1/connect", start);
    if (generation !== this.#generation) return;
    if (linkCode !== undefined) {
      // The link code approved the request on the service already: collect the machine token now.
      this.#log(`REMOTE_ACCESS_LINKING ${this.options.machine}`);
      await this.#pollOnce(request, generation);
      return;
    }
    this.#set({ state: "connecting", userCode: request.userCode, verificationUrl: request.verificationUrl, expiresAt: request.expiresAt });
    this.#log(`REMOTE_ACCESS_CONNECTING approve ${request.userCode} at ${request.verificationUrl}`);
    this.#schedulePoll(request, generation);
  }

  #schedulePoll(request: ConnectRequest, generation: number): void {
    this.#poll = setTimeout(() => {
      this.#poll = null;
      void this.#pollOnce(request, generation);
    }, Math.max(1, request.interval) * 1000);
  }

  async #pollOnce(request: ConnectRequest, generation: number): Promise<void> {
    let reply: ConnectPollReply;
    try {
      reply = await this.#call<ConnectPollReply>("/api/v1/connect/token", { deviceCode: request.deviceCode });
    } catch (error) {
      if (generation !== this.#generation) return;
      if (error instanceof ServiceFailure && error.status < 500) {
        this.#fail(null, `signing in to ${this.options.service} failed: ${error.message}`);
        return;
      }
      // The service or the network failed for a moment: ask again until the request expires.
      if (Date.now() / 1000 < request.expiresAt) this.#schedulePoll(request, generation);
      else this.#fail(null, "the sign-in request expired; turn remote access on again");
      return;
    }
    if (generation !== this.#generation) return;
    switch (reply.status) {
      case "pending":
        this.#schedulePoll(request, generation);
        return;
      case "denied":
        this.#fail(null, "the sign-in was denied on the service");
        return;
      case "expired":
        this.#fail(null, "the sign-in request expired before it was approved; turn remote access on again");
        return;
      case "approved":
        await this.#save({ service: this.options.service, machineToken: reply.machineToken, handle: reply.handle, enabled: false, turnedOff: false });
        this.#log(`REMOTE_ACCESS_SIGNED_IN handle ${reply.handle}`);
        await this.#enable(generation).catch(() => undefined);
    }
  }

  async #enable(generation: number): Promise<void> {
    const saved = this.#saved;
    if (saved === null) return;
    this.#set({ state: "starting", handle: saved.handle });
    let reply: EnableReply;
    try {
      const request: EnableRequest = { app: this.options.relayApp };
      reply = await this.#call<EnableReply>("/api/v1/remote/enable", request, saved.machineToken);
    } catch (error) {
      if (generation !== this.#generation) return;
      if (error instanceof ServiceFailure && error.status === 401) {
        // The service no longer knows this machine (its handle was released): sign in again.
        await this.#save(null);
        this.#fail(null, `this machine is no longer signed in to ${this.options.service}; turn remote access on to sign in again`);
      } else {
        this.#fail(saved.handle, error instanceof Error ? error.message : String(error));
        // The service or the network failed for a while (an outage, a deploy): try again until it answers.
        if (!(error instanceof ServiceFailure) || error.status >= 500) this.#scheduleRetry(generation);
      }
      throw error;
    }
    if (generation !== this.#generation) return;
    this.#retryDelay = this.options.retryMs ?? FIRST_RETRY_MS;
    await this.#save({ service: saved.service, machineToken: saved.machineToken, handle: reply.handle, enabled: true, turnedOff: false });
    this.#set({ state: "online", handle: reply.handle });
    const { relayHost, relayApp } = this.options;
    this.#log(`REMOTE_ACCESS_ONLINE ${reply.handle}${relayHost === undefined ? "" : ` ${relayLink(relayHost, relayApp)}`}`);
  }

  #fail(handle: string | null, error: string): void {
    this.#set({ state: "failed", handle, error });
    this.#log(`REMOTE_ACCESS_FAILED ${error}`);
  }

  #scheduleRetry(generation: number): void {
    const wait = this.#retryDelay;
    this.#retryDelay = Math.min(wait * 2, MAX_RETRY_MS);
    if (this.#retry !== null) clearTimeout(this.#retry);
    this.#log(`REMOTE_ACCESS_RETRY in ${wait} ms`);
    this.#retry = setTimeout(() => {
      this.#retry = null;
      if (generation === this.#generation) void this.#enable(generation).catch(() => undefined);
    }, wait);
  }

  #cancelTimers(): void {
    if (this.#poll !== null) clearTimeout(this.#poll);
    this.#poll = null;
    if (this.#retry !== null) clearTimeout(this.#retry);
    this.#retry = null;
    this.#retryDelay = this.options.retryMs ?? FIRST_RETRY_MS;
  }

  async #save(saved: Saved | null): Promise<void> {
    this.#saved = saved;
    const path = join(this.options.dataDir, STATE_FILE);
    if (saved === null) await rm(path, { force: true });
    else await writeFile(path, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  }

  /** POSTs `body` as JSON to `path` on the service, or GETs `path` when `body` is undefined. */
  async #call<T = unknown>(path: string, body: unknown, token?: string): Promise<T> {
    const get = body === undefined;
    const response = await this.#fetch(new URL(path, this.options.service), {
      method: get ? "GET" : "POST",
      headers: { ...(get ? {} : { "content-type": "application/json" }), ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
      ...(get ? {} : { body: JSON.stringify(body) }),
    });
    const reply: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const failure = typeof reply === "object" && reply !== null && "message" in reply ? (reply as ServiceError) : null;
      throw new ServiceFailure(response.status, failure?.error ?? null, failure?.message ?? `${this.options.service}${path} answered HTTP ${response.status}`);
    }
    return reply as T;
  }
}
