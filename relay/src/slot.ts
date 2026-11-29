import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";

/** A typed-code offer lives 10 minutes; an unsigned registration is kept that long. */
const OFFER_MS = 10 * 60_000;
const BUDGET_WINDOW_MS = 10 * 60_000;
const LOOKUPS_PER_SLOT = 10;
const LOOKUPS_PER_SOURCE = 3;

export interface SlotRecord {
  readonly hostId: string;
  readonly noiseStaticPub: string;
  readonly signPub: string;
  readonly expiresAt?: number;
  readonly slotSig?: string;
}

interface Stored extends SlotRecord {
  readonly until: number;
}

interface Budget {
  readonly all: number[];
  readonly bySource: Record<string, number[]>;
}

export type Lookup =
  | { readonly kind: "found"; readonly record: SlotRecord }
  | { readonly kind: "missing" }
  | { readonly kind: "limited" };

/** One pairing slot (the first 3 characters of a typed code): which host holds it, and its lookup budget. */
export class PairSlot extends DurableObject<Env> {
  async claim(record: SlotRecord, now: number): Promise<"registered" | "taken"> {
    const held = await this.ctx.storage.get<Stored>("record");
    if (held !== undefined && held.hostId !== record.hostId && held.until > now) return "taken";
    const until = record.expiresAt ?? now + OFFER_MS;
    await this.ctx.storage.put("record", { ...record, until } satisfies Stored);
    await this.#expireAt(until);
    return "registered";
  }

  async release(hostId: string): Promise<void> {
    const held = await this.ctx.storage.get<Stored>("record");
    if (held?.hostId === hostId) await this.ctx.storage.delete("record");
  }

  async lookup(source: string, now: number): Promise<Lookup> {
    const stored = await this.ctx.storage.get<Budget>("budget");
    const recent = (times: readonly number[] | undefined): number[] =>
      (times ?? []).filter((time) => now - time < BUDGET_WINDOW_MS);
    const all = recent(stored?.all);
    const bySource = Object.fromEntries(
      Object.entries(stored?.bySource ?? {})
        .map(([key, times]) => [key, recent(times)] as const)
        .filter(([, times]) => times.length > 0),
    );
    const fromSource = bySource[source] ?? [];
    if (fromSource.length >= LOOKUPS_PER_SOURCE || all.length >= LOOKUPS_PER_SLOT) return { kind: "limited" };
    bySource[source] = [...fromSource, now];
    await this.ctx.storage.put("budget", { all: [...all, now], bySource } satisfies Budget);
    await this.#expireAt(now + BUDGET_WINDOW_MS);
    const held = await this.ctx.storage.get<Stored>("record");
    if (held === undefined || held.until <= now) return { kind: "missing" };
    const { until: _until, ...record } = held;
    return { kind: "found", record };
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const held = await this.ctx.storage.get<Stored>("record");
    const budget = await this.ctx.storage.get<Budget>("budget");
    const budgetUntil = Math.max(0, ...(budget?.all ?? [])) + BUDGET_WINDOW_MS;
    const next = Math.max(held?.until ?? 0, budgetUntil);
    if (next > now) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAll();
  }

  async #expireAt(time: number): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm < time) await this.ctx.storage.setAlarm(time);
  }
}
