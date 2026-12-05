// PKCE challenge validation and verifier matching.

import { createHash } from "node:crypto";
import { sameSecret } from "../surface/auth.ts";

export function verifierMatches(verifier: string, challenge: string): boolean {
  return (
    /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) &&
    sameSecret(createHash("sha256").update(verifier).digest("base64url"), challenge)
  );
}

/** Whether `challenge` is the unpadded base64url of a SHA-256 digest. */
export function s256Challenge(challenge: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return false;
  // 43 characters carry 258 bits; the two past the digest must be zero.
  const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(challenge[42]!);
  return (last & 3) === 0;
}
