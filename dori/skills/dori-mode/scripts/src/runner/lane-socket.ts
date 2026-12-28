import { join } from "node:path";
import { isRecord } from "../guards.ts";

import { RUNNER_PATHS } from "./fs-safety.ts";
import { isReportKind } from "./report-kinds.ts";
import type { LaneNotice } from "./lanes.ts";
import type { OutboxBody } from "./outbox.ts";
import type { RunnerEventBodies, RunnerEventType } from "./protocol.ts";
import type { Connector, Listener, Transport } from "./transport.ts";
import { LaneFileError } from "../lane-file-contract.ts";
import type { LaneOutputFiles } from "./protocol.ts";
import type { SecretRunResult } from "./secret-run.ts";
import type { SecretUse } from "./secret-audit.ts";
import { laneToodoRequest, type LaneToodoReader } from "../toodo-lane-read.ts";
import { GITHUB_OP_CODES, parseGitHubOpRequest, type GitHubOpReply, type GitHubOpRequest } from "./github-op.ts";

/**
 * The lane socket `<runnerDir>/sock/lane.d/lane` (design 2.5): one JSON request line in, one JSON reply line out, many per
 * connection. Verbs:
 * - `{kind: <report kind>, key, token, text, evidence?, requestId?}`: the report goes to the outbox as `lane.report`;
 *   `{ok}`. A lane that got no answer sends the same `requestId` again, and the outbox stores the report once.
 * - `{kind: "status", key, token}`: the lane's status as the supervisor last pushed it with `lane.notify`
 *   (`{ok, status, objection, claim}`; before any notify `working` with no objection and no claim).
 * - `{kind: "ack", key, token, id}`: publishes `lane.ack {key, id}`; `{ok}`.
 * - `{kind: "secret", key, token, exec?: true, command?}`: `{ok, values, revoked}`; exec is restricted to runner-started
 *   non-review lanes. `command` is the exec program's basename, recorded in the audit only.
 * - `{kind: "secret-run", key, token, op}`: has the host run config `secretCommands.<op>` for the lane (secret-run.ts);
 *   `{ok, exitCode, stdout, stderr, truncated}` or a refusal. The token is checked before `op`; the output is never logged.
 * - `{kind: "toodo", key, token, op, id?, query?}`: a read-only Toodo read for the lane (toodo-lane-read.ts: op `get`
 *   [id], `search` query or `guidelines`; nothing else, so no write); `{ok, text, truncated}` or a refusal.
 * - `{kind: "github", key, token, op, repo, head?, base?, title?, body?, dir?, sha?, lease?}`: a GitHub operation the
 *   supervisor decides (github-op.ts, lane-pr.ts). It also runs `pr-create` and `pr-status`; the runner runs `push` and
 *   `fetch` (runner-git-op.ts) in the checkout `dir`, which with `sha` and `lease` stays on this machine.
 *   `{ok, result}` or a refusal; the request is never logged.
 * Every verb needs the key's own token (`RUNNER_LANE_AUTH_FAILED`). A failure is `{ok:false, code, detail}`;
 * `RUNNER_STOPPING` asks the lane to send the request again, once the restarted runner listens.
 * Every well-formed `secret` and `secret-run` request, allowed or refused, leaves one `audit` entry (secret-audit.ts):
 * lane, verb, target, outcome, refusal code and granted names, never a value.
 */

export const LANE_SOCKET = "lane";

/**
 * How long a lane's call outlasts a restart: the lane CLI keeps trying to reach the runner for this long, and the
 * runner keeps a request waiting for its supervisor link as long. An update installs tools and dependencies between
 * stopping the service and starting it again, which takes minutes.
 */
export const LANE_CALL_BUDGET_MS = 10 * 60_000;

/** The refusal of a request a stopping runner did not carry out, or whose repeat is safe: the lane sends it again. */
export const RUNNER_STOPPING = "RUNNER_STOPPING";

/**
 * The lane socket's own 0700 directory under `sock/`. A Linux lane sandbox binds this directory, not the socket file: a
 * restarted runner unlinks the socket and binds a new one at the same path, and a bind of the old file would keep the
 * lane on the dead inode. The control and cli sockets stay outside it, so a lane still cannot dial them.
 */
export const LANE_SOCKET_DIR = "lane.d";

/** `<runnerDir>/sock/lane.d/lane`, where the runner serves the lane socket. */
export const laneSocketPath = (runnerDir: string): string => join(runnerDir, RUNNER_PATHS.sock, LANE_SOCKET_DIR, LANE_SOCKET);

/** How a lane's `dori` dials the lane socket: the `lane.d` path. */
export const connectLaneSocket = (runnerDir: string, connect: (path: string) => Connector): Connector => connect(laneSocketPath(runnerDir));

type Publish = <T extends RunnerEventType>(type: T, body: OutboxBody<T>) => void;

/** The runner's answer to a `secret` request: the values by name, or a refusal. */
export type SecretGrant =
  | { readonly ok: true; readonly values: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export type LaneRequest = { readonly key: string; readonly token: string; readonly kind: string; readonly text: string; readonly evidence?: string };

/**
 * What the socket needs of the runner's lanes. `notice` is optional so a token-only fake still serves reports; without
 * it `status` answers the default.
 */
export type LaneSocketLanes = {
  readonly reportFiles?: (key: string) => LaneOutputFiles | undefined;
  readonly tokenFor: (key: string, token: string) => boolean;
  readonly notice?: (key: string) => LaneNotice | undefined;
  /** Hands out secret values to a lane; absent on a runner that does not support them. */
  readonly secrets?: (key: string) => Promise<SecretGrant>;
  /** Runner-owned authorization and generation (a fresh token hash on each launch). */
  readonly secretLane?: (key: string) => { readonly tokenHash: string; readonly execAllowed: boolean } | undefined;
  /** Runs a configured secret command for a lane; absent on a runner that does not support them. */
  readonly secretRun?: (key: string, op: string) => Promise<SecretRunResult>;
  /** Reads Toodo for a lane, read-only; absent on a runner that does not support it. */
  readonly toodoRead?: LaneToodoReader;
  /** Records each lane secret use, allowed or refused, without values. */
  readonly audit?: (use: SecretUse) => void;
  /** Serves a lane's GitHub operation; absent on a runner that does not support them. */
  readonly githubOp?: (request: GitHubOpRequest) => Promise<GitHubOpReply>;
};

/** A `secretCommands` op name. */
const SECRET_OP = /^[a-z][a-z0-9-]{0,63}$/;

/** A report's `requestId`: a random id the lane CLI makes for one invocation. */
const REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/;

const str = (v: unknown): v is string => typeof v === "string";

/** An exec `command` the audit records: 1-256 characters, no control characters. */
const auditTarget = (v: unknown): string | undefined =>
  str(v) && v.length >= 1 && v.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(v) ? v : undefined;

/** Serves the lane socket on `listener`; returns the unsubscribe function (the caller closes the listener). */
export const serveLaneSocket = (listener: Listener, lanes: LaneSocketLanes, publish: Publish, log: (line: string) => void): (() => void) => {
  const granted = new Map<string, { readonly tokenHash: string; readonly names: Set<string> }>();
  return listener.onConnection((link: Transport) => {
    link.onLine((line) => {
      const reply = (body: object): void => {
        try { link.send(`${JSON.stringify(body)}\n`); }
        catch { log("RUNNER_LANE_REPLY_FAILED"); }
      };
      const bad = (detail: string): void => { reply({ ok: false, code: "RUNNER_LANE_BAD_REQUEST", detail }); };
      let req: unknown;
      try { req = JSON.parse(line); } catch { bad("not JSON"); return; }
      if (!isRecord(req)) { bad("not a JSON object"); return; }
      const known = req.kind === "status" || req.kind === "ack" || req.kind === "secret" || req.kind === "secret-run" || req.kind === "toodo"
        || req.kind === "github" || isReportKind(req.kind);
      if (!str(req.key) || !str(req.token) || !known) { bad("needs key, token, and a report kind, status, ack, secret, secret-run, toodo or github"); return; }
      if (req.kind === "github") {
        if (!lanes.tokenFor(req.key, req.token)) {
          log(`RUNNER_LANE_AUTH_FAILED key=${req.key} verb=github`);
          reply({ ok: false, code: "RUNNER_LANE_AUTH_FAILED", detail: `not ${req.key}'s lane token` });
          return;
        }
        const { kind: _kind, token: _token, ...fields } = req;
        const parsed = parseGitHubOpRequest(fields);
        if (!parsed.ok) { reply({ ok: false, code: GITHUB_OP_CODES.bad, detail: parsed.detail }); return; }
        if (!lanes.githubOp) { reply({ ok: false, code: GITHUB_OP_CODES.unsupported, detail: "this runner does not serve GitHub operations" }); return; }
        const runOp = lanes.githubOp;
        void Promise.resolve().then(() => runOp(parsed.request)).then(
          (result) => { reply(result.ok ? { ok: true, result: result.result } : { ok: false, code: result.code, detail: result.detail }); },
          (error: unknown) => { reply({ ok: false, code: GITHUB_OP_CODES.failed, detail: error instanceof Error ? error.message : String(error) }); },
        );
        return;
      }
      if (req.kind === "toodo") {
        if (!lanes.tokenFor(req.key, req.token)) {
          log(`RUNNER_LANE_AUTH_FAILED key=${req.key} verb=toodo`);
          reply({ ok: false, code: "RUNNER_LANE_AUTH_FAILED", detail: `not ${req.key}'s lane token` });
          return;
        }
        const request = laneToodoRequest(req.op, req.id, req.query);
        if (!request) { bad("toodo is read-only: op get [id], search with a query, or guidelines"); return; }
        if (!lanes.toodoRead) { reply({ ok: false, code: "RUNNER_SECRET_UNSUPPORTED", detail: "this runner does not read Toodo for lanes" }); return; }
        const read = lanes.toodoRead;
        const key = req.key;
        void Promise.resolve().then(() => read(key, request)).then(
          (result) => { reply(result.ok ? { ok: true, text: result.text, truncated: result.truncated } : { ok: false, code: result.code, detail: result.detail }); },
          (error: unknown) => { reply({ ok: false, code: "TOODO_LANE_UNREADABLE", detail: error instanceof Error ? error.message : String(error) }); },
        );
        return;
      }
      if (req.kind === "secret-run") {
        const op = req.op;
        const validOp = str(op) && SECRET_OP.test(op);
        const key = req.key;
        const audit = (use: Pick<SecretUse, "allowed" | "code" | "exitCode">): void => {
          lanes.audit?.({ lane: key, verb: "run", ...(validOp ? { target: op } : {}), ...use });
        };
        if (!lanes.tokenFor(req.key, req.token)) {
          log(`RUNNER_LANE_AUTH_FAILED key=${req.key} verb=secret-run`);
          audit({ allowed: false, code: "RUNNER_LANE_AUTH_FAILED" });
          reply({ ok: false, code: "RUNNER_LANE_AUTH_FAILED", detail: `not ${req.key}'s lane token` });
          return;
        }
        if (!validOp) { audit({ allowed: false, code: "RUNNER_LANE_BAD_REQUEST" }); bad("secret-run needs op matching ^[a-z][a-z0-9-]{0,63}$"); return; }
        if (!lanes.secretRun) {
          audit({ allowed: false, code: "RUNNER_SECRET_UNSUPPORTED" });
          reply({ ok: false, code: "RUNNER_SECRET_UNSUPPORTED", detail: "this runner does not run secret commands" });
          return;
        }
        const runOp = lanes.secretRun;
        // The output stays out of the log, the audit and the outbox; only the reply line carries it.
        void Promise.resolve().then(() => runOp(key, op)).then(
          (result) => {
            audit(result.ok ? { allowed: true, exitCode: result.exitCode } : { allowed: false, code: result.code });
            reply(result.ok
              ? { ok: true, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, truncated: result.truncated }
              : { ok: false, code: result.code, detail: result.detail });
          },
          (error: unknown) => {
            audit({ allowed: false, code: "RUNNER_SECRET_FAILED" });
            reply({ ok: false, code: "RUNNER_SECRET_FAILED", detail: error instanceof Error ? error.message : String(error) });
          },
        );
        return;
      }
      if (req.kind === "secret") {
        const exec = req.exec === true;
        const key = req.key;
        const target = exec ? auditTarget(req.command) : undefined;
        /** Records the outcome and sends the reply carrying the same code. */
        const answer = (body: { readonly ok: false; readonly code: string; readonly detail?: string }): void => {
          lanes.audit?.({ lane: key, verb: exec ? "exec" : "grant", ...(target ? { target } : {}), allowed: false, code: body.code });
          reply(body);
        };
        if (!lanes.tokenFor(req.key, req.token)) {
          log(`RUNNER_LANE_AUTH_FAILED key=${req.key} verb=secret`);
          answer({ ok: false, code: "RUNNER_LANE_AUTH_FAILED", detail: `not ${req.key}'s lane token` });
          return;
        }
        if (req.exec !== undefined && req.exec !== true) { bad("secret exec must be true when supplied"); return; }
        const record = lanes.secretLane?.(key);
        const refuse = (): void => { answer({ ok: false, code: "RUNNER_SECRET_EXEC_REFUSED" }); };
        if (exec && !record?.execAllowed) { refuse(); return; }
        if (!lanes.secrets) { answer({ ok: false, code: "RUNNER_SECRET_UNSUPPORTED", detail: "this runner does not hand out secrets" }); return; }
        const grant = lanes.secrets;
        // The values stay out of the log, the audit and the outbox; only the reply line carries them.
        void Promise.resolve().then(() => grant(key)).then((result) => {
          const current = lanes.secretLane?.(key);
          if (record?.tokenHash !== current?.tokenHash || (exec && !current?.execAllowed)) {
            if (exec) refuse();
            else answer({ ok: false, code: "RUNNER_LANE_AUTH_FAILED", detail: "the lane generation changed" });
            return;
          }
          if (!result.ok) {
            if (!exec) answer({ ok: false, code: result.code, detail: result.detail });
            else if (result.code === RUNNER_STOPPING) answer({ ok: false, code: result.code, detail: result.detail });
            else if (result.code === "RUNNER_SECRET_FAILED") answer({ ok: false, code: "RUNNER_SECRET_EXEC_FAILED" });
            else refuse();
            return;
          }
          let history = granted.get(key);
          if (current && history?.tokenHash !== current.tokenHash) {
            history = { tokenHash: current.tokenHash, names: new Set() };
            granted.set(key, history);
          }
          for (const name of Object.keys(result.values)) history?.names.add(name);
          const revoked = [...(history?.names ?? [])].filter((name) => !Object.hasOwn(result.values, name));
          lanes.audit?.({ lane: key, verb: exec ? "exec" : "grant", ...(target ? { target } : {}), allowed: true, names: Object.keys(result.values).sort() });
          reply({ ok: true, values: result.values, revoked });
        }).catch(() => {
          answer(exec ? { ok: false, code: "RUNNER_SECRET_EXEC_FAILED" }
            : { ok: false, code: "RUNNER_SECRET_FAILED", detail: "the runner could not read the grant" });
        });
        return;
      }
      if (isReportKind(req.kind) && !str(req.text)) { bad("needs key, token, a report kind and text"); return; }
      // `replyTo` and `replyToken` (the owner question's token, apart from the lane token) go together: required on a
      // reply, allowed on a blocked report that hands the question back, refused on every other kind.
      const answering = req.replyTo !== undefined || req.replyToken !== undefined;
      if ((req.kind === "reply" || answering) && (!str(req.replyTo) || !req.replyTo || !str(req.replyToken) || !req.replyToken)) {
        bad("reply needs replyTo and replyToken (both, and only on reply or blocked)"); return;
      }
      if (answering && req.kind !== "reply" && req.kind !== "blocked") { bad("replyTo and replyToken go only with reply and blocked"); return; }
      const requestId = req.requestId;
      if (requestId !== undefined && (!str(requestId) || !REQUEST_ID.test(requestId))) {
        bad("requestId must be 1-64 letters, digits or dashes"); return;
      }
      if (req.kind === "ack" && (!str(req.id) || !req.id)) { bad("ack needs an id"); return; }
      if (!lanes.tokenFor(req.key, req.token)) {
        log(`RUNNER_LANE_AUTH_FAILED key=${req.key}`);
        reply({ ok: false, code: "RUNNER_LANE_AUTH_FAILED", detail: `not ${req.key}'s lane token` });
        return;
      }
      if (req.kind === "status") {
        const notice = lanes.notice?.(req.key);
        reply({ ok: true, status: notice?.status ?? "working", objection: notice?.objection ?? null, claim: notice?.claim ?? null });
        return;
      }
      if (req.kind === "ack") {
        publish("lane.ack", { key: req.key, id: req.id as string });
        reply({ ok: true });
        return;
      }
      try {
        const files = req.kind === "done" ? lanes.reportFiles?.(req.key) : undefined;
        publish("lane.report", { key: req.key, kind: req.kind as RunnerEventBodies["lane.report"]["kind"], text: req.text as string, ...(str(req.evidence) && req.evidence ? { evidence: req.evidence } : {}), ...(files ? { files } : {}),
          ...(answering ? { replyTo: req.replyTo as string, token: req.replyToken as string } : {}),
          ...(requestId !== undefined ? { requestId } : {}) });
        reply({ ok: true });
      } catch (error) {
        const failure = error instanceof LaneFileError ? error : new LaneFileError("LANE_REPORT_STORE_FAILED", req.key,
          "the complete report was not stored by the runner; fix runner disk space and permissions, then claim done again");
        reply({ ok: false, code: failure.code, detail: failure.message.slice(failure.code.length + 1) });
      }
    });
  });
};
