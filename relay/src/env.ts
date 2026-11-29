import type { HostRelay } from "./host.ts";
import type { PassKeyStore } from "./pass.ts";
import type { PairSlot } from "./slot.ts";

export interface Env {
  readonly HOSTS: DurableObjectNamespace<HostRelay>;
  readonly SLOTS: DurableObjectNamespace<PairSlot>;
  readonly PASS_STORE: DurableObjectNamespace<PassKeyStore>;
  /** 60 upgrades without a valid proof per source per minute. */
  readonly CONNECT_LIMIT: RateLimit;
  /** 60 proven upgrades per host key per minute. */
  readonly KEY_LIMIT: RateLimit;
  /** 20 slot lookups per source per minute. */
  readonly PAIR_LIMIT: RateLimit;
  /** The pass keys, `kid:base64url-key` entries separated by commas; unset uses the key store's own key. */
  readonly PASS_KEYS?: string;
  readonly PENDING_TIMEOUT_MS?: string;
  readonly IDLE_TIMEOUT_MS?: string;
  readonly AUTH_TIMEOUT_MS?: string;
  readonly PASS_TTL_S?: string;
  readonly PROOF_WINDOW_S?: string;
  readonly PASS_REQUEST_S?: string;
  readonly PASS_KEYS_UNAVAILABLE?: string;
}

/** A numeric `--var` override, or its default; `clamp` keeps it at most the default. */
export function numberVar(value: string | undefined, fallback: number, clamp = false): number {
  const parsed = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return clamp ? Math.min(parsed, fallback) : parsed;
}
