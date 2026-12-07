// Secrets the server generates.

import { randomBytes } from "node:crypto";

/** 32 random bytes, in hex. */
export function randomToken(): string {
  return randomBytes(32).toString("hex");
}
