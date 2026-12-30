// Signing in the provider accounts omo uses (an OAuth subscription such as Claude's or ChatGPT's, or an API key) on a
// Dori host, as Settings > Agent starts it. omo has no command for that sign-in, so this drives
// `omo --mode rpc` as omo's own clients do: `get_auth_providers` lists the providers omo signs in, an OAuth sign-in runs
// `login_start` with its extension UI requests (`extension_ui_request` / `extension_ui_response`), `auth_login_url` and
// `auth_login_end`, and an API key goes to `verify_api_key` and `login_api_key`. The owner opens the sign-in page on any
// device and pastes back what it gives (a code, or the address the page ends on), picks what omo asks (a region), or
// types the key; every answer reaches omo and nothing else. The supervisor runs it on its own host (machine-admin.ts)
// and a runner on its host (runner/tool-jobs.ts). Each provider's accounts come from `omo auth check`, which
// prints no credential without `--credentials`; a sign-in can name one of them to sign in again or add one more beside
// them, and `account_remove` removes one. omo names no email for a ChatGPT account, so that alone is read from the
// account's token on this host (`chatGptEmails`).
import { homedir } from "node:os";
import { join } from "node:path";

import { claudeSignInEnds } from "./claude-sign-in-end.ts";
import type { Runner } from "./run.ts";

/** How omo signs a provider in (src/lib/machines.ts ProviderAuthType). */
export type AuthType = "oauth" | "api_key";
/** The provider a sign-in is for (src/lib/machines.ts MachineProvider). */
export type Provider = { readonly id: string; readonly name: string; readonly authType: AuthType };
/** Why an OAuth sign-in cannot be finished from the web app (src/lib/machines.ts SignInBlock). */
export type SignInBlock = "device-code-hidden" | "browser-only";
/** The sign-in page and the question a sign-in waits on (src/lib/machines.ts SignInPrompt). */
export type SignIn = { readonly url: string | null; readonly ask: string | null; readonly options: readonly string[] | null; readonly secret: boolean };
/** One account omo holds for a provider (src/lib/machines.ts SignedInAccount). */
export type SignedInAccount = {
  readonly name: string; readonly displayName: string | null; readonly email: string | null; readonly plan: string | null;
  readonly state: "ready" | "needs-sign-in" | "limited"; readonly environment: boolean;
  /** When the sign-in ends for good (epoch ms); absent while unknown and from a runner that does not read it. */
  readonly endsAt?: number;
};
/** One provider omo lists on a host (src/lib/machines.ts MachineAccount). */
export type ProviderAccount = Provider & {
  readonly configured: boolean; readonly source: string | null; readonly envName: string | null; readonly accounts: number | null;
  readonly blocked: SignInBlock | null;
  /** The accounts omo says must sign in again; absent from a runner older than this list. */
  readonly needsSignIn?: readonly string[];
  /** Each account; absent while none is known and from a runner older than this list. */
  readonly signedIn?: readonly SignedInAccount[];
  /** Whether a sign-in can add one more account; absent while none is known and from a runner that cannot add one. */
  readonly canAdd?: boolean;
};

/** An omo provider id (src/lib/machines.ts PROVIDER_ID_PATTERN; not imported, to keep the web app's types out of the runner bundle). */
export const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** What a provider job does: sign a provider in, or remove one of its accounts. */
export type ProviderJobKind = "login" | "account-remove";
/**
 * Which account a provider job is for: `account` is signed in again or removed, and `add` signs in one more account,
 * leaving the others as they are. A sign-in with neither is omo's plain one.
 */
export type ProviderJobTarget = { readonly account?: string; readonly add?: boolean };

/** The command line a provider job's log opens with. */
export const providerCommand = (kind: ProviderJobKind, provider: Provider, { account, add }: ProviderJobTarget): string => {
  const named = account === undefined ? "" : ` account ${account}`;
  if (kind === "account-remove") return `omo --mode rpc (remove ${provider.id}${named})`;
  const action = add ? `add an account to ${provider.id}` : `sign in ${provider.id}${named}`;
  return `omo --mode rpc (${action}${provider.authType === "api_key" ? " with an API key" : ""})`;
};

/**
 * Refuses a job of `kind` on `listed` that omo cannot carry out: a sign-in the web app cannot finish, an `account`
 * that is not there or comes from the host's environment, which omo neither signs in nor removes, or an `add` where
 * `canAdd` does not say it can, or of a job that names an account or removes one.
 */
export const checkProviderJob = (kind: ProviderJobKind, listed: ProviderAccount, { account, add }: ProviderJobTarget): void => {
  if (kind === "login" && listed.blocked !== null) throw new Error(`${listed.name} cannot be signed in from the web app (${listed.blocked})`);
  if (add) {
    if (kind === "account-remove" || account !== undefined) throw new Error("only a sign-in that names no account can add one");
    if (listed.canAdd !== true) throw new Error(`${listed.name} cannot take another account there; its accounts are not known`);
    return;
  }
  if (account === undefined) {
    if (kind === "account-remove") throw new Error("a removal names the account to remove");
    return;
  }
  const held = listed.signedIn?.find((a) => a.name === account);
  if (held === undefined) throw new Error(`${listed.name} has no account ${account} there`);
  if (held.environment) throw new Error(`${account} of ${listed.name} is set by the environment there; change it on that machine`);
};

/** A sign-in the owner does not finish within this time ends failed. */
const PROVIDER_LOGIN_TIMEOUT_MS = 15 * 60_000;
const AUTH_CHECK_TIMEOUT_MS = 30_000;
const PROVIDER_LIST_TIMEOUT_MS = 30_000;
const ACCOUNT_REMOVE_TIMEOUT_MS = 60_000;
/** How often a sign-in that omo cancelled while its session was still starting (`session closed`) is started again. */
const SESSION_RESTARTS = 2;
/** How long a cancelled sign-in waits for omo's own end before it is killed. */
const CANCEL_GRACE_MS = 5_000;

/**
 * The OAuth sign-ins omo 5.1 cannot finish without a browser on the host. GitHub Copilot's device-code login reaches
 * RPC as the verification page only, without the code to enter there. Radius offers a browser login whose callback
 * goes to the host's localhost with no paste field, and a device-code login that loses its code the same way.
 */
const SIGN_IN_BLOCKED: Readonly<Record<string, SignInBlock>> = { "github-copilot": "device-code-hidden", radius: "browser-only" };

/** Why `provider` cannot be signed in from the web app, or null when it can. */
export const signInBlock = (provider: { readonly id: string; readonly authType: AuthType }): SignInBlock | null =>
  provider.authType === "oauth" ? SIGN_IN_BLOCKED[provider.id] ?? null : null;

/**
 * The choices a sign-in makes itself, matched by their label in the order omo asks, for the providers whose other
 * choices need a browser on the host. ChatGPT: "Continue with ChatGPT" needs an OmO-registered device, and the
 * device-code login loses its user code over RPC (omo sends only the verification URL), so it takes the legacy browser
 * login, whose paste field accepts the address the page ends on. Claude: the copy-code login, whose page shows the code
 * to paste. Any other provider's choice (Kimi's region, say) is the owner's.
 */
const ROUTES: Readonly<Record<string, readonly RegExp[]>> = {
  "anthropic-subscription": [/copy code/i],
  "chatgpt-subscription": [/^legacy/i, /^browser/i],
};

/**
 * The providers omo refuses `login_start`'s `slotId` for: a Claude account is a Claude CLI sign-in, which omo signs in
 * again when its name is the answer to ACCOUNT_NAME.
 */
const NAMED_BY_ANSWER: ReadonlySet<string> = new Set(["anthropic-subscription"]);

/**
 * omo's account-name question; answered with the account to sign in again, with a new name when adding one, or, when
 * neither is asked for, with its first existing one, or Enter for a first one.
 */
const ACCOUNT_NAME = /^Name for this account\b/;

/** The accounts omo's question lists as `existing: a, b; ...`. */
const existingAccounts = (title: string): readonly string[] =>
  /existing: ([^;)]+)/.exec(title)?.[1]?.split(",").map((name) => name.trim()) ?? [];

/** The account a sign-in signs in again: the first one omo's question lists, or "" for omo's default. */
export const accountToReuse = (title: string): string => existingAccounts(title)[0] ?? "";

/**
 * The name an added account gets: "" for omo's default when omo's question lists none, else the first free
 * `account-N` counting from one past their number. Enter would not do: Cursor CLI's default is `account-<count + 1>`
 * even when that name is taken, and signing in under it overwrites that account.
 */
export const newAccountName = (title: string): string => {
  const existing = existingAccounts(title);
  if (existing.length === 0) return "";
  let n = existing.length + 1;
  while (existing.includes(`account-${n}`)) n += 1;
  return `account-${n}`;
};

/**
 * How a sign-in of `provider` answers a choice of `options`: the option it takes itself, `"owner"` when the owner picks,
 * or undefined when it takes one itself and none is one it knows.
 */
export const routeChoice = (provider: string, options: readonly string[]): string | "owner" | undefined => {
  const routes = ROUTES[provider];
  return routes === undefined ? "owner" : routes.map((re) => options.find((o) => re.test(o))).find((o) => o !== undefined);
};

type ProviderJobEnd = { readonly state: "succeeded" | "failed" | "cancelled"; readonly error: string | null };

export type ProviderLoginHandle = {
  /** Passes the owner's answer to the question the sign-in waits on; throws when it waits on none or it is not a choice. */
  readonly answer: (value: string) => void;
  readonly cancel: () => void;
};

type RpcFrame = {
  readonly id?: string; readonly type?: string; readonly method?: string; readonly title?: string; readonly options?: unknown;
  readonly url?: string; readonly text?: string; readonly success?: boolean; readonly error?: string;
  readonly data?: { readonly ok?: boolean; readonly reason?: string; readonly replaced?: string; readonly notice?: string };
  readonly account?: { readonly name?: string }; readonly check?: { readonly outcome?: string; readonly reason?: string };
};

type Pending = { readonly id: string; readonly title: string; readonly options: readonly string[] | null; readonly secret: boolean };

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type ProviderJobOptions = ProviderJobTarget & {
  readonly provider: Provider; readonly env: Record<string, string>; readonly cwd: string;
  readonly onLog: (line: string) => void; readonly onSignIn: (signIn: SignIn) => void; readonly onEnd: (end: ProviderJobEnd) => void;
};

/** Starts the provider job `kind`, once checkProviderJob let it pass. */
export const startProviderJob = (kind: ProviderJobKind, opts: ProviderJobOptions): ProviderLoginHandle =>
  kind === "login" ? startProviderLogin(opts) : startAccountRemoval(opts);

/**
 * Removes `account` of `provider` from omo. It cannot be stopped halfway, so `cancel` does nothing: omo signs the
 * account out and then forgets it.
 */
const startAccountRemoval = ({ provider, account, env, cwd, onLog, onEnd }: ProviderJobOptions): ProviderLoginHandle => {
  let ended = false;
  let rpc: OmoRpc | undefined;
  const end = (error: string | null): void => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    rpc?.kill();
    onEnd({ state: error === null ? "succeeded" : "failed", error });
  };
  const timer = setTimeout(() => { end("omo did not answer in time"); }, ACCOUNT_REMOVE_TIMEOUT_MS);
  try {
    rpc = openRpc({
      env, cwd,
      onFrame: (frame) => {
        if (frame.type !== "response" || frame.id !== "remove") return;
        if (frame.success !== true) {
          end(frame.error ?? "omo refused to remove the account");
          return;
        }
        if (frame.data?.notice) onLog(frame.data.notice);
        onLog(`Removed account ${account}.`);
        end(null);
      },
      onReadError: (e) => { onLog(`omo's output could not be read: ${errorText(e)}`); },
      onExit: (code) => { end(`omo exited (code ${code}) before the account was removed`); },
    });
    rpc.send({ id: "remove", type: "account_remove", provider: provider.id, name: account });
  } catch (e) {
    queueMicrotask(() => { end(`omo could not start: ${errorText(e)}`); });
  }
  return { answer: () => { throw new Error("a removal asks nothing"); }, cancel: () => {} };
};

/**
 * Starts signing `provider` in inside omo: an OAuth sign-in, or an API key it asks the owner for. With `account` that
 * account alone is signed in again; omo only ever adds an API key, so a new key is stored first and the account's old
 * one removed after it. With `add` one more account is signed in and none is renewed or removed. `onLog` gets each step
 * as a line (never an answer), `onSignIn` the page and question whenever they change, and `onEnd` the outcome once.
 */
const startProviderLogin = (opts: ProviderJobOptions): ProviderLoginHandle => {
  const { account, add } = opts;
  const { id: provider, name, authType } = opts.provider;
  let ended = false;
  let cancelled = false;
  let restarts = 0;
  let url: string | null = null;
  let pending: Pending | null = null;
  /** The API key between its check and storing it; never logged. */
  let apiKey: string | null = null;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let rpc: OmoRpc | undefined;

  const end = (state: ProviderJobEnd["state"], error: string | null): void => {
    if (ended) return;
    ended = true;
    apiKey = null;
    clearTimeout(timer);
    clearTimeout(killTimer);
    rpc?.kill();
    opts.onEnd({ state, error });
  };
  const timer = setTimeout(() => {
    opts.onLog(`The sign-in was not finished within ${Math.round(PROVIDER_LOGIN_TIMEOUT_MS / 60_000)} minutes.`);
    end("failed", "timed out");
  }, PROVIDER_LOGIN_TIMEOUT_MS);
  const send = (frame: Record<string, unknown>): void => { rpc?.send(frame); };
  const publish = (): void => {
    opts.onSignIn({ url, ask: pending?.title ?? null, options: pending?.options ?? null, secret: pending?.secret ?? false });
  };
  const wait = (next: Pending): void => {
    pending = next;
    opts.onLog(`Waiting for the answer to: ${next.title}`);
    publish();
  };
  const startLogin = (): void => {
    if (authType === "api_key") wait({ id: "api-key", title: `API key for ${name}`, options: null, secret: true });
    else send({ id: "login", type: "login_start", provider, ...(account === undefined || NAMED_BY_ANSWER.has(provider) ? {} : { slotId: account }) });
  };
  const storeKey = (): void => {
    send({ id: "key", type: "login_api_key", provider, key: apiKey });
    apiKey = null;
  };

  const onResponse = (frame: RpcFrame): void => {
    if (frame.id === "providers") startLogin();
    else if (frame.id === "verify") {
      // A host that cannot check keys refuses the command: the key is stored unchecked, as when the provider has no probe.
      const data = frame.success === true ? frame.data : undefined;
      if (data?.ok === false && data.reason === "rejected") {
        opts.onLog("The provider rejected the key.");
        end("failed", "the provider rejected the key");
        return;
      }
      opts.onLog(data?.ok === true ? "The provider accepted the key." : `The key could not be checked (${data?.reason ?? "not supported"}); storing it.`);
      storeKey();
    } else if (frame.id === "key" && frame.success === true) {
      opts.onLog(frame.data?.replaced ? `Key stored; it replaced the ${frame.data.replaced} sign-in (omo kept a backup).` : "Key stored.");
      if (account === undefined) end("succeeded", null);
      else send({ id: "remove", type: "account_remove", provider, name: account });
    } else if (frame.id === "remove") {
      if (frame.success === true) {
        opts.onLog(`Removed the old key (account ${account}).`);
        end("succeeded", null);
      } else end("failed", `the new key is stored, but the old one (account ${account}) could not be removed: ${frame.error ?? "omo refused"}`);
    } else if (frame.success === false && frame.id !== "cancel") end("failed", frame.error ?? "omo refused the sign-in");
  };

  const onFrame = (frame: RpcFrame): void => {
    if (frame.type === "response") {
      onResponse(frame);
      return;
    }
    if (frame.type === "auth_login_url" && typeof frame.url === "string") {
      url = frame.url;
      opts.onLog(`Sign-in page: ${url}`);
      publish();
      return;
    }
    if (frame.type === "auth_login_progress" && typeof frame.text === "string") {
      opts.onLog(frame.text);
      return;
    }
    if (frame.type === "auth_login_end") {
      if (frame.success === true) {
        const as = frame.account?.name ? ` as account ${frame.account.name}` : "";
        const check = frame.check?.outcome ? `; connection test ${frame.check.outcome}${frame.check.reason ? ` (${frame.check.reason})` : ""}` : "";
        opts.onLog(`Signed in${as}${check}.`);
        end("succeeded", null);
      } else if (!cancelled && restarts < SESSION_RESTARTS && /session closed/i.test(frame.error ?? "")) {
        restarts += 1;
        url = null;
        pending = null;
        publish();
        opts.onLog("omo restarted its session; starting the sign-in again.");
        startLogin();
      } else {
        if (frame.error) opts.onLog(frame.error);
        end(cancelled ? "cancelled" : "failed", cancelled ? null : frame.error ?? "the sign-in failed");
      }
      return;
    }
    if (frame.type !== "extension_ui_request" || typeof frame.id !== "string") return;
    if (frame.method === "select") {
      const options = Array.isArray(frame.options) ? frame.options.filter((o): o is string => typeof o === "string") : [];
      const choice = routeChoice(provider, options);
      if (choice === "owner") {
        wait({ id: frame.id, title: frame.title ?? "Choose", options, secret: false });
        return;
      }
      if (choice === undefined) {
        send({ type: "extension_ui_response", id: frame.id, cancelled: true });
        end("failed", `omo offered sign-in choices this page cannot pick: ${options.join(" / ")}`);
        return;
      }
      opts.onLog(`${frame.title ?? "Choice"} ${choice}`);
      send({ type: "extension_ui_response", id: frame.id, value: choice });
    } else if (frame.method === "input") {
      const title = frame.title ?? "";
      if (ACCOUNT_NAME.test(title)) {
        const named = add ? newAccountName(title) : account ?? accountToReuse(title);
        opts.onLog(named && !add ? `Signing in account ${named} again.` : "Signing in a new account.");
        send({ type: "extension_ui_response", id: frame.id, value: named });
        return;
      }
      wait({ id: frame.id, title, options: null, secret: false });
    } else if (frame.method === "confirm") {
      send({ type: "extension_ui_response", id: frame.id, cancelled: true });
      end("failed", `omo asked something this page cannot answer: ${frame.title ?? ""}`);
    }
  };

  try {
    rpc = openRpc({
      env: opts.env, cwd: opts.cwd,
      onFrame: (frame) => { if (!ended) onFrame(frame); },
      onReadError: (e) => { opts.onLog(`omo's output could not be read: ${errorText(e)}`); },
      onExit: (code) => { end(cancelled ? "cancelled" : "failed", cancelled ? null : `omo exited (code ${code}) before the sign-in ended`); },
    });
  } catch (e) {
    queueMicrotask(() => { end("failed", `omo could not start: ${errorText(e)}`); });
    return { answer: () => { throw new Error("the sign-in is not running"); }, cancel: () => {} };
  }
  opts.onLog(`Signing in ${provider}${authType === "api_key" ? " with an API key" : ""} inside omo.`);
  send({ id: "providers", type: "get_auth_providers" });

  return {
    answer: (raw) => {
      if (ended || pending === null) throw new Error("the sign-in is not waiting for an answer");
      const value = raw.trim();
      if (pending.options !== null && !pending.options.includes(value)) throw new Error(`choose one of: ${pending.options.join(" / ")}`);
      if (pending.id === "api-key") {
        apiKey = value;
        send({ id: "verify", type: "verify_api_key", provider, key: value });
      } else send({ type: "extension_ui_response", id: pending.id, value });
      if (pending.options !== null) opts.onLog(`Chose ${value}.`);
      pending = null;
      opts.onLog("Answer received; omo checks it.");
      publish();
    },
    cancel: () => {
      if (ended) return;
      cancelled = true;
      if (authType === "api_key") {
        end("cancelled", null);
        return;
      }
      send({ id: "cancel", type: "login_cancel", provider });
      killTimer = setTimeout(() => { end("cancelled", null); }, CANCEL_GRACE_MS);
    },
  };
};

type OmoRpc = { readonly send: (frame: Record<string, unknown>) => void; readonly kill: () => void };

/** Starts `omo --mode rpc`: `onFrame` gets each frame it prints, `onExit` its exit code once its output is read. */
const openRpc = ({ env, cwd, onFrame, onReadError, onExit }: {
  readonly env: Record<string, string>; readonly cwd: string; readonly onFrame: (frame: RpcFrame) => void;
  readonly onReadError: (e: unknown) => void; readonly onExit: (code: number) => void;
}): OmoRpc => {
  const proc = Bun.spawn(["omo", "--mode", "rpc"], { env, cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          let frame: unknown;
          try { frame = JSON.parse(line); } catch { continue; }
          if (typeof frame === "object" && frame !== null) onFrame(frame as RpcFrame);
        }
      }
    } catch (e) {
      onReadError(e);
    }
    onExit(await proc.exited);
  })();
  return {
    send: (frame) => {
      proc.stdin.write(`${JSON.stringify(frame)}\n`);
      void proc.stdin.flush();
    },
    kill: () => { proc.kill(); },
  };
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The providers in omo's `get_auth_providers` answer among `out`'s lines, without account counts; undefined when there is none. */
export const parseAuthProviders = (out: string): ProviderAccount[] | undefined => {
  for (const line of out.split("\n")) {
    let frame: unknown;
    try { frame = JSON.parse(line); } catch { continue; }
    if (!isObj(frame) || frame.id !== "providers" || frame.type !== "response") continue;
    if (frame.success !== true || !isObj(frame.data) || !Array.isArray(frame.data.providers)) return undefined;
    return frame.data.providers.flatMap((row): ProviderAccount[] => {
      if (!isObj(row) || typeof row.id !== "string" || !PROVIDER_ID.test(row.id)) return [];
      if (row.authType !== "oauth" && row.authType !== "api_key") return [];
      const status = isObj(row.status) ? row.status : {};
      const configured = status.configured === true;
      const provider = { id: row.id, authType: row.authType } as const;
      return [{
        ...provider, name: str(row.name) ?? row.id, configured, source: configured ? str(status.source) : null,
        envName: configured && status.source === "environment" ? str(status.label) : null, accounts: null, blocked: signInBlock(provider),
      }];
    });
  }
  return undefined;
};

/**
 * Whether omo can use an account now: not until it signs in again when its sign-in expired and could not be refreshed
 * (`signIn: "needs_sign_in"`), it was signed out, or the provider rejected it (`blocked` for `auth_error`, or
 * `disabled` until its credential is replaced); not for a while when it is blocked for anything else, such as a usage
 * limit.
 */
const accountState = (account: Record<string, unknown>): SignedInAccount["state"] => {
  const rejected = account.blocked === true && (account.blockedReason === "auth_error" || account.blockedReason === "disabled");
  if (account.signIn === "needs_sign_in" || account.signedOut === true || rejected) return "needs-sign-in";
  return account.blocked === true || account.paused === true ? "limited" : "ready";
};

/**
 * The accounts `omo auth check --json` reports, and for which kind of sign-in; undefined when it is not that answer.
 * Only the fields named here are taken from it.
 */
export const parseAuthCheck = (out: string): { readonly authType: string | null; readonly signedIn: readonly SignedInAccount[] } | undefined => {
  let parsed: unknown;
  try { parsed = JSON.parse(out.trim().split("\n").at(-1) ?? ""); } catch { return undefined; }
  if (!isObj(parsed) || !("status" in parsed)) return undefined;
  const signedIn = (Array.isArray(parsed.accounts) ? parsed.accounts : []).flatMap((a): SignedInAccount[] =>
    isObj(a) && typeof a.name === "string"
      ? [{
        name: a.name, displayName: str(a.displayName), email: str(a.email), plan: str(a.subscriptionType), state: accountState(a),
        environment: a.source === "env",
      }]
      : []);
  return { authType: str(parsed.authType), signedIn };
};

const CHATGPT = "chatgpt-subscription";
const CLAUDE = "anthropic-subscription";
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** The email in the profile claim of a ChatGPT access token; null when it has none or cannot be read. */
const tokenEmail = (token: unknown): string | null => {
  if (typeof token !== "string") return null;
  let claims: unknown;
  try { claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")); } catch { return null; }
  const profile = isObj(claims) ? claims["https://api.openai.com/profile"] : undefined;
  const email = isObj(profile) ? str(profile.email) : null;
  return email !== null && EMAIL.test(email) ? email : null;
};

/**
 * The email of each ChatGPT account in omo's `auth.json` under `agentDir`, by omo's name for it; empty when unreadable.
 * Nothing else of a token leaves this function. omo keeps a lone account without a list, and calls it `default`.
 */
const chatGptEmails = async (agentDir: string): Promise<ReadonlyMap<string, string>> => {
  let auth: unknown;
  try { auth = await Bun.file(join(agentDir, "auth.json")).json(); } catch { return new Map(); }
  const stored = isObj(auth) ? auth[CHATGPT] : undefined;
  if (!isObj(stored)) return new Map();
  const accounts: unknown[] = Array.isArray(stored.accounts) ? stored.accounts : [{ name: "default", access: stored.access }];
  return new Map(accounts.flatMap((a): [string, string][] => {
    const email = isObj(a) ? tokenEmail(a.access) : null;
    return isObj(a) && typeof a.name === "string" && email !== null ? [[a.name, email]] : [];
  }));
};

/** `signedIn` with the emails omo left out of ChatGPT accounts; an account set by the environment is not in omo's store. */
const withChatGptEmails = async (signedIn: readonly SignedInAccount[], agentDir: string): Promise<readonly SignedInAccount[]> => {
  if (!signedIn.some((a) => a.email === null && !a.environment)) return signedIn;
  const emails = await chatGptEmails(agentDir);
  return signedIn.map((a) => a.environment ? a : { ...a, email: a.email ?? emails.get(a.name) ?? null });
};

/** `signedIn` with when each Claude sign-in ends, where this host can tell. */
const withSignInEnds = async (signedIn: readonly SignedInAccount[], run: Runner, agentDir: string): Promise<readonly SignedInAccount[]> => {
  const ends = await claudeSignInEnds(run, agentDir);
  return signedIn.map((a) => {
    const endsAt = a.environment ? undefined : ends.get(a.name);
    return endsAt === undefined ? a : { ...a, endsAt };
  });
};

/**
 * The providers omo on this host signs in, as `get_auth_providers` lists them, each signed-in one with its
 * accounts from `omo auth check` and whether one more can be added; null when omo cannot be asked (not installed, or no
 * answer). `agentDir` is where omo keeps its sign-ins.
 */
export const readProviderAccounts = async (
  run: Runner, agentDir = process.env.OMO_CODING_AGENT_DIR || join(homedir(), ".omo", "agent"),
): Promise<ProviderAccount[] | null> => {
  const listed = await run(["omo", "--mode", "rpc"], {
    stdin: `${JSON.stringify({ id: "providers", type: "get_auth_providers" })}\n`, timeoutMs: PROVIDER_LIST_TIMEOUT_MS,
  }).catch(() => undefined);
  const rows = listed === undefined ? undefined : parseAuthProviders(listed.out);
  if (rows === undefined) return null;
  const ids = [...new Set(rows.filter((r) => r.configured).map((r) => r.id))];
  const checks = new Map(await Promise.all(ids.map(async (id) => {
    const r = await run(["omo", "auth", "check", "--provider", id, "--json", "--no-refresh"], { timeoutMs: AUTH_CHECK_TIMEOUT_MS })
      .catch(() => undefined);
    const check = r === undefined ? undefined : parseAuthCheck(r.out);
    if (check && id === CHATGPT) return [id, { ...check, signedIn: await withChatGptEmails(check.signedIn, agentDir) }] as const;
    if (check && id === CLAUDE) return [id, { ...check, signedIn: await withSignInEnds(check.signedIn, run, agentDir) }] as const;
    return [id, check] as const;
  })));
  return rows.map((row) => {
    const check = row.configured ? checks.get(row.id) : undefined;
    return check !== undefined && (check.authType === null || check.authType === row.authType)
      ? {
        ...row, accounts: check.signedIn.length, signedIn: check.signedIn,
        needsSignIn: check.signedIn.filter((a) => a.state === "needs-sign-in").map((a) => a.name),
        canAdd: row.blocked === null,
      }
      : row;
  });
};
