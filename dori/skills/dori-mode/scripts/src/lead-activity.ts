import type { ChatActivity, ChatActivityChanged, ChatActivityDoing } from "../../../../../src/lib/api.ts";
import { isRecord } from "./guards.ts";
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

/** Reject technical text before shortening it, even when the telltale part would fall outside the visible step. */
export const activityStep = (content: string, max = 80): string | null => {
  const text = content.trim().replace(/\s+/g, " ");
  if (!text || /[`/\\$<>{}]|--|[\p{L}\p{N}][_.:][\p{L}\p{N}]|\bdori\b/iu.test(text)) return null;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};

/**
 * Lane lines can come from free prose. Drop the whole line for credentials, shell syntax or bare commands. A parenthesis
 * opening right after a name reads as a call; one after a space is prose, such as an aside, and stays.
 */
export const laneLineText = (line: string): string | undefined => {
  const command = /\b(?:git|gh|bunx?|npm|npx|pnpm|yarn|cargo|curl|wget|sudo|bash|zsh|sh|ssh|node|python3?|docker|omo)\b/i;
  const shell = /(?:^|\s)(?:ls|cd|pwd|rm|cat|echo|grep|rg|mkdir|chmod|cp|mv|touch|make|ps|kill|export|env)(?:\s|$)/;
  if (command.test(line) || shell.test(line) || /[|&;=[\]_\p{Cc}]|\w\(|(?:^|\s)[.-]\w/u.test(line)) return undefined;
  const text = activityStep(line, LANE_ACTIVITY_TEXT_MAX);
  return text && !secretKind(line) ? text : undefined;
};

type LeadActivityDeps = {
  readonly endpoint: ToodoClientConfig;
  readonly now: () => number;
  readonly session: () => Promise<string | undefined>;
  readonly watch: Pick<OmoWatch, "wait" | "close" | "questions">;
  readonly onQuestions: (session: string | undefined, calls: ReturnType<OmoWatch["questions"]>) => Promise<void>;
  readonly signal: AbortSignal;
  readonly fetch?: ToodoFetch;
  readonly log?: (line: string) => void;
};

/** Recheck the pane periodically, not for every delta. Refresh before a minute even with the task's pause. */
const SESSION_MS = 5_000;
const REFRESH_MS = 50_000;

/**
 * Hold one read until a change or the next pane check. Only the activity goes to chat: its kind, step, and the current
 * turn's newest item in its own sanitized words (`text`), never the live reply text or a tool's output.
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
    try {
      await deps.onQuestions(id, id && snapshot ? deps.watch.questions(id) : new Map());
    } catch (error) {
      log(`LEAD_QUESTION_FAILED ${error instanceof Error ? error.message : "unknown error"}`);
    }
    const activity = snapshot?.activity ?? null;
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
