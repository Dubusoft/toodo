import type { HostRelay } from "./host.ts";

export interface Env {
  readonly HOSTS: DurableObjectNamespace<HostRelay>;
  /** 60 upgrades per source address per minute, uplinks and sessions alike. */
  readonly CONNECT_LIMIT: RateLimit;
  /** toodo.dev's Worker, which says whether a machine token is linked to an account. */
  readonly SITE?: Fetcher;
  /** `off` admits every host that proves its key, without asking toodo.dev (local runs only). */
  readonly LINK_CHECK?: string;
  readonly PENDING_TIMEOUT_MS?: string;
  readonly IDLE_TIMEOUT_MS?: string;
  readonly AUTH_TIMEOUT_MS?: string;
}

/** A numeric `--var` override, or its default. */
export function numberVar(value: string | undefined, fallback: number): number {
  const parsed = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
