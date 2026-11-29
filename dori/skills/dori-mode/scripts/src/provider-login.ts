// Signing in the provider accounts omo uses (an OAuth subscription such as Claude's or ChatGPT's, or an API key) on a
// Dori host, as Settings > Machines & accounts starts it. omo has no command for that sign-in, so this drives
// `omo --mode rpc` as omo's own clients do: `get_auth_providers` lists the providers omo signs in, an OAuth sign-in runs
// `login_start` with its extension UI requests (`extension_ui_request` / `extension_ui_response`), `auth_login_url` and
// `auth_login_end`, and an API key goes to `verify_api_key` and `login_api_key`. The owner opens the sign-in page on any
// device and pastes back what it gives (a code, or the address the page ends on), picks what omo asks (a region), or
// types the key; every answer reaches omo and nothing else. The supervisor runs it on its own host (machine-admin.ts)
// and a runner on its host (runner/tool-jobs.ts). Each provider's account count comes from `omo auth check`, which
// prints no credential without `--credentials`.
import type { Runner } from "./run.ts";

/** How omo signs a provider in (src/lib/machines.ts ProviderAuthType). */
export type AuthType = "oauth" | "api_key";
/** The provider a sign-in is for (src/lib/machines.ts MachineProvider). */
export type Provider = { readonly id: string; readonly name: string; readonly authType: AuthType };
/** Why an OAuth sign-in cannot be finished from the web app (src/lib/machines.ts SignInBlock). */
export type SignInBlock = "device-code-hidden" | "browser-only";
/** The sign-in page and the question a sign-in waits on (src/lib/machines.ts SignInPrompt). */
export type SignIn = { readonly url: string | null; readonly ask: string | null; readonly options: readonly string[] | null; readonly secret: boolean };
/** One provider omo lists on a host (src/lib/machines.ts MachineAccount). */
export type ProviderAccount = Provider & {
  readonly configured: boolean; readonly source: string | null; readonly envName: string | null; readonly accounts: number | null;
  readonly blocked: SignInBlock | null;
  /** The accounts omo says must sign in again; absent from a runner older than this list. */
  readonly needsSignIn?: readonly string[];
};

/** An omo provider id (src/lib/machines.ts PROVIDER_ID_PATTERN; not imported, to keep the web app's types out of the runner bundle). */
export const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The command line a sign-in job's log opens with. */
export const loginCommand = (provider: Provider): string =>
  `omo --mode rpc (sign in ${provider.id}${provider.authType === "api_key" ? " with an API key" : ""})`;

/** A sign-in the owner does not finish within this time ends failed. */
export const PROVIDER_LOGIN_TIMEOUT_MS = 15 * 60_000;
const AUTH_CHECK_TIMEOUT_MS = 30_000;
const PROVIDER_LIST_TIMEOUT_MS = 30_000;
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

/** omo's account-name question; answered with its first existing account (signed in again), or Enter for a first one. */
const ACCOUNT_NAME = /^Name for this account\b/;

/** The account a sign-in signs in again: the first of `existing: a, b; ...` in omo's question, or "" for omo's default. */
export const accountToReuse = (title: string): string => /existing: ([^;)]+)/.exec(title)?.[1]?.split(",")[0]?.trim() ?? "";

/**
 * How a sign-in of `provider` answers a choice of `options`: the option it takes itself, `"owner"` when the owner picks,
 * or undefined when it takes one itself and none is one it knows.
 */
export const routeChoice = (provider: string, options: readonly string[]): string | "owner" | undefined => {
  const routes = ROUTES[provider];
  return routes === undefined ? "owner" : routes.map((re) => options.find((o) => re.test(o))).find((o) => o !== undefined);
};

export type ProviderLoginEnd = { readonly state: "succeeded" | "failed" | "cancelled"; readonly error: string | null };

export type ProviderLoginHandle = {
  /** Passes the owner's answer to the question the sign-in waits on; throws when it waits on none or it is not a choice. */
  readonly answer: (value: string) => void;
  readonly cancel: () => void;
};

type RpcFrame = {
  readonly id?: string; readonly type?: string; readonly method?: string; readonly title?: string; readonly options?: unknown;
  readonly url?: string; readonly text?: string; readonly success?: boolean; readonly error?: string;
  readonly data?: { readonly ok?: boolean; readonly reason?: string; readonly replaced?: string };
  readonly account?: { readonly name?: string }; readonly check?: { readonly outcome?: string; readonly reason?: string };
};

type Pending = { readonly id: string; readonly title: string; readonly options: readonly string[] | null; readonly secret: boolean };

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Starts signing `provider` in inside omo: an OAuth sign-in, or an API key it asks the owner for. `onLog` gets each
 * step as a line (never an answer), `onSignIn` the page and question whenever they change, and `onEnd` the outcome
 * once. `argv` is omo's RPC command (tests replace it).
 */
export const startProviderLogin = (opts: {
  readonly provider: Provider; readonly env: Record<string, string>; readonly cwd: string; readonly timeoutMs?: number;
  readonly argv?: readonly string[];
  readonly onLog: (line: string) => void; readonly onSignIn: (signIn: SignIn) => void; readonly onEnd: (end: ProviderLoginEnd) => void;
}): ProviderLoginHandle => {
  const { id: provider, name, authType } = opts.provider;
  let ended = false;
  let cancelled = false;
  let restarts = 0;
  let url: string | null = null;
  let pending: Pending | null = null;
  /** The API key between its check and storing it; never logged. */
  let apiKey: string | null = null;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let proc: ReturnType<typeof spawnRpc> | undefined;

  const end = (state: ProviderLoginEnd["state"], error: string | null): void => {
    if (ended) return;
    ended = true;
    apiKey = null;
    clearTimeout(timer);
    clearTimeout(killTimer);
    proc?.kill();
    opts.onEnd({ state, error });
  };
  const timer = setTimeout(() => {
    opts.onLog(`The sign-in was not finished within ${Math.round((opts.timeoutMs ?? PROVIDER_LOGIN_TIMEOUT_MS) / 60_000)} minutes.`);
    end("failed", "timed out");
  }, opts.timeoutMs ?? PROVIDER_LOGIN_TIMEOUT_MS);
  const send = (frame: Record<string, unknown>): void => {
    proc?.stdin.write(`${JSON.stringify(frame)}\n`);
    void proc?.stdin.flush();
  };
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
    else send({ id: "login", type: "login_start", provider });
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
      end("succeeded", null);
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
        const account = accountToReuse(title);
        opts.onLog(account ? `Signing in account ${account} again.` : "Signing in a new account.");
        send({ type: "extension_ui_response", id: frame.id, value: account });
        return;
      }
      wait({ id: frame.id, title, options: null, secret: false });
    } else if (frame.method === "confirm") {
      send({ type: "extension_ui_response", id: frame.id, cancelled: true });
      end("failed", `omo asked something this page cannot answer: ${frame.title ?? ""}`);
    }
  };

  try {
    proc = spawnRpc(opts.argv ?? ["omo", "--mode", "rpc"], opts.env, opts.cwd);
  } catch (e) {
    queueMicrotask(() => { end("failed", `omo could not start: ${errorText(e)}`); });
    return { answer: () => { throw new Error("the sign-in is not running"); }, cancel: () => {} };
  }
  const running = proc;
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of running.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          let frame: unknown;
          try { frame = JSON.parse(line); } catch { continue; }
          if (typeof frame === "object" && frame !== null && !ended) onFrame(frame as RpcFrame);
        }
      }
    } catch (e) {
      opts.onLog(`omo's output could not be read: ${errorText(e)}`);
    }
    const code = await running.exited;
    end(cancelled ? "cancelled" : "failed", cancelled ? null : `omo exited (code ${code}) before the sign-in ended`);
  })();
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

const spawnRpc = (argv: readonly string[], env: Record<string, string>, cwd: string) =>
  Bun.spawn([...argv], { env, cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore" });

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
 * An account omo will not use until it signs in again: its stored sign-in expired and could not be refreshed
 * (`signIn: "needs_sign_in"`), or the provider rejected it (`blocked` for `auth_error`).
 */
const mustSignInAgain = (account: Record<string, unknown>): boolean =>
  account.signIn === "needs_sign_in" || (account.blocked === true && account.blockedReason === "auth_error");

/**
 * How many accounts `omo auth check --json` reports, for which kind of sign-in, and the names of those that must sign
 * in again; undefined when it is not that answer.
 */
export const parseAuthCheck = (out: string): {
  readonly authType: string | null; readonly accounts: number; readonly needsSignIn: readonly string[];
} | undefined => {
  let parsed: unknown;
  try { parsed = JSON.parse(out.trim().split("\n").at(-1) ?? ""); } catch { return undefined; }
  if (!isObj(parsed) || !("status" in parsed)) return undefined;
  const accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
  const needsSignIn = accounts.flatMap((a) => (isObj(a) && mustSignInAgain(a) && typeof a.name === "string" ? [a.name] : []));
  return { authType: str(parsed.authType), accounts: accounts.length, needsSignIn };
};

/**
 * The providers omo on this host signs in, as `get_auth_providers` lists them, each signed-in one with its account
 * count from `omo auth check`; null when omo cannot be asked (not installed, or no answer).
 */
export const readProviderAccounts = async (run: Runner): Promise<ProviderAccount[] | null> => {
  const listed = await run(["omo", "--mode", "rpc"], {
    stdin: `${JSON.stringify({ id: "providers", type: "get_auth_providers" })}\n`, timeoutMs: PROVIDER_LIST_TIMEOUT_MS,
  }).catch(() => undefined);
  const rows = listed === undefined ? undefined : parseAuthProviders(listed.out);
  if (rows === undefined) return null;
  const ids = [...new Set(rows.filter((r) => r.configured).map((r) => r.id))];
  const checks = new Map(await Promise.all(ids.map(async (id) => {
    const r = await run(["omo", "auth", "check", "--provider", id, "--json", "--no-refresh"], { timeoutMs: AUTH_CHECK_TIMEOUT_MS })
      .catch(() => undefined);
    return [id, r === undefined ? undefined : parseAuthCheck(r.out)] as const;
  })));
  return rows.map((row) => {
    const check = row.configured ? checks.get(row.id) : undefined;
    return check !== undefined && (check.authType === null || check.authType === row.authType)
      ? { ...row, accounts: check.accounts, needsSignIn: check.needsSignIn }
      : row;
  });
};
