// The server's changes of device handles at the push gateway: registering an app's token, and deleting the handles
// the server gave up, which storage queues in `native_push_removals`. A queued handle leaves the queue only once the
// gateway confirms it is gone, so a removal survives an unreachable gateway and a restart.
//
// Changes run one at a time. The gateway answers a token it knows with the handle it already has, so deleting that
// handle between a registration and its save would leave the device registered here and unknown there.

import type { Database } from "bun:sqlite";

import { finishNativeRemoval, queuedNativeRemovals } from "../storage/push.ts";
import { type Gateway, GatewayRefusal } from "./gateway.ts";

export class NativeRegistrations {
  readonly #db: Database;
  readonly #gateway: Gateway | null;
  readonly #closing = new AbortController();
  /** Settles, never rejecting, once every change asked for so far is done. */
  #chain: Promise<void> = Promise.resolve();
  /** Whether a removal pass waits in the chain; it reads the queue when it starts, so one covers every flush. */
  #passWaiting = false;

  constructor(db: Database, gateway: Gateway | null) {
    this.#db = db;
    this.#gateway = gateway;
  }

  /** Runs `run`, which registers a token at the gateway and saves its handle, with no other change at the gateway
   * meanwhile, and settles as it does. The signal aborts when the server stops. */
  register<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.#enqueue(() => run(this.#closing.signal));
  }

  /** Starts deleting the queued handles at the gateway in the background; what fails stays queued for the next
   * flush. */
  flush(): void {
    const gateway = this.#gateway;
    if (gateway === null || this.#passWaiting || this.#closing.signal.aborted) return;
    this.#passWaiting = true;
    void this.#enqueue(() => {
      this.#passWaiting = false;
      return this.#removeQueued(gateway);
    });
  }

  /** Resolves once nothing is queued to run or running. */
  async idle(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.#chain;
      await seen;
    } while (seen !== this.#chain);
  }

  /** Aborts the running request and resolves once nothing uses the database any more; handles not deleted yet stay
   * queued for the next start. */
  async close(): Promise<void> {
    this.#closing.abort();
    await this.idle();
  }

  #enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#chain.then(run);
    this.#chain = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /** One pass over the queue. A refusal concerns its handle alone; any other failure ends the pass, so an unreachable
   * gateway costs one timeout however many handles wait. */
  async #removeQueued(gateway: Gateway): Promise<void> {
    const { signal } = this.#closing;
    try {
      for (const handle of queuedNativeRemovals(this.#db)) {
        if (signal.aborted) return;
        try {
          await gateway.unregister(handle, signal);
        } catch (error) {
          if (!(error instanceof GatewayRefusal)) throw error;
          // A refusal quotes the answer's body, which may repeat the request's path.
          logFailure(error.message.replaceAll(handle, "<handle>"));
          continue;
        }
        finishNativeRemoval(this.#db, handle);
      }
    } catch (error) {
      if (!signal.aborted) logFailure(error instanceof Error ? error.message : String(error));
    }
  }
}

function logFailure(message: string): void {
  console.error(`toodo-server: cannot delete a device at the push gateway, will try again: ${message}`);
}
