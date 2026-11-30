// Remote access on the host (src/lib/remote-access.ts): signs this machine in to the service with
// the device authorization flow, asks it for the connector of the machine's handle, and keeps the
// connector running so `https://<handle>.<suffix>` reaches the core's tunnel port. What it needs to
// come back after a restart (the machine token, the handle, whether it was on) is kept in
// `remote-access.json` in the data directory, readable by the owner only.

import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ConnectPollReply,
  ConnectRequest,
  Connector,
  EnableReply,
  RemoteAccessState,
  RemoteAccessView,
  RemoteOp,
  ServiceError,
} from "../../../src/lib/remote-access.ts";
import { ConnectorSupervisor, type ConnectorEvent, ensureCloudflared } from "./cloudflared.ts";

export const STATE_FILE = "remote-access.json";

type Saved = {
  readonly service: string;
  readonly machineToken: string;
  readonly handle: string;
  readonly hostname: string;
  readonly enabled: boolean;
};

export type RunningConnector = { readonly stop: () => Promise<void> };

/** Starts the connector the service issued and reports its events until stopped. */
export type StartConnector = (connector: Connector, onEvent: (event: ConnectorEvent) => void) => Promise<RunningConnector>;

export const cloudflaredStarter = (dir: string): StartConnector => async (connector, onEvent) => {
  const binary = await ensureCloudflared(dir);
  const supervisor = new ConnectorSupervisor(binary, connector.token, onEvent);
  supervisor.start();
  return supervisor;
};

export type RemoteAccessOptions = {
  readonly dataDir: string;
  /** The service origin, e.g. `https://toodo.dev`. */
  readonly service: string;
  /** The name the approval page shows for this machine. */
  readonly machine: string;
  /** The port of the core's tunnel port on loopback, opened when it is not yet. */
  readonly tunnelPort: () => Promise<number>;
  readonly startConnector: StartConnector;
  /** The host id of the relay uplink, when the host keeps one: the view names it while remote access is on. */
  readonly relayHost?: string;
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

const isSaved = (value: unknown): value is Saved => {
  if (typeof value !== "object" || value === null) return false;
  const saved = value as Record<string, unknown>;
  return ["service", "machineToken", "handle", "hostname"].every((key) => typeof saved[key] === "string") && typeof saved.enabled === "boolean";
};

export class RemoteAccess {
  #state: RemoteAccessState = { state: "off" };
  #saved: Saved | null;
  #connector: RunningConnector | null = null;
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
    if (saved !== null) this.#set({ state: "stopped", handle: saved.handle, url: `https://${saved.hostname}` });
  }

  /** The remote access of `options.dataDir`, as it was left; {@link resume} turns it back on. */
  static async load(options: RemoteAccessOptions): Promise<RemoteAccess> {
    let saved: Saved | null = null;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(options.dataDir, STATE_FILE), "utf8"));
      if (isSaved(parsed) && parsed.service === options.service) saved = parsed;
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
    return { ...this.#state, service: this.options.service, ...(relayHost === undefined ? {} : { relayHost }) };
  }

  /** The machine token while remote access is on: the relay uplink proves this machine's toodo.dev link with it. */
  relayToken(): string | null {
    return this.#saved?.enabled === true ? this.#saved.machineToken : null;
  }

  /** Turns the connector back on after a restart when it was on. */
  async resume(): Promise<void> {
    if (this.#saved?.enabled) await this.#enable(this.#generation).catch(() => undefined);
  }

  async change(op: RemoteOp): Promise<RemoteAccessView> {
    const generation = ++this.#generation;
    this.#cancelTimers();
    switch (op) {
      case "connect":
        if (this.#saved === null) await this.#startSignIn(generation);
        else await this.#enable(generation);
        break;
      case "disconnect":
        await this.#stopConnector();
        if (this.#saved !== null) {
          await this.#call("/api/v1/remote/disable", {}, this.#saved.machineToken).catch((error: unknown) => {
            if (!(error instanceof ServiceFailure && error.status === 401)) throw error;
          });
          await this.#save({ ...this.#saved, enabled: false });
          this.#set({ state: "stopped", handle: this.#saved.handle, url: `https://${this.#saved.hostname}` });
        } else {
          this.#set({ state: "off" });
        }
        break;
      case "forget":
        await this.#stopConnector();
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
    await this.#stopConnector();
  }

  async #startSignIn(generation: number): Promise<void> {
    const request = await this.#call<ConnectRequest>("/api/v1/connect", { machine: this.options.machine });
    if (generation !== this.#generation) return;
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
        await this.#save({ service: this.options.service, machineToken: reply.machineToken, handle: reply.handle, hostname: reply.hostname, enabled: false });
        this.#log(`REMOTE_ACCESS_SIGNED_IN handle ${reply.handle}`);
        await this.#enable(generation).catch(() => undefined);
    }
  }

  async #enable(generation: number): Promise<void> {
    const saved = this.#saved;
    if (saved === null) return;
    const url = `https://${saved.hostname}`;
    this.#set({ state: "starting", handle: saved.handle, url });
    let reply: EnableReply;
    try {
      const port = await this.options.tunnelPort();
      reply = await this.#call<EnableReply>("/api/v1/remote/enable", { port }, saved.machineToken);
    } catch (error) {
      if (generation !== this.#generation) return;
      // A refused enable (a suspended or released handle) must not leave the previous connector serving the address.
      if (error instanceof ServiceFailure && error.status < 500) await this.#stopConnector();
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
    await this.#stopConnector();
    const enabled: Saved = { ...saved, handle: reply.handle, hostname: reply.hostname, enabled: true };
    await this.#save(enabled);
    const live = `https://${reply.hostname}`;
    const { connector } = reply;
    if (connector === null) {
      // Another machine of the handle serves the address; the relay uplink still runs on this machine's token.
      this.#set({ state: "relay", handle: reply.handle, url: live });
      this.#log(`REMOTE_ACCESS_RELAY_ONLY ${live} is served by another machine of ${reply.handle}`);
      return;
    }
    this.#set({ state: "starting", handle: reply.handle, url: live });
    try {
      this.#connector = await this.options.startConnector(connector, (event) => {
        if (generation !== this.#generation) return;
        if (event.kind === "online") {
          // cloudflared registers several edge connections; the first one brings the address online.
          if (this.#state.state === "online") return;
          this.#set({ state: "online", handle: reply.handle, url: live });
          this.#log(`REMOTE_ACCESS_ONLINE ${live}`);
        } else {
          this.#set({ state: "starting", handle: reply.handle, url: live });
          this.#log(`REMOTE_ACCESS_CONNECTOR_EXITED code ${event.code}, restart in ${event.retryInMs} ms: ${event.lastLine}`);
        }
      });
    } catch (error) {
      this.#fail(reply.handle, error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (generation !== this.#generation) await this.#stopConnector();
  }

  #fail(handle: string | null, error: string): void {
    const saved = this.#saved;
    this.#set({ state: "failed", handle, url: handle !== null && saved !== null ? `https://${saved.hostname}` : null, error });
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

  async #stopConnector(): Promise<void> {
    const connector = this.#connector;
    this.#connector = null;
    await connector?.stop();
  }

  async #save(saved: Saved | null): Promise<void> {
    this.#saved = saved;
    const path = join(this.options.dataDir, STATE_FILE);
    if (saved === null) await rm(path, { force: true });
    else await writeFile(path, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  }

  async #call<T = unknown>(path: string, body: unknown, token?: string): Promise<T> {
    const response = await this.#fetch(new URL(path, this.options.service), {
      method: "POST",
      headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    });
    const reply: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const failure = typeof reply === "object" && reply !== null && "message" in reply ? (reply as ServiceError) : null;
      throw new ServiceFailure(response.status, failure?.error ?? null, failure?.message ?? `${this.options.service}${path} answered HTTP ${response.status}`);
    }
    return reply as T;
  }
}
