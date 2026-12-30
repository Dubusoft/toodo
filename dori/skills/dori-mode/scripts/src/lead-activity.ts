import type { ChatActivity, ChatActivityChanged, ChatActivityDoing } from "../../../../../src/lib/api.ts";
import { isRecord } from "./guards.ts";
import type { AwaitingReply } from "./inbox.ts";
import { secretKind } from "./redact.ts";
import { LANE_ACTIVITY_TEXT_MAX } from "../../../../../src/lib/supervisor-status.ts";
import type { OmoWatch } from "./runner/omo-watch.ts";
import { readToken, TOODO_TIMEOUT_MS, type ToodoClientConfig, type ToodoFetch } from "./toodo-client.ts";

/** A tool of the Toodo MCP server: omo registers an MCP server's tools as `<prefix>_<server>_<tool>` (`mcp` prefix
 * by default). */
const TOODO_TOOL = /^[a-z]+_toodo_/i;

/** Only the kind survives a tool start. Updating the to-do list leaves the work it describes in view. */
export const toolDoing = (name: string, args: unknown): ChatActivityDoing | undefined => {
  if (name === "todo") return undefined;
  if (["bash", "eval", "shell", "powershell"].includes(name)) {
    const text = isRecord(args) ? args.command ?? args.code : args;
    const command = typeof text === "string" ? /\bdori\s+([\w-]+)/.exec(text)?.[1] : undefined;
    switch (command) {
      case "send": return "replying";
      case "inbox": case "ack": case "handled": case "typing": return "messages";
      case "launch": case "lane": case "autopilot": case "report": case "claim-done": case "decision": return "lanes";
      case "toodo": return "tasks";
      default: return "running";
    }
  }
  if (TOODO_TOOL.test(name)) return "tasks";
  if (["read", "grep", "glob", "find", "ls"].includes(name) || name.startsWith("lsp")) return "reading";
  if (["edit", "write", "apply_patch"].includes(name)) return "editing";
  if (["web_search", "webfetch"].includes(name) || name.includes("browser")) return "searching";
  if (["task", "agent", "workflow", "task_send", "task_output"].includes(name)) return "delegating";
  return "working";
};

/**
 * The dori CLI's subcommands. One after a lowercase `dori` makes a command; the word alone, in either case, is the
 * agent's name.
 */
const DORI_COMMAND = new RegExp(`\\bdori\\s+(?:${[
  "ack", "adopt", "attach", "autopilot", "can-launch", "claim-done", "close", "confirm", "dead-panes", "decision",
  "doctor", "emit", "event", "freshness", "guard", "handled", "heavy", "help", "hold", "host", "inbox", "lane",
  "launch", "lead-restart", "memory", "merge", "object-done", "ops", "pause", "placement", "pr", "quota", "recover",
  "report", "repos", "resolved", "resume", "review", "runner", "schedule", "secret", "send", "setup", "source",
  "status", "summary", "supervise", "sync", "toodo", "transcribe", "typing", "update", "wait", "watch",
].join("|")})(?![\\w-])`);

/** A file's bare name, with no directory before it and no line number or call after it. */
const FILE_NAME = new RegExp("(?<![\\p{L}\\p{N}_.@~/\\\\-])[\\p{L}\\p{N}_-]+(?:\\.[\\p{L}\\p{N}_-]+)*\\."
  + "(?:mdx?|txt|[cm]?[jt]sx?|jsonl?|jsonc|css|html?|svg|png|jpe?g|gif|webp|pdf|csv|ya?ml|toml|xml|sql|py|rs|go|swift|kt"
  + "|java|sh|log|lock)(?![\\w(:/\\\\-]|\\.\\w)", "giu");

/** The text the filters below judge: a file's bare name tells no more than a word does, so it counts as one. */
const withoutFileNames = (text: string): string => text.replace(FILE_NAME, "file");

/** Reject technical text before shortening it, even when the telltale part would fall outside the visible step. */
export const activityStep = (content: string, max = 80): string | null => {
  const text = content.trim().replace(/\s+/g, " ");
  if (!text || DORI_COMMAND.test(text)
    || /[`/\\$<>{}]|--|[\p{L}\p{N}][_.:][\p{L}\p{N}]/u.test(withoutFileNames(text))) return null;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};

/**
 * Lane lines can come from free prose. Drop the whole line for credentials, shell syntax or commands. A program's name
 * counts as a command only with an ASCII word or flag after it (`git push`); alone it names the program. A parenthesis
 * opening right after a name reads as a call; one after a space is prose, such as an aside, and stays.
 */
export const laneLineText = (line: string): string | undefined => {
  const command = /\b(?:git|gh|bunx?|npm|npx|pnpm|yarn|cargo|curl|wget|sudo|bash|zsh|sh|ssh|node|python3?|docker|omo)\s+[\w-]/i;
  const shell = /(?:^|\s)(?:ls|cd|pwd|rm|cat|echo|grep|rg|mkdir|chmod|cp|mv|touch|make|ps|kill|export|env)(?:\s|$)/;
  const prose = withoutFileNames(line);
  if (command.test(prose) || shell.test(prose) || /[|&;=[\]_\p{Cc}]|\w\(|(?:^|\s)[.-]\w/u.test(prose)) return undefined;
  const text = activityStep(line, LANE_ACTIVITY_TEXT_MAX);
  return text && !secretKind(line) ? text : undefined;
};

type LeadActivityDeps = {
  readonly endpoint: ToodoClientConfig;
  readonly now: () => number;
  readonly session: () => Promise<string | undefined>;
  readonly watch: Pick<OmoWatch, "wait" | "close">;
  /** The owner messages acked and not answered yet, of every lead session. */
  readonly awaiting: () => readonly AwaitingReply[];
  /** Shows or stops the typing dots at a chat ref. */
  readonly typing: (ref: string, on: boolean) => Promise<void>;
  readonly signal: AbortSignal;
  readonly fetch?: ToodoFetch;
  readonly log?: (line: string) => void;
};

/** Recheck the pane periodically, not for every delta. Refresh before a minute even with the task's pause. */
const SESSION_MS = 5_000;
const REFRESH_MS = 50_000;
/** The server drops the typing dots 30 seconds after it last heard of them, and as soon as anything is posted there. */
const TYPING_REFRESH_MS = 10_000;

/**
 * Keeps the typing dots on, while the lead works, where its session `id` still owes the owner an answer, and stops them
 * where it no longer does. A lead between turns that waits on work it started, such as a subagent or a background
 * command, works too; a monitor does not count, since one may stand for good. An idle or stopped lead is not renewed, so its dots run out at the server; a new session
 * does not take over what the last one acked, since it may never answer it.
 */
const typingKeeper = ({ awaiting, typing, now }: Pick<LeadActivityDeps, "awaiting" | "typing" | "now">) => {
  /** When the dots were last set at each ref. */
  const shown = new Map<string, number>();
  return async (id: string | undefined, working: boolean): Promise<void> => {
    const owed = new Set(awaiting().filter((entry) => id !== undefined && entry.session === id).map((entry) => entry.ref));
    for (const ref of [...shown.keys()].filter((ref) => !owed.has(ref))) {
      await typing(ref, false);
      shown.delete(ref);
    }
    if (!working) return;
    for (const ref of owed) {
      if (now() - (shown.get(ref) ?? -Infinity) < TYPING_REFRESH_MS) continue;
      await typing(ref, true);
      shown.set(ref, now());
    }
  };
};

/**
 * Hold one read until a change or the next pane check. Only the activity goes to chat: its kind, step, and the current
 * turn's newest item in its own sanitized words (`text`), never the live reply text or a tool's output. The same read
 * tells whether the lead works, which the typing dots follow (`typingKeeper`).
 */
export const leadActivityPass = (deps: LeadActivityDeps): (() => Promise<void>) => {
  const url = `${deps.endpoint.url.replace(/\/+$/, "")}/mcp/lead-activity`;
  const send = deps.fetch ?? globalThis.fetch;
  const log = deps.log ?? console.error;
  let id: string | undefined;
  let after: number | undefined;
  let checkAt = -Infinity;
  let pushed: ChatActivity | null | undefined;
  let refreshAt = -Infinity;
  let failing = false;
  const keepTyping = typingKeeper(deps);
  let typingFails = false;
  deps.signal.addEventListener("abort", () => deps.watch.close(), { once: true });

  return async () => {
    if (deps.now() >= checkAt) {
      const next = await deps.session().catch(() => undefined);
      if (next !== id) {
        deps.watch.close();
        id = next;
        after = undefined;
      }
      checkAt = deps.now() + SESSION_MS;
    }
    if (deps.signal.aborted) return;
    const snapshot = id ? await deps.watch.wait(id, after, Math.max(1, checkAt - deps.now())).catch(() => undefined)
      : undefined;
    if (deps.signal.aborted) return;
    after = snapshot?.version;
    const activity = snapshot?.activity ?? null;
    try {
      await keepTyping(id, activity !== null || (snapshot?.status?.background.count ?? 0) > 0);
      typingFails = false;
    } catch (error) {
      if (!typingFails && !deps.signal.aborted) log(`LEAD_TYPING_FAILED ${error instanceof Error ? error.message : "unknown error"}`);
      typingFails = true;
    }
    if (deps.signal.aborted) return;
    const now = deps.now();
    if (!failing && pushed !== undefined && pushed?.doing === activity?.doing && pushed?.step === activity?.step
      && pushed?.text === activity?.text && (!activity || now < refreshAt)) return;
    try {
      const token = readToken(deps.endpoint.tokenFile, (message) => new Error(message));
      const response = await send(url, {
        method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ activity } satisfies ChatActivityChanged),
        signal: AbortSignal.any([deps.signal, AbortSignal.timeout(TOODO_TIMEOUT_MS)]),
      });
      await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      pushed = activity;
      refreshAt = now + REFRESH_MS;
      failing = false;
    } catch (error) {
      if (!failing && !deps.signal.aborted) log(`LEAD_ACTIVITY_PUSH_FAILED ${error instanceof Error ? error.message : "unknown error"}`);
      failing = true;
    }
  };
};
