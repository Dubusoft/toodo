// Checking the subscription a browser sends before it is stored.

import { PushEndpoint, PushSubscriptionError, subscriptionKeys } from "../domain/push.ts";
import type { NewPushSubscription } from "../storage/push.ts";
import { fromBase64url, isValidPublicKey } from "./crypto.ts";

/** The JSON of a browser's `PushSubscription`; `expirationTime` is ignored. */
export type SubscriptionInput = {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
};

/** A subscription a device sent that cannot be stored. */
export class PushInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushInputError";
  }
}

/** Checks a browser's subscription: an https endpoint, base64url keys of the right
 * shape, and a public key on P-256. Whether the server may post to the endpoint is
 * `Push.admit`. */
export async function parseSubscription(input: SubscriptionInput): Promise<NewPushSubscription> {
  const decode = (name: string, text: string) => {
    const bytes = fromBase64url(text);
    if (bytes === null) throw new PushInputError(`push subscription key ${name} is not base64url`);
    return bytes;
  };
  let created: NewPushSubscription;
  try {
    const endpoint = PushEndpoint.parse(input.endpoint);
    created = { endpoint, keys: subscriptionKeys(decode("p256dh", input.keys.p256dh), decode("auth", input.keys.auth)) };
  } catch (error) {
    if (error instanceof PushSubscriptionError) throw new PushInputError(error.message);
    throw error;
  }
  if (!(await isValidPublicKey(created.keys.p256dh))) {
    throw new PushInputError("push subscription key p256dh is not a point on P-256");
  }
  return created;
}
