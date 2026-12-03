import { DurableObject } from "cloudflare:workers";
import type { ApnsEnvironment, NativePlatform, RegisteredDevice } from "../../src/lib/push-gateway/wire.ts";
import type { Env } from "./env.ts";
import { fail, ok, type Outcome } from "./errors.ts";
import { type Device, MAX_DEVICES, Store } from "./store.ts";

/**
 * One signing server at the gateway (keyed by its server id), over SQLite: its devices, its nonces, and its recently
 * delivered message ids (`Store`). The Worker has already checked the request's signature and time; every call that
 * answers a request first admits the request's nonce, so a replayed request is refused here, where the server's
 * requests are serialized. Calls are plain RPC and return plain data.
 */
export class PushServer extends DurableObject<Env> {
  readonly #store: Store;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = new Store(ctx.storage.sql);
  }

  #admit(nonce: string): boolean {
    return this.#store.admit(nonce, Date.now());
  }

  register(nonce: string, platform: NativePlatform, token: string, environment: ApnsEnvironment): Outcome<RegisteredDevice> {
    if (!this.#admit(nonce)) return fail("unauthorized", "nonce already used");
    const handle = this.#store.register(platform, token, environment, Date.now());
    return handle === undefined ? fail("rate_limited", `a server may register at most ${MAX_DEVICES} devices`) : ok({ handle });
  }

  unregister(nonce: string, handle: string): Outcome<null> {
    if (!this.#admit(nonce)) return fail("unauthorized", "nonce already used");
    return this.#store.remove(handle) ? ok(null) : fail("not_found", "no such device");
  }

  /** The device a push goes to, or null when message `id` was already delivered and the push is a repeat. */
  target(nonce: string, handle: string, id: string): Outcome<Device | null> {
    if (!this.#admit(nonce)) return fail("unauthorized", "nonce already used");
    const device = this.#store.device(handle);
    if (device === undefined) return fail("not_found", "no such device");
    return ok(this.#store.delivered(id, Date.now()) ? null : device);
  }

  /** The provider's answer to a push: a delivery is recorded, a token the provider no longer knows is forgotten. */
  settle(handle: string, id: string, gone: boolean): void {
    if (gone) this.#store.remove(handle);
    else this.#store.settle(handle, id, Date.now());
  }
}
