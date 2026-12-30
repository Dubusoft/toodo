import { join } from "node:path";
import { RUNNER_PATHS } from "./fs-safety.ts";
import {
  QueryFailed, RunnerUnavailable, realTimers, CALL_TIMEOUT_MS, COMMAND_TIMEOUTS, LANE_CONVERSATION_HELD_TIMEOUT_MS, QUERY_TIMEOUT_MS,
  QUERY_TIMEOUTS,
} from "./call.ts";
import type { CallOptions, CallResult, CallWhy, RunnerCall, Timers } from "./call.ts";
import type { CommandResults, DurableCommandType, QueryBodies, QueryResults, QueryType, SupervisorCommandBodies } from "./protocol.ts";
import type { Connector, Listener, Transport } from "./transport.ts";
import { connectUnix } from "./unix-transport.ts";

/**
 * The CLI relay (design 0.2): the supervisor serves a `RunnerCall` over a unix socket so the separate `dori` CLI
 * process reaches the runners that live in the supervisor. One JSON request per line, one JSON reply per line, many
 * requests per connection. Trust is the 0700 `sock/` directory, as for the control socket.
 */

export const CLI_SOCKET = "cli";

/** `<runnerDir>/sock/cli`. */
export const cliSocketPath = (runnerDir: string): string => join(runnerDir, RUNNER_PATHS.sock, CLI_SOCKET);

type FeatureCheck = Extract<keyof RunnerCall, `${string}Supported`>;
/**
 * The op that asks each feature check of a `RunnerCall`, which the relay answers with a boolean from the supervisor's
 * live view of the runner connections. A check added to `RunnerCall` does not compile until it has its op here.
 */
const FEATURE_OPS = {
  laneAnswerSupported: "lane-answer",
  laneConversationSupported: "lane-conversation",
  laneConversationStreamSupported: "lane-conversation-stream",
  laneConversationOlderSupported: "lane-conversation-older",
  laneConversationForkSupported: "lane-conversation-fork",
  laneToolOutputSupported: "lane-tool-output",
  lanePromptAnswerSupported: "lane-prompt-answer",
  laneDirSupported: "lane-dir",
  laneCommandsSupported: "lane-commands",
  laneSessionForkSupported: "lane-session-fork",
} as const satisfies Record<FeatureCheck, string>;
type FeatureOp = typeof FEATURE_OPS[FeatureCheck];
const FEATURE_CHECKS = new Map<unknown, FeatureCheck>(Object.entries(FEATURE_OPS).map(([check, op]) => [op, check as FeatureCheck]));

type RelayRequest = {
  readonly id: string;
  readonly op: "call" | "query" | "connected" | FeatureOp;
  readonly label: string;
  readonly type?: string;
  readonly body?: Record<string, unknown>;
  readonly opts?: { readonly cmdId?: string; readonly timeoutMs?: number };
};
type RelayReply =
  | { readonly id: string; readonly ok: true; readonly value: unknown }
  | { readonly id: string; readonly ok: false; readonly code: "RUNNER_UNAVAILABLE" | "LANE_OP_FAILED"; readonly label: string; readonly why?: CallWhy; readonly detail: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isTimeout = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

const failure = (id: string, label: string, error: unknown): RelayReply => {
  if (error instanceof RunnerUnavailable) return { id, ok: false, code: "RUNNER_UNAVAILABLE", label, why: error.why, detail: error.message };
  return { id, ok: false, code: "LANE_OP_FAILED", label, detail: error instanceof Error ? error.message : String(error) };
};

const handle = async (request: unknown, calls: RunnerCall): Promise<RelayReply> => {
  const raw = isObject(request) ? request : {};
  const id = typeof raw.id === "string" ? raw.id : "";
  const label = typeof raw.label === "string" ? raw.label : "";
  const check = FEATURE_CHECKS.get(raw.op);
  if (!isObject(request) || !id || !label || (raw.op !== "call" && raw.op !== "query" && raw.op !== "connected" && !check)) {
    return { id, ok: false, code: "LANE_OP_FAILED", label, detail: "malformed relay request" };
  }
  try {
    if (raw.op === "connected") return { id, ok: true, value: await calls.connected(label) };
    if (check) return { id, ok: true, value: (await calls[check]?.(label)) ?? false };
    if (typeof raw.type !== "string" || !isObject(raw.body)) return { id, ok: false, code: "LANE_OP_FAILED", label, detail: "malformed relay request" };
    const opts = isObject(raw.opts) ? raw.opts : {};
    const timeoutMs = isTimeout(opts.timeoutMs) ? opts.timeoutMs : undefined;
    if (raw.op === "query") {
      const value = await calls.query(label, raw.type as QueryType, raw.body as Omit<QueryBodies[QueryType], "qid">, { timeoutMs });
      return { id, ok: true, value };
    }
    const callOpts: CallOptions = { cmdId: typeof opts.cmdId === "string" ? opts.cmdId : undefined, timeoutMs };
    const value = await calls.call(label, raw.type as DurableCommandType, raw.body as Omit<SupervisorCommandBodies[DurableCommandType], "cmdId">, callOpts);
    return { id, ok: true, value };
  } catch (error) {
    return failure(id, label, error);
  }
};

/**
 * Supervisor side: answers each request line with a reply line. Returns a stop function that unsubscribes from the
 * listener and closes the open connections; the caller owns the listener itself.
 */
export const serveCliRelay = (listener: Listener, calls: RunnerCall, log: (line: string) => void): (() => void) => {
  const open = new Set<Transport>();
  const off = listener.onConnection((transport) => {
    open.add(transport);
    transport.onClose(() => { open.delete(transport); });
    transport.onLine((line) => {
      let request: unknown;
      try { request = JSON.parse(line); } catch { request = undefined; }
      void handle(request, calls).then((reply) => {
        if (!reply.ok) log(`CLI_RELAY_FAILED ${reply.code} runner=${reply.label} ${reply.detail}`);
        if (transport.open) transport.send(`${JSON.stringify(reply)}\n`);
      });
    });
  });
  return () => {
    off();
    for (const transport of [...open]) transport.close("relay stopped");
  };
};

export interface CliRunnerCall extends Required<RunnerCall> {
  /** Asks the supervisor whether `label` is connected now; throws `RunnerUnavailable` when it cannot be asked. */
  connected(label: string): Promise<boolean>;
}

const SUPERVISOR_DOWN = `the supervisor is not running (${process.platform === "win32" ? "toodo start" : "systemctl --user start dori-supervisor.service"})`;
/** Slack added to the call's own timeout so the supervisor's timeout answer normally arrives first. */
const CLIENT_SLACK_MS = 5_000;

type RelayClientDeps = { readonly connect?: Connector; readonly timers?: Timers; readonly now?: () => number };

/**
 * One request on its own connection: the supervisor's reply, or `RunnerUnavailable` naming `label` when none arrives
 * (`disconnected` before the request went out, `lost` after, `timeout`).
 */
const exchange = async (connect: Connector, timers: Timers, label: string, request: RelayRequest, timeoutMs: number): Promise<RelayReply> => {
  let transport: Transport;
  try {
    transport = await connect();
  } catch (error) {
    throw new RunnerUnavailable(label, "disconnected", `${SUPERVISOR_DOWN}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return await new Promise<RelayReply>((resolve, reject) => {
      const timer = timers.set(() => reject(new RunnerUnavailable(label, "timeout", `no relay answer for ${request.op} within ${timeoutMs} ms`)), timeoutMs);
      const settle = (fn: () => void): void => { timers.clear(timer); fn(); };
      transport.onLine((line) => {
        let parsed: RelayReply;
        try { parsed = JSON.parse(line) as RelayReply; } catch { return; }
        if (parsed.id === request.id) settle(() => resolve(parsed));
      });
      let sent = false;
      // Closed after the request went out, the supervisor may have passed it on: `lost`, never "nothing was sent".
      transport.onClose(() => settle(() => reject(sent
        ? new RunnerUnavailable(label, "lost", `relay connection closed after ${request.op} was sent; it may have reached the runner`)
        : new RunnerUnavailable(label, "disconnected", `relay connection closed: ${SUPERVISOR_DOWN}`))));
      try {
        transport.send(`${JSON.stringify(request)}\n`);
        sent = true;
      } catch (error) {
        settle(() => reject(new RunnerUnavailable(label, "disconnected", `${SUPERVISOR_DOWN}: ${error instanceof Error ? error.message : String(error)}`)));
      }
    });
  } finally {
    transport.close();
  }
};

/**
 * CLI side: a `RunnerCall` over the relay socket, one connection per request. A socket that cannot be reached throws
 * `RunnerUnavailable(label, "disconnected", ...)`. Nothing about a runner is remembered between requests: only the
 * supervisor holds the live connections and their hellos, so each check of a connection or a feature asks it.
 */
export const cliRunnerCall = (socketPath: string, deps: RelayClientDeps = {}): CliRunnerCall => {
  const connect = deps.connect ?? connectUnix(socketPath);
  const timers = deps.timers ?? realTimers;
  const now = deps.now ?? Date.now;
  let n = 0;

  const request = async (label: string, req: Omit<RelayRequest, "id" | "label">, timeoutMs: number): Promise<unknown> => {
    n += 1;
    const reply = await exchange(connect, timers, label, { id: `cli:${now()}:${n}`, label, ...req }, timeoutMs);
    if (reply.ok) return reply.value;
    if (reply.code === "RUNNER_UNAVAILABLE") {
      throw new RunnerUnavailable(label, reply.why ?? "disconnected", reply.detail.replace(/^RUNNER_UNAVAILABLE runner=\S+ \S+: /, ""));
    }
    throw new QueryFailed(label, reply.detail);
  };
  const supported = (check: FeatureCheck) => async (label: string): Promise<boolean> =>
    (await request(label, { op: FEATURE_OPS[check] }, QUERY_TIMEOUT_MS)) === true;

  return {
    call: <T extends DurableCommandType>(label: string, type: T, body: Omit<SupervisorCommandBodies[T], "cmdId">, opts?: CallOptions) =>
      request(label, { op: "call", type, body: body as Record<string, unknown>, opts }, (opts?.timeoutMs ?? COMMAND_TIMEOUTS[type] ?? CALL_TIMEOUT_MS) + CLIENT_SLACK_MS) as Promise<CallResult<CommandResults[T]>>,
    query: <T extends QueryType>(label: string, type: T, body: Omit<QueryBodies[T], "qid">, opts?: { readonly timeoutMs?: number }) =>
      // A conversation read with `after` may be held by the runner; wait out the supervisor's own deadline for it.
      request(label, { op: "query", type, body: body as Record<string, unknown>, opts },
        (opts?.timeoutMs ?? (type === "q.lane.conversation" && "after" in body ? LANE_CONVERSATION_HELD_TIMEOUT_MS : QUERY_TIMEOUTS[type] ?? QUERY_TIMEOUT_MS))
          + CLIENT_SLACK_MS) as Promise<QueryResults[T]>,
    connected: async (label) => (await request(label, { op: "connected" }, QUERY_TIMEOUT_MS)) === true,
    laneAnswerSupported: supported("laneAnswerSupported"),
    laneConversationSupported: supported("laneConversationSupported"),
    laneConversationStreamSupported: supported("laneConversationStreamSupported"),
    laneConversationOlderSupported: supported("laneConversationOlderSupported"),
    laneConversationForkSupported: supported("laneConversationForkSupported"),
    laneToolOutputSupported: supported("laneToolOutputSupported"),
    lanePromptAnswerSupported: supported("lanePromptAnswerSupported"),
    laneDirSupported: supported("laneDirSupported"),
    laneCommandsSupported: supported("laneCommandsSupported"),
    laneSessionForkSupported: supported("laneSessionForkSupported"),
  };
};
