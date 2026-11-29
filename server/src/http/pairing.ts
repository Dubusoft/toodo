// One-time pairing codes: a signed-in desktop shows one, as text and as a QR code, and a new
// device trades it for a device token of its own, so the shared web token never has to be
// typed on the phone or travel through a tunnel. Codes live in memory only: a restart drops
// the ones still pending, which only means showing a new one.

import { randomInt } from "node:crypto";
import { tokenHash } from "./auth.ts";

/** How long a code may be redeemed after it is shown. */
export const PAIRING_LIFETIME_MS = 5 * 60_000;

/** The most codes pending at once; a new one beyond it drops the oldest. */
const MAX_PENDING = 8;

/** Crockford's base32: no I, L, O, or U, so a code read off a screen is typed back right. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Characters in a code: 60 random bits. */
const LENGTH = 12;

/** A code as the server compares it: upper case, without the dashes and spaces it is shown
 * or typed with, and with the letters Crockford's base32 reads as digits. */
export function normalizePairingCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

export type PairingCode = {
  /** The code, in groups of four, e.g. `7K2M-9QXD-4TRB`. */
  readonly code: string;
  /** When it stops working, in Unix seconds. */
  readonly expiresAt: number;
};

/** The codes shown and not yet redeemed. */
export class PairingCodes {
  /** Pending codes by the hash of their normalized form, in the order they were shown. */
  readonly #pending = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  issue(): PairingCode {
    const now = this.#now();
    this.#dropExpired(now);
    if (this.#pending.size >= MAX_PENDING) this.#pending.delete(this.#pending.keys().next().value!);
    let code = "";
    for (let i = 0; i < LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
    const expires = now + PAIRING_LIFETIME_MS;
    this.#pending.set(tokenHash(code), expires);
    return { code: code.match(/.{4}/g)!.join("-"), expiresAt: Math.floor(expires / 1000) };
  }

  /** Whether `code` is pending; it never works again either way. */
  redeem(code: string): boolean {
    const now = this.#now();
    this.#dropExpired(now);
    return this.#pending.delete(tokenHash(normalizePairingCode(code)));
  }

  #dropExpired(now: number): void {
    for (const [hash, expires] of this.#pending) if (now >= expires) this.#pending.delete(hash);
  }
}
