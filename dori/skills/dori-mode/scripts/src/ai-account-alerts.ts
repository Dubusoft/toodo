import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { deliverLaneMessage, queueSteering } from "./ci-follow.ts";
import { displayTime } from "./display-time.ts";
import type { FlowDeps } from "./done-flow.ts";
import { replaceFileAtomic } from "./durable-write.ts";
import { isRecord } from "./guards.ts";
import { openLaneMessages } from "./lane-messages.ts";
import { errLine } from "./line-text.ts";
import { readMachineNames } from "./machine-names.ts";
import { openOperations } from "./operations.ts";
import { factLanguage } from "./owner-post.ts";
import type { ProviderAccount, SignedInAccount } from "./provider-login.ts";
import { type Lane, ownerDriven, statusOf } from "./registry.ts";
import { readRunnerRows } from "./runner/hub.ts";

/**
 * Tells the owner once when an AI account of a machine must sign in again, once before a sign-in with a known end runs
 * out, and gets the lanes a refused sign-in stopped going again. omo's own warnings (`account_sign_in_ending`,
 * `account_failover`) reach only a session watched at that moment and are never repeated, so each machine's accounts
 * are read through its runner instead: every ACCOUNTS_READ_MS, and every STOPPED_READ_MS while a lane there waits on a
 * sign-in.
 */

const ACCOUNTS_READ_MS = 10 * 60_000;
const STOPPED_READ_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** How long before a sign-in ends the owner hears of it. */
const ENDING_MS = 3 * DAY_MS;
/** A sign-in that ends this much later than the one last seen is a new one. */
const NEW_SIGN_IN_MS = 60 * 60_000;
/** How long a stopped lane waits for its refused account to show before the owner is told from the lane alone. */
const UNNAMED_AFTER_MS = 3 * 60_000;

export const AI_ACCOUNTS_STATE_FILE = "ai-accounts.json";

/** What the owner was last told of an account's sign-in and when (`at`), and when that sign-in ends as last read. */
type AccountState = { readonly told?: "ending" | "expired"; readonly at?: number; readonly endsAt?: number };
/** `accounts` by `provider/account`; `stopped`: the providers whose stopped lanes the owner has heard of. */
type MachineState = { readonly accounts: Readonly<Record<string, AccountState>>; readonly stopped: readonly string[] };
type State = Record<string, MachineState>;

const loadState = (path: string): State => {
  let data: unknown;
  try { data = JSON.parse(readFileSync(path, "utf8")); } catch { return {}; }
  if (!isRecord(data)) return {};
  return Object.fromEntries(Object.entries(data).flatMap(([label, machine]): [string, MachineState][] =>
    isRecord(machine) && isRecord(machine.accounts) && Array.isArray(machine.stopped) ? [[label, machine as MachineState]] : []));
};

type StoppedLane = Lane & { readonly modelStop: NonNullable<Lane["modelStop"]> };
const waitsForSignIn = (lane: Lane): lane is StoppedLane => lane.modelStop?.cause === "login" && statusOf(lane) !== "paused";

const accountName = (a: SignedInAccount): string => a.displayName ?? a.name;
const laneName = (lane: Lane): string => (lane.task === undefined ? lane.key : `#${lane.task}`);

export type AiAccountDeps = {
  /** Posts one line to the owner through the durable outbox; a repeated id is a no-op. */
  readonly announce: (id: string, text: string) => void;
  readonly admitted: (machine?: string) => Promise<boolean>;
};

/** What the owner reads, in his language: Korean, or English for any other. */
const texts = (language: string | undefined, timeZone: string) => {
  const ko = factLanguage(language) === "ko";
  return {
    expired: (machine: string, provider: string, names: readonly string[], left: readonly string[], lanes: readonly Lane[]): string => {
      const who = names.join(", ");
      const stopped = lanes.map(laneName).join(", ");
      if (ko) {
        return [
          `${machine}의 ${provider} 로그인이 만료됐습니다${who ? `: ${who}` : ". 어느 계정인지는 확인하지 못했습니다"}.`,
          stopped ? `멈춘 작업: ${stopped}.` : left.length ? `남은 계정(${left.join(", ")})으로 작업을 이어 갑니다.` : "쓸 수 있는 계정이 없어 이 컴퓨터에서 이 로그인을 쓰는 작업이 멈춥니다.",
          `설정 > 에이전트의 AI 로그인에서 다시 로그인해 주세요.${left.length && !stopped ? "" : " 로그인하면 멈춘 작업이 이어집니다."}`,
        ].join(" ");
      }
      return [
        `The ${provider} sign-in on ${machine} expired${who ? `: ${who}` : "; which account could not be told"}.`,
        stopped ? `Stopped work: ${stopped}.` : left.length ? `Work goes on with the other accounts (${left.join(", ")}).` : "No account is left there, so work that uses this sign-in stops.",
        `Sign in again under Settings > Agent.${left.length && !stopped ? "" : " Stopped work goes on once you do."}`,
      ].join(" ");
    },
    ending: (machine: string, provider: string, name: string, endsAt: number): string => {
      const when = displayTime(endsAt, timeZone, "short");
      return ko
        ? `${machine}의 ${provider} 계정 ${name} 로그인이 ${when}에 끝납니다. 그 전에 설정 > 에이전트의 AI 로그인에서 다시 로그인하면 작업이 끊기지 않습니다.`
        : `The sign-in of ${provider} account ${name} on ${machine} ends ${when}. Sign in again under Settings > Agent before then and no work is interrupted.`;
    },
  };
};

const RESUME_TEXT = "[system] The AI sign-in your last model call was refused for works again. Go on with your work from where that call stopped it";

/**
 * Whether the runner resumed the lane's goal. omo blocks an active goal whose provider refused every account, and a
 * message gets one answer out of the lane but leaves the goal blocked (decision-resume.ts).
 */
const goalResumed = async (deps: FlowDeps, lane: Lane): Promise<boolean> =>
  (await deps.ops.turn(lane))?.hold === "goal-blocked" && (await deps.ops.resume(lane)).goal === "confirmed";

/** Gets `lane` going once per set of `usable` accounts; a lane its owner drives gets no automatic input. */
const resumeLane = async (deps: FlowDeps, lane: StoppedLane, usable: readonly SignedInAccount[]): Promise<void> => {
  const triedWith = usable.length ? JSON.stringify(usable.map(({ name, endsAt }) => [name, endsAt])) : undefined;
  if (ownerDriven(lane) || !lane.pane || lane.recoveryPending || triedWith === lane.modelStop.triedWith) return;
  if (triedWith !== undefined && !(await goalResumed(deps, lane))) {
    const messages = openLaneMessages(deps.config);
    const operations = deps.operations ?? openOperations(deps.config);
    try {
      const now = deps.clock.now();
      const message = queueSteering(messages, now, lane, { id: `sign-in-${lane.key}-${now}`, subject: `${lane.key} sign-in`, text: RESUME_TEXT });
      await deliverLaneMessage(deps, operations, messages, lane, message);
    } finally {
      if (!deps.operations) operations.close();
      messages.close();
    }
  }
  await deps.registry.update(lane.key, (current) =>
    current?.modelStop && !current.closedAt ? { ...current, modelStop: { ...current.modelStop, triedWith } } : undefined);
};

/** The sweep (supervise-sweeps.ts `ai-accounts`), with its state in `stateDir`/ai-accounts.json. */
export const aiAccountSweep = (deps: FlowDeps, { announce, admitted }: AiAccountDeps): (() => Promise<string[]>) => {
  const path = join(deps.config.stateDir, AI_ACCOUNTS_STATE_FILE);
  const state = loadState(path);
  const readAt = new Map<string, number>();

  const checkMachine = async (label: string, open: readonly Lane[]): Promise<void> => {
    const now = deps.clock.now();
    const stopped = open.filter(waitsForSignIn).filter((lane) => lane.runner === label);
    if (now - (readAt.get(label) ?? -Infinity) < (stopped.length ? STOPPED_READ_MS : ACCOUNTS_READ_MS)) return;
    if (!(await admitted(label))) return;
    readAt.set(label, now);
    const { accounts } = await deps.ops.observeMachine(label, { tools: true });
    // Lanes can stop on a provider omo does not list there, or while its accounts cannot be read.
    const named = new Map((accounts ?? []).map(({ id, name }) => [id, name]));
    for (const { modelStop: { provider = "" } } of stopped) if (!named.has(provider)) named.set(provider, provider || "AI");
    const prior = state[label] ?? { accounts: {}, stopped: [] };
    // An account omo leaves out of an answer keeps what was told of it.
    const next: Record<string, AccountState> = { ...prior.accounts };
    const heardStops: string[] = [];
    const machine = readMachineNames(deps.config.stateDir)[label] ?? label;
    const say = texts(deps.config.ownerLanguage, deps.config.displayTimeZone);
    const resumes: Promise<void>[] = [];
    for (const [id, name] of named) {
      checkProvider({ id, name }, (accounts ?? []).flatMap((row) => (row.id === id ? row.signedIn ?? [] : [])));
    }
    state[label] = { accounts: next, stopped: heardStops };
    mkdirSync(dirname(path), { recursive: true });
    replaceFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`, 0o600);
    await Promise.all(resumes);

    function checkProvider(provider: Pick<ProviderAccount, "id" | "name">, rows: readonly SignedInAccount[]): void {
      const waiting = stopped.filter((lane) => (lane.modelStop.provider ?? "") === provider.id);
      const refused = new Set(waiting.flatMap((lane) => lane.modelStop.accounts ?? []));
      const over = (a: SignedInAccount): boolean => a.state === "needs-sign-in" || (a.endsAt !== undefined && a.endsAt <= now);
      const usable = rows.filter((a) => a.state === "ready" && !over(a));
      const expired: string[] = [];
      for (const account of rows) {
        const id = `${provider.id}/${account.name}`;
        const seen = prior.accounts[id] ?? {};
        const works = usable.includes(account);
        const renewed = works && account.endsAt !== undefined && account.endsAt > (seen.endsAt ?? now) + NEW_SIGN_IN_MS;
        // omo tries a refused account again now and then and shows it as usable until the next refusal: that alone is
        // no new sign-in, so what was told of it stands for a day.
        const outlived = works && seen.told === "expired" && now - (seen.at ?? 0) >= DAY_MS;
        const endsAt = account.endsAt ?? seen.endsAt;
        const before = renewed || outlived ? undefined : seen.told;
        let told = before;
        if (over(account) || (refused.has(account.name) && !works)) {
          if (told !== "expired") expired.push(accountName(account));
          told = "expired";
        } else if (told === undefined && account.endsAt !== undefined && account.endsAt - now <= ENDING_MS) {
          announce(`ai-account-ending:${label}:${id}:${account.endsAt}`, say.ending(machine, provider.name, accountName(account), account.endsAt));
          told = "ending";
        }
        next[id] = { ...(told ? { told, at: told === before ? seen.at ?? now : now } : {}), ...(endsAt !== undefined ? { endsAt } : {}) };
      }
      const left = usable.map(accountName);
      if (expired.length) {
        announce(`ai-account-expired:${label}:${provider.id}:${now}`, say.expired(machine, provider.name, expired, left, waiting));
      }
      // A stop on an account that showed, or that the owner heard of before, needs no line of its own.
      const heard = prior.stopped.includes(provider.id) || expired.length > 0 || rows.some(over);
      const due = heard || waiting.some((lane) => now - lane.modelStop.at >= UNNAMED_AFTER_MS);
      if (waiting.length && due) {
        if (!heard) announce(`ai-account-refused:${label}:${provider.id}:${now}`, say.expired(machine, provider.name, [...refused], left, waiting));
        heardStops.push(provider.id);
      }
      for (const lane of waiting) resumes.push(resumeLane(deps, lane, usable));
    }
  };

  return async () => {
    const open = await deps.registry.open();
    const labels = [...new Set(readRunnerRows(deps.config.stateDir).map((row) => row.label))];
    const failures = await Promise.all(labels.map((label) => checkMachine(label, open).then(() => undefined, (e: unknown) => `${label}: ${errLine(e)}`)));
    const failed = failures.filter((line) => line !== undefined);
    if (failed.length) throw new Error(failed.join("; "));
    return [];
  };
};
