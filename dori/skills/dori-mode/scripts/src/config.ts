import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { resolveToodoHome, type ToodoRoot } from "../../../../../server/src/home/root.ts";

import { type AutopilotConfig, DEFAULT_AUTOPILOT, parseAutopilotConfig } from "./autopilot.ts";
import { DEFAULT_DISPLAY_TIME_ZONE, validTimeZone } from "./display-time.ts";
import { legacyPaneKeys, managedPanesPath, resolveManagedPanes } from "./managed-panes.ts";
import { CONFIG_SCHEMA_KEY } from "./config-schema.ts";
import { isRecord } from "./guards.ts";
import { bannedTermRule, DEFAULT_OWNER_BANNED_TERMS } from "./owner-post.ts";
import { redactSecrets } from "./redact.ts";
import { SECRET_NAME } from "./secret-name.ts";

export type ArgvTemplate = readonly string[];

export type Hooks = {
  readonly threadReply?: ArgvTemplate;
  readonly transcribe?: ArgvTemplate;
};

export type GuardThresholds = {
  readonly loadAlert: number;
  readonly loadOk: number;
  readonly memFreeMinPct: number;
  /** Critical stage: memory free below this percent. */
  readonly memFreeCritPct: number;
  /** Critical stage: swap free below this percent of swap total (only when swap exists). */
  readonly swapFreeCritPct: number;
  readonly diskFreeMinGb: number;
  readonly panesMax: number;
};

/** `dori memory check` and the supervisor's daily memory sweep. Read-only: the memory repo is never written. */
export type MemoryCheckConfig = {
  /** The lead's omo memory repo (holds system/human.md); blank finds omo's repo for `leadCwd` under ~/.omo/memory/agents. */
  readonly repo: string;
};

/** The config's `memoryLimits`: the sizes `dori memory check`, its daily sweep and the size trigger judge the lead's memory by. */
export type MemoryLimits = {
  /** human.md above this many KB (1024 bytes) needs condensing. */
  readonly humanMaxKb: number;
  /** omo's advisory for the whole system/ projection (its memory.compile_warn_tokens), in omo's bytes/4 tokens. */
  readonly systemMaxTokens: number;
  /** Percent of `humanMaxKb` or `systemMaxTokens` past which the supervisor wakes the lead at once (urgent MEMORY_SIZE). */
  readonly triggerPct: number;
  /** Percent of `humanMaxKb` the lead condenses human.md down to once the size trigger fires; below `triggerPct`, so one condense buys headroom. */
  readonly condenseTargetPct: number;
};

export const DEFAULT_MEMORY_LIMITS: MemoryLimits = { humanMaxKb: 15, systemMaxTokens: 30_000, triggerPct: 80, condenseTargetPct: 60 };

const MEMORY_LIMIT_KEYS = Object.keys(DEFAULT_MEMORY_LIMITS) as readonly (keyof MemoryLimits)[];

/**
 * The config's `memoryLimits`: absent keeps the defaults; otherwise `{ "humanMaxKb"?, "systemMaxTokens"?, "triggerPct"?, "condenseTargetPct"? }`,
 * positive numbers with triggerPct and condenseTargetPct at most 100 and condenseTargetPct below triggerPct (an absent key
 * keeps its default), else TypeError.
 */
const memoryLimits = (raw: unknown): MemoryLimits => {
  const base = DEFAULT_MEMORY_LIMITS;
  if (raw == null) return base;
  const bad = new TypeError(`memoryLimits must be { "humanMaxKb"?: KB, "systemMaxTokens"?: tokens, "triggerPct"?: 1-100, "condenseTargetPct"?: 1-100 and below triggerPct } with positive numbers, not ${JSON.stringify(raw)}`);
  if (!isRecord(raw) || Object.keys(raw).some((key) => !(MEMORY_LIMIT_KEYS as readonly string[]).includes(key))) throw bad;
  const num = (key: keyof MemoryLimits, fallback: number): number => {
    const v = raw[key];
    if (v === undefined) return fallback;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || ((key === "triggerPct" || key === "condenseTargetPct") && v > 100)) throw bad;
    return v;
  };
  const limits = {
    humanMaxKb: num("humanMaxKb", base.humanMaxKb), systemMaxTokens: num("systemMaxTokens", base.systemMaxTokens),
    triggerPct: num("triggerPct", base.triggerPct), condenseTargetPct: num("condenseTargetPct", base.condenseTargetPct),
  };
  if (limits.condenseTargetPct >= limits.triggerPct) throw bad;
  return limits;
};

/**
 * How events reach the lead (supervise-push.ts): the supervisor types a short `[dori]` pointer into the lead pane and
 * counts events as delivered only once the lead takes them (`dori inbox take`). There is no mode switch.
 */

export type PushConfig = {
  /** Untaken this long after a push: push again. */
  readonly ackSec: number;
  /** Pushes after the first before LEAD_PUSH_UNTAKEN; later pushes back off, doubling up to 10 min. */
  readonly retries: number;
  /** Idle lead: minutes untaken before a cold restart. Working lead: the one-tool-call restart clock. */
  readonly escalateMin: number;
  /** Longest pointer line typed into the lead pane. */
  readonly maxChars: number;
  /** After a push that did not visibly start a turn, the input line is checked again this many ms later. */
  readonly pasteCheckMs: number;
  /**
   * Push into a working lead too (its pointer is queued into the running turn): only once its due events waited ackSec,
   * and only into an empty input box. On by default, so owner messages do not wait for the turn to end.
   */
  readonly toWorking: boolean;
  /** Default for `dori inbox take --max-bytes`. */
  readonly takeMaxBytes: number;
};

export type DeliveryConfig = {
  /** The startup prompt also arms the tail monitor; while on, only an unacked owner message escalates an idle lead. */
  readonly tailMonitor: boolean;
  /** Forced restarts per rolling hour; past it, the push ladder refuses unread-driven restarts. */
  readonly restartMaxPerHour: number;
  readonly push: PushConfig;
};

/** The supervisor's delivery tick: the push step runs at most once per tick. */
export const DELIVERY_TICK_SEC = 5;

/** Why `delivery` cannot run, or undefined when it can. */
export const deliveryConfigError = (delivery: DeliveryConfig): string | undefined => {
  const { push } = delivery;
  const positive = (value: number) => Number.isFinite(value) && value > 0;
  if (typeof delivery.tailMonitor !== "boolean") return "delivery.tailMonitor must be true or false";
  if (!Number.isInteger(delivery.restartMaxPerHour) || delivery.restartMaxPerHour < 1) return "delivery.restartMaxPerHour must be an integer of at least 1";
  if (!Number.isFinite(push.ackSec) || push.ackSec < 2 * DELIVERY_TICK_SEC) return `delivery.push.ackSec must be at least ${2 * DELIVERY_TICK_SEC} (twice the delivery tick)`;
  if (!Number.isInteger(push.retries) || push.retries < 0) return "delivery.push.retries must be a non-negative integer";
  if (!positive(push.escalateMin)) return "delivery.push.escalateMin must be positive";
  if (push.escalateMin * 60 <= push.ackSec * (push.retries + 1)) {
    return "delivery.push.escalateMin * 60 must exceed ackSec * (retries + 1), so every re-push happens before an escalation";
  }
  if (!Number.isInteger(push.maxChars) || push.maxChars < MIN_POINTER_CHARS || push.maxChars > MAX_POINTER_CHARS) {
    return `delivery.push.maxChars must be an integer from ${MIN_POINTER_CHARS} to ${MAX_POINTER_CHARS}`;
  }
  if (!Number.isFinite(push.pasteCheckMs) || push.pasteCheckMs < 0) return "delivery.push.pasteCheckMs must be zero or positive";
  if (typeof push.toWorking !== "boolean") return "delivery.push.toWorking must be true or false";
  if (!Number.isInteger(push.takeMaxBytes) || push.takeMaxBytes < 1) return "delivery.push.takeMaxBytes must be a positive integer";
  return undefined;
};

/** Lane drift signals (drift.ts): urgent LANE_DRIFT for a working lane whose PR keeps failing CI. */
export type DriftConfig = {
  /** Off: no LANE_DRIFT line is raised. */
  readonly enabled: boolean;
  /** Failing head SHAs in a row (no green between) of a lane PR before ci-failing. */
  readonly ciFailStreak: number;
};

export const DEFAULT_DRIFT: DriftConfig = { enabled: true, ciFailStreak: 3 };

/** The shortest pointer (kinds cut to `+N more`) fits in MIN_POINTER_CHARS; omo kept 800 typed chars in one input. */
export const MIN_POINTER_CHARS = 140;
export const MAX_POINTER_CHARS = 800;

/** Where `dori launch` starts a lane (placement.ts): "local" is this host, anything else a machine label. */
export type PlacementConfig = {
  /** Machine for workspace-less launches: "local" (default) or a machine label. */
  readonly defaultMachine: string;
  /** Machines tried in order when the target machine is HOLD; only for workspace-less launches without an explicit --machine. Empty (default): wait in the HOLD queue. */
  readonly fallback: readonly string[];
  /** Open lanes (plus pending launches) a machine ("local" or a label) may hold; absent here, "local" is capped at this host's cores and any other machine has no lane cap. */
  readonly maxLanes?: Readonly<Record<string, number>>;
};

export type DoriConfig = {
  readonly stateDir: string;
  readonly ignorePanes: readonly string[];
  /**
   * The lead's pane (`hc:<address>`, an hc terminal), from dori state (managed-panes.ts) or DORI_LEAD_PANE; the
   * supervisor creates and records it.
   */
  readonly leadPane: string;
  /** The lead session's working directory (config key `leadCwd`, formerly `defaultCwd`); never a lane's directory. */
  readonly leadCwd: string;
  readonly agentCommand: ArgvTemplate;
  readonly defaultModel: string;
  /** Model for the lead only; absent or blank means `defaultModel`. */
  readonly leadModel?: LeadModelEntry;
  /** `--thinking` level for the lead session only; absent or blank keeps whatever `agentCommand` carries. */
  readonly leadThinking?: string;
  /** Extra argv for the lead session only (after the executable), e.g. ["--approve"]. */
  readonly leadArgs: ArgvTemplate;
  /** GitHub logins whose new or reopened issues wake the lead as GH_ISSUE; anyone else is digest only. */
  readonly githubIssueAuthors: readonly string[];
  /**
   * Only worktrees under this directory are removed by the closed-lane cleanup sweep. Empty (the default under a root
   * without the layout marker): the local runner's reported root (runner-config `worktreeRoot`, else
   * `<reposRoot>/worktrees`) is used, and without one the sweep is off. Under a marked root the default is its worktree/.
   */
  readonly worktreeRoot: string;
  /** Free-text language the owner reads (e.g. "Korean"). Unset or blank: lanes get no language instruction. */
  readonly ownerLanguage?: string;
  /** IANA time zone owner-facing system messages show times in, labelled with its abbreviation (display-time.ts). */
  readonly displayTimeZone: string;
  /** Owner policy lines every new lane footer carries (merge policy, CI policy, ...); absent or empty adds none. */
  readonly laneRules?: readonly string[];
  /** Proxy-execution ops (`dori secret run <op>`): the supervisor host runs argv with the listed secrets in its env, outside any lane. */
  readonly secretCommands: Readonly<Record<string, SecretCommand>>;
  /**
   * Argv prefix that wraps every new local lane's agent command (e.g. ["lane-sandbox"]). Absent from the file: DEFAULT_LANE_SANDBOX.
   * The lead is never wrapped.
   */
  readonly laneSandbox?: LaneSandbox;
  /**
   * Per-runner (machine label) lead-side settings. `allowUnsandboxed: true` is the only way a lane runs without a sandbox:
   * remote lanes on that machine start unsandboxed (SANDBOX_SKIPPED, posted to the owner) instead of being refused.
   */
  readonly runners?: Readonly<Record<string, RunnerConfig>>;
  readonly heavySlots: number;
  /** Critical memory pressure kills processes whose full command line contains any of these substrings. */
  readonly heavyKill: readonly string[];
  readonly heavyMaxLoad: number;
  /** Remote guard: machine label -> ssh target (overrides a runner-machines entry of the same label; remote-guard.ts). */
  readonly guardMachines: Readonly<Record<string, string>>;
  readonly guard: GuardThresholds;
  readonly memoryCheck: MemoryCheckConfig;
  readonly memoryLimits: MemoryLimits;
  readonly hooks: Hooks;
  /** Default limit in ms for every external call (hc, git, df, ...) that sets none itself; 0 turns it off. */
  readonly runTimeoutMs: number;
  /** Minutes a working/blocked lead may leave owner messages unread before it is cold-restarted with them; 0 turns it off. */
  readonly leadStuckRestartMin: number;
  /**
   * Minutes an idle lead whose omo session still waits on its own children (subagents, child tasks, background cells)
   * keeps a lead-restart request or a cold/context-cap restart deferred, counted from when it began waiting. Must be positive.
   * 60 is kept: a deferred lead still gets its events in place, and push-ladder and stuck restarts never wait for it.
   */
  readonly leadChildWaitMaxMin: number;
  /** The only base branch the supervisor merges lane PRs into; `main` is refused whatever this says. */
  readonly ciMergeBase: string;
  /**
   * GitHub App mode (default false): the supervisor merges, closes issues and opens lane PRs through GitHub's REST API
   * with the toodo.dev App's installation tokens, and lanes get no GitHub token from the secret store. Turn it on once
   * the App's installation granted pull requests, contents and issues write; while it is off every path uses gh.
   */
  readonly githubApp: boolean;
  /** Which machine a launch runs on. */
  readonly placement: PlacementConfig;
  /** Lane drift signals (LANE_DRIFT). */
  readonly drift: DriftConfig;
  /**
   * `dori autopilot`: which owner-approved toodo tasks may run unattended, and its limits (always on; `dori autopilot pause` stops it).
   * `executor` (default false) moves reserve, launch and settle from the lead to the supervisor; while it is on the CLI refuses to reserve.
   */
  readonly autopilot: AutopilotConfig;
  /**
   * The PR review gate (review-gate.ts reviewEnabledFor): `repos` lists the owner/repo names (case-insensitive) whose lane
   * PRs are reviewed before the supervisor merges them. Absent or empty: the gate is off and every claimed green
   * mergeable lane PR is merged directly.
   */
  readonly review?: ReviewConfig;
  /**
   * Whose clean done claims the supervisor reports to the owner itself (done-flow.ts, auto-report.ts): `final` (the
   * default) every lane but review lanes, with one post once the PR merges (the merged follow-up) and the claim-time post
   * only as a fallback when the merge stalls, a review holds it, or no merged post could be made; `all` every lane but
   * review lanes, posted at the claim and again at the merge; `autopilot` as `all` for the lanes an autopilot launch
   * attempt names only; `off` none, so every claim wakes the lead as LANE_DONE_CLAIMED and the lead reports it.
   */
  readonly autoReport: AutoReportScope;
  /**
   * Lane key patterns (`*` matches any run of characters) whose lanes, launched while the Toodo server and the lane's runner support
   * it, answer the owner's messages in their task threads themselves (`lane.conversation`, lane-conversation.ts). Read
   * only at launch: editing it never changes a running lane. Absent or empty: none.
   */
  readonly laneConversation: readonly string[];
  /**
   * The terms text to the owner must not hold (owner-post.ts toneProblems): each a literal term matched
   * case-insensitively, or `/pattern/flags` for a regular expression. Absent: DEFAULT_OWNER_BANNED_TERMS; a list
   * replaces it, and an empty one turns the check off.
   */
  readonly ownerBannedTerms: readonly string[];
  /** How long a conversation lane has to acknowledge an owner question before the lead takes it (ms, finite, positive). */
  readonly laneQuestionAckMs: number;
  /** How long a conversation lane has, after acknowledging, to answer an owner question before the lead takes it (ms). */
  readonly laneQuestionAnswerMs: number;
};

export type ReviewConfig = { readonly repos?: readonly string[] };

export const AUTO_REPORT_SCOPES = ["off", "autopilot", "all", "final"] as const;
export type AutoReportScope = (typeof AUTO_REPORT_SCOPES)[number];

/** Tools the lead never uses; with `leadDiet` they are excluded from its omo session (`--exclude-tools`). */
export const LEAD_DIET_EXCLUDED_TOOLS: readonly string[] = [
  "task", "task_output", "task_send", "task_cancel", "workpool", "show_html_page",
  "create_goal", "get_goal", "update_goal",
  "codegraph_callers", "codegraph_callees", "codegraph_explore", "codegraph_files", "codegraph_impact", "codegraph_node", "codegraph_search", "codegraph_status",
  "lsp_diagnostics", "lsp_find_references", "lsp_goto_definition", "lsp_prepare_rename", "lsp_rename", "lsp_symbols",
  "mcp_list_resources", "mcp_read_resource",
];

/** Lead-only launch additions for `leadDiet`: the env assignments and the omo flags. */
export const LEAD_DIET_ENV = ["SENPI_PROMPT_SURFACE=chat"] as const;
export const LEAD_DIET_ARGS = ["--no-skills"] as const;

/**
 * Tools every lead omo session excludes, whatever `leadDiet` says: the lead asks the owner in plain Toodo chat messages
 * (dori send) and takes the answer as an inbound message, never through omo's question tool. Lanes keep the tool.
 */
export const LEAD_EXCLUDED_TOOLS: readonly string[] = ["ask_user_question"];

/** The one `--exclude-tools` flag of a lead launch: LEAD_EXCLUDED_TOOLS, plus LEAD_DIET_EXCLUDED_TOOLS with `leadDiet`. */
export const leadExcludeToolsArgs = (leadDiet: boolean): string[] =>
  ["--exclude-tools", [...(leadDiet ? LEAD_DIET_EXCLUDED_TOOLS : []), ...LEAD_EXCLUDED_TOOLS].join(",")];

/** One lead model: "provider/model", or an object whose `thinking` replaces `leadThinking` for this model only. */
export type LeadModelEntry = string | { readonly model: string; readonly thinking?: string };

export type LeadModel = { readonly model: string; readonly thinking?: string };

/** omo's agent session directory; not configurable (session-id.ts depends on its layout). */
export const omoSessionsDir = (home = homedir()): string => join(home, ".omo", "agent", "sessions");

/**
 * The built-in config. The path keys follow the Toodo root: `<root>/state` and the lead's directory under it (`lead/`
 * without the layout marker, `dori/` with it); `worktreeRoot` is the marked root's worktree/ and stays empty without
 * the marker. The root is the one resolveToodoHome picks (server/src/home/root.ts), the same one configPath writes to.
 */
export const defaultConfig = (home = homedir(), root: Pick<ToodoRoot, "state" | "lead" | "worktree" | "unified"> = resolveToodoHome(home)): DoriConfig => ({
  stateDir: root.state,
  ignorePanes: [],
  leadPane: "",
  leadCwd: root.lead,
  agentCommand: ["omo", "--model", "{model}", "{prompt}"],
  defaultModel: "anthropic-subscription/claude-opus-5-5",
  leadArgs: [],
  githubIssueAuthors: [],
  secretCommands: {},
  worktreeRoot: root.unified ? root.worktree : "",
  heavySlots: 1,
  heavyKill: ["qemu-system", "emulator", "expo export"],
  heavyMaxLoad: 80,
  guardMachines: {},
  guard: { loadAlert: 150, loadOk: 80, memFreeMinPct: 20, memFreeCritPct: 5, swapFreeCritPct: 5, diskFreeMinGb: 50, panesMax: 20 },
  memoryCheck: { repo: "" },
  memoryLimits: DEFAULT_MEMORY_LIMITS,
  hooks: {},
  runTimeoutMs: 60_000,
  leadStuckRestartMin: 30,
  leadChildWaitMaxMin: 60,
  ciMergeBase: "dev",
  githubApp: false,
  displayTimeZone: DEFAULT_DISPLAY_TIME_ZONE,
  placement: { defaultMachine: "local", fallback: [] },
  drift: DEFAULT_DRIFT,
  autopilot: DEFAULT_AUTOPILOT,
  autoReport: "final",
  laneConversation: [],
  ownerBannedTerms: DEFAULT_OWNER_BANNED_TERMS,
  laneQuestionAckMs: 120_000,
  laneQuestionAnswerMs: 300_000,
});

/**
 * The one-line instruction that lanes write their reports, todo items, conversation replies, and workflow and
 * subagent labels in the owner's language; "" when none is configured.
 */
export const languageInstruction = (ownerLanguage: string | undefined): string => {
  const language = typeof ownerLanguage === "string" ? ownerLanguage.trim() : "";
  return language ? `Write every dori report text, every todo item, every reply in the lane's Conversation tab, and the names, labels and task summaries of the workflow runs and subagents you start (the lane panel shows them) in ${language}, whatever language a repo's instructions set for chat; prompts to subagents, code, commands, commit messages and PR text follow the repo convention.` : "";
};

/** The lead's language rule for `ownerLanguage`: every owner-facing message in it; "" when the language is unset. */
export const leadLanguageInstruction = (ownerLanguage: string | undefined): string => {
  const language = typeof ownerLanguage === "string" ? ownerLanguage.trim() : "";
  return language ? `The owner's language is ${language} (config ownerLanguage): write every reply, report and question to the owner in ${language}, whatever language their message is in.` : "";
};

/** The line an open lane gets when `ownerLanguage` changes, so its reports follow at once. */
export const laneLanguageChange = (ownerLanguage: string | undefined): string => {
  const rule = languageInstruction(ownerLanguage);
  return rule ? `[LEAD] The owner's language changed. From now on: ${rule}` : "[LEAD] The owner's language setting was cleared: keep writing dori report text in the language your brief uses.";
};

/** The config's `review`: absent is no gated repo; otherwise `{ "repos"?: ["owner/repo", ...] }`, else TypeError. */
const reviewConfig = (raw: unknown): ReviewConfig => {
  if (raw == null) return {};
  const bad = new TypeError(`review must be { "repos"?: ["owner/repo", ...] }, not ${JSON.stringify(raw)}`);
  if (!isRecord(raw) || Object.keys(raw).some((key) => key !== "repos")) throw bad;
  if (raw.repos == null) return {};
  if (!Array.isArray(raw.repos) || raw.repos.some((repo) => typeof repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repo.trim()))) throw bad;
  return { repos: (raw.repos as string[]).map((repo) => repo.trim()) };
};

/** The config's `githubApp`; absent is false. Throws TypeError unless it is a boolean. */
const githubApp = (raw: unknown): boolean => {
  if (raw == null) return false;
  if (typeof raw !== "boolean") throw new TypeError(`githubApp must be true or false, not ${JSON.stringify(raw)}`);
  return raw;
};

/** The config's `autoReport`, trimmed; absent is `final`. Throws TypeError unless it is one of AUTO_REPORT_SCOPES. */
const autoReport = (raw: unknown): AutoReportScope => {
  if (raw == null) return "final";
  const value = typeof raw === "string" ? raw.trim() : raw;
  if (!AUTO_REPORT_SCOPES.some((scope) => scope === value)) throw new TypeError(`autoReport must be one of ${AUTO_REPORT_SCOPES.join("|")}, not ${JSON.stringify(raw)}`);
  return value as AutoReportScope;
};

/** The config's `ownerBannedTerms`, trimmed; absent is DEFAULT_OWNER_BANNED_TERMS. Throws TypeError on a non-string, blank or uncompilable entry. */
const ownerBannedTerms = (raw: unknown): readonly string[] => {
  if (raw == null) return DEFAULT_OWNER_BANNED_TERMS;
  if (!Array.isArray(raw)) throw new TypeError(`ownerBannedTerms must be an array of terms or /pattern/flags strings, not ${JSON.stringify(raw)}`);
  return raw.map((entry: unknown) => {
    if (typeof entry !== "string" || !entry.trim()) throw new TypeError(`ownerBannedTerms entry ${JSON.stringify(entry)} must be a non-blank term or /pattern/flags string; fix or remove it`);
    try { bannedTermRule(entry); } catch (e) {
      throw new TypeError(`ownerBannedTerms entry ${JSON.stringify(entry)} is not a valid regular expression (${e instanceof Error ? e.message : String(e)}); fix or remove it`);
    }
    return entry.trim();
  });
};

const QUIET_PATTERN = /^[\w.*-]+$/;

/** A lane key pattern list (`laneConversation`), trimmed, blanks dropped; throws TypeError unless absent or an array of lane key patterns. */
const laneKeyPatterns = (name: string, raw: unknown): readonly string[] => {
  if (raw == null) return [];
  const patterns = Array.isArray(raw) && raw.every((p) => typeof p === "string") ? (raw as string[]).map((p) => p.trim()).filter(Boolean) : undefined;
  if (!patterns || patterns.some((p) => !QUIET_PATTERN.test(p))) throw new TypeError(`${name} must be an array of lane key patterns such as "blog-draft-*", not ${JSON.stringify(raw)}`);
  return patterns;
};

/** Whether one of `patterns` (`*` matches any run of characters) names lane `key`. */
export const laneKeyMatches = (patterns: readonly string[], key: string): boolean =>
  patterns.some((pattern) => new RegExp(`^${pattern.replace(/\./g, "\\.").replace(/\*/g, ".*")}$`).test(key));


/** A duration in ms; absent is `fallback`. Throws TypeError unless a finite positive number. */
const positiveMs = (name: string, raw: unknown, fallback: number): number => {
  if (raw == null) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) throw new TypeError(`${name} must be a finite positive number of milliseconds, not ${JSON.stringify(raw)}`);
  return raw;
};

/** The config's `laneRules`, whitespace collapsed, blanks dropped; throws TypeError unless absent or an array of strings. */
const laneRules = (raw: unknown): readonly string[] => {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.some((rule) => typeof rule !== "string")) throw new TypeError("laneRules must be an array of strings");
  return (raw as string[]).map((rule) => rule.replace(/\s+/g, " ").trim()).filter(Boolean);
};

export type LaneSandbox = { readonly command: readonly string[] };

/** A list-of-strings field; absent is empty, anything else throws `bad(path)`. */
const stringList = (value: unknown, bad: (what: string) => TypeError, path: string): readonly string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw bad(path);
  return value as string[];
};

/** The longest `secretCommands.<op>.timeoutSec` may be; the op is killed then, so its answer comes no later. */
export const SECRET_COMMAND_MAX_TIMEOUT_SEC = 3600;

/** One proxy-execution op: argv runs on the supervisor host with `secrets` in env for lanes/repos that match. */
export type SecretCommand = {
  readonly argv: readonly string[];
  readonly secrets: readonly string[];
  readonly lanes: readonly string[];
  readonly repos: readonly string[];
  /** Kill after this many seconds; 1..3600, default 300. */
  readonly timeoutSec: number;
  /** Absolute working directory; absent means the host user's home. */
  readonly cwd?: string;
};

/**
 * One command table: `secretCommands` (config.json, run on the supervisor host with store secrets) or, with
 * `withSecrets` false, runner-config `hostCommands` (run on that runner's own host, no `secrets` key). Throws TypeError
 * unless absent or { <op>: { argv, secrets?, lanes, repos, timeoutSec?, cwd? } }.
 */
const commandTable = (field: string, withSecrets: boolean, raw: unknown): Readonly<Record<string, SecretCommand>> => {
  if (raw == null) return {};
  const keys = ["argv", ...(withSecrets ? ["secrets"] : []), "lanes", "repos", "timeoutSec", "cwd"];
  const bad = (what: string) => new TypeError(`${field}${what} must be { "<op>": { "argv": [non-empty strings], ${withSecrets ? `"secrets": [SECRET_NAMEs], ` : ""}"lanes": [strings], "repos": [strings], "timeoutSec"?: 1..3600, "cwd"?: absolute path } } with op matching ^[a-z][a-z0-9-]{0,63}$`);
  if (!isRecord(raw)) throw bad("");
  return Object.fromEntries(Object.entries(raw).map(([op, rule]) => {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(op) || !isRecord(rule) || Object.keys(rule).some((key) => !keys.includes(key))) throw bad(`.${op}`);
    const argv = stringList(rule.argv, bad, `.${op}.argv`);
    if (argv.length === 0 || argv.some((part) => part === "")) throw bad(`.${op}.argv`);
    const names = stringList(rule.secrets, bad, `.${op}.secrets`);
    if (names.some((name) => !SECRET_NAME.test(name))) throw bad(`.${op}.secrets`);
    const { timeoutSec, cwd } = rule;
    if (timeoutSec !== undefined && (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > SECRET_COMMAND_MAX_TIMEOUT_SEC)) throw bad(`.${op}.timeoutSec`);
    if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd))) throw bad(`.${op}.cwd`);
    return [op, {
      argv, secrets: names, lanes: stringList(rule.lanes, bad, `.${op}.lanes`), repos: stringList(rule.repos, bad, `.${op}.repos`),
      timeoutSec: (timeoutSec as number | undefined) ?? 300,
      ...(cwd !== undefined ? { cwd } : {}),
    }];
  }));
};

const secretCommands = (raw: unknown): Readonly<Record<string, SecretCommand>> => commandTable("secretCommands", true, raw);

/** Runner-config `hostCommands`: secretCommands' shape without `secrets` (each entry's `secrets` is `[]`); throws TypeError. */
export const hostCommands = (raw: unknown): Readonly<Record<string, SecretCommand>> => commandTable("hostCommands", false, raw);

/** Lead-side settings for one runner (config `runners.<label>`). */
export type RunnerConfig = { readonly allowUnsandboxed?: boolean };

/**
 * Keys an older dori's `runners` section carried (the shadow runner's listen address, modes, restart circuit). They are
 * ignored and named in CONFIG_KEYS_IGNORED, never read as machine labels, so an old config keeps loading.
 */
export const LEGACY_RUNNER_KEYS: readonly string[] = ["listen", "mode", "restartCircuit"];

/** The `runners` keys loadConfig ignores: the legacy ones, or the whole section when it is an (old) array. */
const ignoredRunnerKeys = (raw: unknown): string[] =>
  Array.isArray(raw) ? ["runners"] : isRecord(raw) ? Object.keys(raw).filter((key) => LEGACY_RUNNER_KEYS.includes(key)).map((key) => `runners.${key}`) : [];

/**
 * The config's `runners` without its legacy keys; undefined when no machine entry is left. Throws TypeError unless absent,
 * an old array, or { <label>: { allowUnsandboxed?: boolean } }.
 */
const runners = (raw: unknown): Readonly<Record<string, RunnerConfig>> | undefined => {
  if (raw == null || Array.isArray(raw)) return undefined;
  const bad = (what: string) => new TypeError(`runners${what} must be { "<machine label>": { "allowUnsandboxed": true|false } }`);
  if (!isRecord(raw)) throw bad("");
  const entries = Object.entries(raw).filter(([label]) => !LEGACY_RUNNER_KEYS.includes(label));
  if (!entries.length) return undefined;
  return Object.fromEntries(entries.map(([label, entry]) => {
    if (!isRecord(entry) || (entry.allowUnsandboxed !== undefined && typeof entry.allowUnsandboxed !== "boolean")) throw bad(`.${label}`);
    return [label, entry.allowUnsandboxed === undefined ? {} : { allowUnsandboxed: entry.allowUnsandboxed }];
  }));
};

/** Used when the config has no `laneSandbox`: new local lanes run behind `lane-sandbox` on PATH, and are refused (SANDBOX_MISSING) when it is missing. */
export const DEFAULT_LANE_SANDBOX: LaneSandbox = { command: ["lane-sandbox"] };

/**
 * The config's `laneSandbox`, or DEFAULT_LANE_SANDBOX when absent; throws TypeError unless { command: non-empty string[] }.
 * The removed `default` key (the sandbox is always on) is ignored and named in CONFIG_KEYS_IGNORED, whatever its value.
 */
const laneSandbox = (raw: unknown): LaneSandbox => {
  if (raw == null) return DEFAULT_LANE_SANDBOX;
  const bad = () => new TypeError("laneSandbox must be { \"command\": [non-empty strings, at least one] }");
  if (typeof raw !== "object" || Array.isArray(raw)) throw bad();
  const { command } = raw as Record<string, unknown>;
  if (!Array.isArray(command) || command.length === 0 || command.some((part) => typeof part !== "string" || !part.trim())) throw bad();
  return { command: command as string[] };
};

/**
 * Writes `patch` into `config` in place. The supervisor holds one config object per role and hands it to every part, so
 * a hot reload (config-watch.ts) and a recreated lead pane reach all of them through this one write.
 */
export const assignConfig = (config: DoriConfig, patch: Partial<DoriConfig>): void => {
  Object.assign(config as { -readonly [K in keyof DoriConfig]: DoriConfig[K] }, patch);
};

export const configPath = (): string => process.env.DORI_CONFIG ?? resolveToodoHome(homedir()).config;

export const expandHome = (path: string, home = homedir()): string => (path === "~" ? home : path.startsWith("~/") || path.startsWith("~\\") ? join(home, path.slice(2)) : path);

/** An object's string-valued entries; anything else is no entries. */
const stringRecord = (v: unknown): Record<string, string> =>
  typeof v !== "object" || v === null || Array.isArray(v) ? {}
    : Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim() !== ""));

/** The config's `placement` (absent: the default); throws TypeError on a non-object or a malformed `fallback` or `maxLanes`. */
const placement = (raw: unknown): PlacementConfig => {
  if (raw === undefined) return { defaultMachine: "local", fallback: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new TypeError("placement must be an object");
  const o = raw as Record<string, unknown>;
  const fallback = o.fallback ?? [];
  if (!Array.isArray(fallback) || fallback.some((m) => typeof m !== "string" || !m.trim())) throw new TypeError("placement.fallback must be an array of machine names");
  const maxLanes = o.maxLanes;
  if (maxLanes !== undefined && (!isRecord(maxLanes) || Object.entries(maxLanes).some(([m, n]) => !m.trim() || typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0))) {
    throw new TypeError("placement.maxLanes must map machine names to positive integers");
  }
  return {
    defaultMachine: typeof o.defaultMachine === "string" && o.defaultMachine.trim() ? o.defaultMachine.trim() : "local",
    fallback: (fallback as string[]).map((m) => m.trim()),
    ...(maxLanes === undefined ? {} : { maxLanes: Object.fromEntries(Object.entries(maxLanes).map(([m, n]) => [m.trim(), n as number])) }),
  };
};

/**
 * The only top-level keys read from config.json: who the owner is and where things live on this machine. Every other
 * tunable is a built-in constant (BUILT_IN in tunables.ts), so a config written by any dori version loads on any other.
 * A retired key (e.g. reportQuietLanes, or nudgeWorking since working lanes are no longer nudged) is simply absent here:
 * loadConfig names it in CONFIG_KEYS_IGNORED and `dori setup` prunes it.
 */
export const CONFIG_FILE_KEYS = [
  "stateDir", "leadCwd", "worktreeRoot", "agentCommand", "defaultModel", "leadModel", "leadThinking",
  "leadArgs", "githubIssueAuthors", "ownerLanguage", "displayTimeZone", "laneRules", "laneSandbox", "guardMachines",
  "runners", "secretCommands", "placement", "hooks", "ciMergeBase", "githubApp", "ignorePanes", "autopilot", "review",
  "memoryLimits", "autoReport", "laneConversation", "laneQuestionAckMs", "laneQuestionAnswerMs",
  "ownerBannedTerms",
] as const;

/** The config's `displayTimeZone`, trimmed; absent or blank is UTC. Throws TypeError unless it is a zone name `Intl` knows. */
const displayTimeZone = (raw: unknown): string => {
  if (raw == null || (typeof raw === "string" && !raw.trim())) return DEFAULT_DISPLAY_TIME_ZONE;
  if (typeof raw !== "string" || !validTimeZone(raw.trim())) throw new TypeError(`displayTimeZone must be an IANA time zone name such as Asia/Seoul or UTC, not ${JSON.stringify(raw)}`);
  return raw.trim();
};

/**
 * The Toodo chat's default room as a chat ref (messenger/toodo-chat.ts): where the supervisor's system notices go (lead
 * stuck or restart-capped, SUPERVISOR_STUCK, TASK_STALLED, a failed unit, and what the lead posts with
 * `dori send --to alerts`).
 */
export const TOODO_DEFAULT_ROOM_REF = "toodo";

/** `hooks` entries that are read; any other (e.g. the removed threadDone) is ignored. */
export const HOOK_KEYS = ["threadReply", "transcribe"] as const;

/** `leadCwd`'s former name: still read while a file has no `leadCwd`, until `dori setup` renames it. */
export const LEGACY_LEAD_CWD_KEY = "defaultCwd";

const warned = new Set<string>();
const warnOnce = (id: string, line: string): void => {
  if (warned.has(id)) return;
  warned.add(id);
  console.error(line);
};


export const loadConfig = async (path = configPath(), home = homedir()): Promise<DoriConfig> => {
  const base = defaultConfig(home);
  const file = Bun.file(path);
  const loaded = (await file.exists()) ? ((await file.json()) as Record<string, unknown>) : {};
  const paneKeys = legacyPaneKeys(loaded);
  const kept = CONFIG_FILE_KEYS as readonly string[];
  const ignored = Object.keys(loaded).filter((key) => !kept.includes(key) && !paneKeys.includes(key) && key !== CONFIG_SCHEMA_KEY && key !== LEGACY_LEAD_CWD_KEY);
  const raw = Object.fromEntries(Object.entries(loaded).filter(([key]) => kept.includes(key))) as Record<string, unknown>;
  if (LEGACY_LEAD_CWD_KEY in loaded) {
    if (!("leadCwd" in loaded)) raw.leadCwd = loaded[LEGACY_LEAD_CWD_KEY];
    warnOnce("legacyLeadCwd", `CONFIG_KEY_RENAMED ${LEGACY_LEAD_CWD_KEY} -> leadCwd in ${path}: ${"leadCwd" in loaded ? "leadCwd is set, so defaultCwd is ignored" : "still read as leadCwd for now"}; run dori setup to rename it`);
  }
  const rawHooks = isRecord(raw.hooks) ? raw.hooks : {};
  ignored.push(...Object.keys(rawHooks).filter((key) => !(HOOK_KEYS as readonly string[]).includes(key)).map((key) => `hooks.${key}`));
  if (isRecord(raw.laneSandbox) && "default" in raw.laneSandbox) ignored.push("laneSandbox.default");
  if (isRecord(raw.placement) && "workspaces" in raw.placement) ignored.push("placement.workspaces");
  ignored.push(...ignoredRunnerKeys(raw.runners));
  if (ignored.length) warnOnce("ignoredKeys", `CONFIG_KEYS_IGNORED ${ignored.join(", ")} in ${path}: these keys are no longer read from config.json; they can be deleted`);
  if (Array.isArray(raw.leadModel)) {
    warnOnce("leadArray", `CONFIG_LEAD_CHAIN_REMOVED leadModel in ${path}: only the first valid entry is used; replace the array with that entry`);
    raw.leadModel = modelEntries(raw.leadModel, undefined)[0];
  }
  const hooks = Object.fromEntries(Object.entries(rawHooks).filter(([key]) => (HOOK_KEYS as readonly string[]).includes(key))) as Hooks;
  const fromFile = raw as Partial<DoriConfig>;
  const stateDir = expandHome(process.env.DORI_STATE_DIR ?? fromFile.stateDir ?? base.stateDir, home);
  const panes = resolveManagedPanes(stateDir, loaded);
  if (paneKeys.length) {
    warnOnce("paneKeys", panes.migrated?.saved
      ? `CONFIG_PANE_KEYS_MIGRATED ${paneKeys.join(", ")} in ${path}: copied into ${managedPanesPath(stateDir)}; the supervisor manages the lead pane from now on, and the keys are ignored and can be deleted`
      : `CONFIG_PANE_KEYS_IGNORED ${paneKeys.join(", ")} in ${path}: the supervisor manages the lead pane in ${managedPanesPath(stateDir)}; the keys can be deleted`);
  }
  const { runners: rawRunners, ...rest } = fromFile;
  const machineRunners = runners(rawRunners);
  const merged: DoriConfig = { ...base, ...rest, ...(machineRunners ? { runners: machineRunners } : {}), hooks: { ...base.hooks, ...hooks } };
  return {
    ...merged,
    laneRules: laneRules(raw.laneRules),
    review: reviewConfig(raw.review),
    autoReport: autoReport(raw.autoReport),
    githubApp: githubApp(raw.githubApp),
    laneConversation: laneKeyPatterns("laneConversation", raw.laneConversation),
    ownerBannedTerms: ownerBannedTerms(raw.ownerBannedTerms),
    laneQuestionAckMs: positiveMs("laneQuestionAckMs", raw.laneQuestionAckMs, base.laneQuestionAckMs),
    laneQuestionAnswerMs: positiveMs("laneQuestionAnswerMs", raw.laneQuestionAnswerMs, base.laneQuestionAnswerMs),
    memoryLimits: memoryLimits(raw.memoryLimits),
    secretCommands: secretCommands(raw.secretCommands),
    displayTimeZone: displayTimeZone(raw.displayTimeZone),
    laneSandbox: laneSandbox(raw.laneSandbox),
    guardMachines: stringRecord(raw.guardMachines),
    placement: placement(raw.placement),
    autopilot: parseAutopilotConfig(raw.autopilot, (line) => {
      warnOnce("autopilot", `CONFIG_AUTOPILOT_KEYS_IGNORED ${line} in ${path}`);
    }),
    stateDir,
    leadCwd: expandHome(merged.leadCwd, home),
    leadPane: process.env.DORI_LEAD_PANE ?? panes.leadPane,
  };
};

/** `fill` for the thread hooks: their `text` and `title` leave the host, so secrets are masked on the way out. */
export const fillHook = (template: ArgvTemplate, values: Readonly<Record<string, string>>): string[] =>
  fill(template, Object.fromEntries(Object.entries(values).map(([name, value]) => [name, name === "text" || name === "title" ? redactSecrets(value) : value])));

export const fill = (template: ArgvTemplate, values: Readonly<Record<string, string>>): string[] =>
  template.map((part) => part.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole));

/**
 * The lead's single model. A string entry uses `leadThinking`; an object entry's own `thinking` wins.
 * Blank or malformed entries are skipped; nothing usable means one entry, `defaultModel`.
 */
export const leadModels = (config: DoriConfig): LeadModel[] => {
  const shared = config.leadThinking?.trim() || undefined;
  const raw: readonly unknown[] = Array.isArray(config.leadModel) ? config.leadModel : [config.leadModel];
  const chain = modelEntries(raw, shared);
  return chain.length ? chain.slice(0, 1) : [{ model: config.defaultModel, ...(shared ? { thinking: shared } : {}) }];
};

/** The model a lane runs on: its own model when given and not blank, else `defaultModel`. Every lane fallback goes through here. */
export const laneModel = (config: Pick<DoriConfig, "defaultModel">, model?: string): string => model?.trim() || config.defaultModel;

const modelEntries = (raw: readonly unknown[], shared: string | undefined): LeadModel[] =>
  raw.flatMap((entry): LeadModel[] => {
    if (typeof entry === "string") return entry.trim() ? [{ model: entry.trim(), ...(shared ? { thinking: shared } : {}) }] : [];
    if (typeof entry !== "object" || entry === null || !("model" in entry) || typeof entry.model !== "string" || !entry.model.trim()) return [];
    const own = "thinking" in entry && typeof entry.thinking === "string" ? entry.thinking.trim() : "";
    const thinking = own || shared;
    return [{ model: entry.model.trim(), ...(thinking ? { thinking } : {}) }];
  });

/** The provider part of "provider/model", or undefined for a bare model name. */
export const providerOf = (model: string): string | undefined => {
  const at = model.indexOf("/");
  return at > 0 ? model.slice(0, at) : undefined;
};

/** Why a lane's explicit model id is refused (not "provider/model", or opengateway without deepseek/), as `[code, reason]`; undefined when it is fine. */
export const laneModelRefusal = (model: string): ["LAUNCH_MODEL_UNQUALIFIED" | "LAUNCH_MODEL_PROVIDER", string] | undefined => {
  const provider = providerOf(model);
  if (/\s/.test(model) || !provider || !model.slice(provider.length + 1)) return ["LAUNCH_MODEL_UNQUALIFIED", "is not a provider/model id"];
  if (provider === "opengateway" && model.slice(provider.length + 1).split("/")[0]!.toLowerCase() !== "deepseek") return ["LAUNCH_MODEL_PROVIDER", "is not a DeepSeek model, the only kind opengateway serves"];
  return undefined;
};

/**
 * `model` as "provider/model". A bare name takes the provider of `running` (the "provider/model" a session runs) when
 * that is the same model, else the first provider found in `fallbacks`; with no provider anywhere it stays bare.
 */
export const qualifiedModel = (model: string, running: string | undefined, fallbacks: readonly (string | undefined)[]): string => {
  if (providerOf(model)) return model;
  const provider = running ? providerOf(running) : undefined;
  if (running && provider && running.slice(provider.length + 1) === model) return running;
  const fallback = fallbacks.map((entry) => entry && providerOf(entry)).find(Boolean);
  return fallback ? `${fallback}/${model}` : model;
};

/**
 * The lead's agent argv: `agentCommand` filled with its single model. Its thinking
 * level replaces the template's `--thinking` value, or is inserted right after the `--model` pair when the template has
 * none. Lanes keep `agentCommand` and `defaultModel` untouched.
 */
export const leadCommand = (config: DoriConfig, prompt: string): string[] => {
  const lead = leadModels(config)[0] ?? { model: config.defaultModel };
  return withThinking(config.agentCommand, { model: lead.model, prompt }, lead.thinking);
};

/**
 * `template` filled with `values`; a thinking level replaces the template's `--thinking` value, or goes right after
 * the `--model` pair when the template has none. No level leaves the filled template as it is.
 */
export const withThinking = (template: ArgvTemplate, values: Readonly<Record<string, string>>, thinking: string | undefined): string[] => {
  const argv = fill(template, values);
  if (!thinking) return argv;
  // fill maps element by element, so template indices are argv indices.
  const at = template.findIndex((part) => part === "--thinking" || part.startsWith("--thinking="));
  if (at >= 0) {
    if (template[at] === "--thinking") argv.splice(at + 1, 1, thinking);
    else argv[at] = `--thinking=${thinking}`;
    return argv;
  }
  const model = template.findIndex((part) => part === "--model" || part.startsWith("--model="));
  argv.splice(model < 0 ? 1 : template[model] === "--model" ? model + 2 : model + 1, 0, "--thinking", thinking);
  return argv;
};
