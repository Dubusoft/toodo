import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  type LaneContinuation, type LaneContinueRefusal, type LaneConversation, type LaneConversationEntry, type LaneLinks, type LaneSendReply,
} from "../../../../../src/lib/lane-conversation.ts";
import { basePin } from "./autopilot-plan.ts";
import { endWait, type FlowDeps } from "./done-flow.ts";
import { conversationPosts } from "./conversation-posts.ts";
import { writeFileAtomic } from "./durable-write.ts";
import { briefBody, laneOutputDir } from "./lane-files.ts";
import { LaneOpsError } from "./lane-ops.ts";
import { closedLaneText, sendToLane } from "./lane-send.ts";
import { continuedSession, type InternalLaunch } from "./launch.ts";
import { admitLaunch, createLaunchWorktree, defaultWorktreeBase, type PlacedLaunch, placeLaunch, removeLaunchWorktree } from "./launch-service.ts";
import { closingNow } from "./owner-withdrawal.ts";
import { LOCAL_MACHINE, verdictLine } from "./placement.ts";
import { type Lane, statusOf } from "./registry.ts";
import { doneRepos, doneSyntaxErrors, parseSignal, splitDone } from "./signals.ts";
import { tryStateLock, withStateLockSync } from "./state-lock.ts";
import { ToodoClient } from "./toodo-client.ts";

/*
 * The owner's message to a closed lane, sent from its conversation in the web app, starts one new lane that continues
 * it. The closed lane stays as it is: the new lane forks its omo session (`continuedSession`, as `dori launch
 * --continue-from`), or starts from a digest of its conversation when the session is too large to fork or cannot be.
 *
 * A continuation is recorded under `<stateDir>/continuations/<closed key>.json` with the owner's texts before anything
 * starts, so a text is never lost to a failed start or a restart: texts that come while the lane starts join the
 * record, and the supervisor's sweep finishes a start that was interrupted. The texts of the start go to the new lane
 * as files its brief names, never inside the brief, whose paths would be read as attachments; later ones are sent to it
 * as any text of the owner's is (lane-send.ts). The new lane serves the closed lane's task (`parentTask`) without
 * owning it, so a completed task stays completed. Once it claimed done it stays open for a while for the owner's next
 * message (continuation-end.ts heldUntil).
 */

/**
 * The most context a session may hold to be forked. The first turn of a fork writes the whole context to the model's
 * cache again and every later turn reads it, while a fresh lane starts with about a quarter of this; omo itself
 * compacts only near the end of the model's window, far above it. Most lanes end below it.
 */
export const CONTINUE_FORK_MAX_TOKENS = 200_000;

/**
 * How long after the owner's last text a recorded start waits for a runner that is away, as after a restart of the
 * supervisor, whose sweep runs before its runners are back; then the start fails and the app says why.
 */
export const CONTINUE_RUNNER_WAIT_MS = 5 * 60_000;

/** The most characters of the earlier conversation a digest holds, the newest messages first. */
const DIGEST_MAX_CHARS = 48_000;

/**
 * The most bytes of the closed lane's own reports and pull requests the new lane gets: with a full digest and the
 * instructions they stay below what the files of one brief may hold (lane-file-contract.ts FILE_LIMITS).
 */
const REPORTS_MAX_BYTES = 128 * 1024;

/** One text of the owner's: `briefed` once the new lane's brief carries it, `sent` once it was typed into that lane. */
type OwnerText = { readonly clientId: string; readonly text: string; readonly at: number; readonly state?: "briefed" | "sent" };

type Continuation = {
  readonly key: string;
  readonly state: LaneContinuation["state"];
  readonly texts: readonly OwnerText[];
  readonly code?: LaneContinueRefusal;
  readonly error?: string;
};

/** Why a closed lane cannot be continued now, for the app to word. */
export class ContinueRefusal extends Error {
  constructor(readonly code: LaneContinueRefusal, detail: string) { super(detail); }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

const directory = (stateDir: string): string => join(stateDir, "continuations");
const recordPath = (stateDir: string, from: string): string => join(directory(stateDir), `${from}.json`);

const readContinuation = (stateDir: string, from: string): Continuation | undefined => {
  const path = recordPath(stateDir, from);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Continuation : undefined;
};

/** Changes the continuation of closed lane `from` in one transaction and returns it as written. */
const change = (stateDir: string, from: string, next: (current: Continuation | undefined) => Continuation): Continuation =>
  withStateLockSync(join(directory(stateDir), "continuations.lock.sqlite"), () => {
    const current = readContinuation(stateDir, from);
    const changed = next(current);
    if (changed !== current) writeFileAtomic(recordPath(stateDir, from), JSON.stringify(changed), 0o600);
    return changed;
  });

const markTexts = (stateDir: string, from: string, ids: ReadonlySet<string>, state: "briefed" | "sent"): Continuation =>
  change(stateDir, from, (c) => ({ ...c!, texts: c!.texts.map((t) => (ids.has(t.clientId) ? { ...t, state } : t)) }));

/** The first free `<closed key>-c<n>`, counting on from the closed lane's own `-c<n>`. */
const nextKey = async (deps: Pick<FlowDeps, "registry">, from: string): Promise<string> => {
  const own = /^(.+)-c(\d+)$/.exec(from);
  const base = (own?.[1] ?? from).slice(0, 52);
  for (let n = own ? Number(own[2]) + 1 : 1; ; n++) {
    if (!(await deps.registry.read(`${base}-c${n}`))) return `${base}-c${n}`;
  }
};

/**
 * The lane that carries on `closed` now: itself while nothing continues it, else the newest lane of its chain; and
 * `passed`, the closed lanes of that chain up to it.
 */
const newest = async (deps: Pick<FlowDeps, "registry" | "config">, closed: Lane): Promise<{ readonly lane: Lane; readonly passed: readonly string[] }> => {
  const passed: string[] = [];
  for (let lane = closed; ;) {
    if (statusOf(lane) !== "closed") return { lane, passed };
    passed.push(lane.key);
    const next = readContinuation(deps.config.stateDir, lane.key);
    const started = next?.state === "started" ? await deps.registry.read(next.key) : undefined;
    if (!started) return { lane, passed };
    lane = started;
  }
};

/**
 * What became of the owner's text `clientId` on the closed lanes `passed`, else undefined: the brief or a send took it
 * to the lane that continues one, or one got it, or may have, while it was open. Such a text goes to no other lane.
 */
const knownText = (deps: FlowDeps, passed: readonly string[], clientId: string): LaneSendReply | undefined => {
  for (const key of passed) {
    const got = closedLaneText(deps, key, clientId);
    if (got) return got;
    const next = readContinuation(deps.config.stateDir, key);
    if (next?.texts.some((t) => t.clientId === clientId && t.state)) return { ok: true, delivery: "delivered", laneKey: next.key };
  }
  return undefined;
};

/** What a digest says of one entry; a thought adds nothing. */
const digestPart = (entry: LaneConversationEntry): string => {
  switch (entry.kind) {
    case "user": return `### Received\n\n${entry.text.trim()}\n`;
    case "assistant": return `### The lane\n\n${entry.text.trim()}\n`;
    case "tool": return `- Ran ${entry.name}${entry.title ? `: ${entry.title}` : ""}\n`;
    case "thinking": return "";
  }
};

/**
 * The earlier conversation as text, its newest messages and tool calls within DIGEST_MAX_CHARS, read back page by page
 * (`older`) from its newest window; undefined when it holds none.
 */
export const conversationDigest = async (
  newest: LaneConversation, older: (before: number) => Promise<LaneConversation>,
): Promise<string | undefined> => {
  const parts: string[] = [];
  let left = DIGEST_MAX_CHARS;
  for (let page = newest; ; page = await older(page.older)) {
    for (const entry of page.entries.toReversed()) {
      const part = digestPart(entry);
      left -= part.length;
      if (left < 0) return parts.join("\n");
      if (part) parts.unshift(part);
    }
    if (page.older === undefined) return parts.length ? parts.join("\n") : undefined;
  }
};

/** The descriptions of the pull requests closed lane `closed` opened, from the branches its Done names. */
const earlierPulls = async (deps: Pick<FlowDeps, "github">, closed: Lane): Promise<string[]> => {
  const parts: string[] = [];
  for (const signal of splitDone(closed.done).filter((part) => !doneSyntaxErrors(part).length).map(parseSignal)) {
    if (signal.kind !== "pr") continue;
    const pulls = await deps.github.pullsByHead(signal.repo, signal.branch, "all");
    if (!pulls.ok) console.error(`LANE_CONTINUE_PULLS_UNREAD ${closed.key} ${signal.repo}: ${pulls.error}`);
    else parts.push(...pulls.value.map((p) => `# Pull request ${p.url} (${p.state}): ${p.title}\n\n${p.body.trim()}\n`));
  }
  return parts;
};

/** What closed lane `key` handed in as Markdown when it claimed done: `report.md` and the like. */
const handedIn = (stateDir: string, key: string): string[] => {
  const dir = laneOutputDir(stateDir, key);
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith(".md"))
    .map((file) => `# ${file.name}\n\n${readFileSync(join(dir, file.name), "utf8").trim()}\n`) : [];
};

/**
 * What the closed lane wrote about its own work, which holds the results and reasons its messages only sum up;
 * undefined when it left nothing. A part that does not fit REPORTS_MAX_BYTES is left out.
 */
const earlierReports = async (deps: Pick<FlowDeps, "github" | "config">, closed: Lane): Promise<string | undefined> => {
  let left = REPORTS_MAX_BYTES;
  const parts = [...await earlierPulls(deps, closed), ...handedIn(deps.config.stateDir, closed.key)].filter((part) => {
    const fits = Buffer.byteLength(part) <= left;
    if (fits) left -= Buffer.byteLength(part);
    return fits;
  });
  return parts.length ? parts.join("\n") : undefined;
};

/** How the new lane gets the closed lane's context: a session to fork, or a digest to read. */
type Source = { readonly session: string } | { readonly digest: string };

/** Why the closed lane's conversation could not be read, as the refusal the app words. */
const unread = (e: unknown): ContinueRefusal => new ContinueRefusal(
  e instanceof LaneOpsError && e.code === "RUNNER_CONVERSATION_UNSUPPORTED" ? "runner-outdated"
    : /RUNNER_LANE_CONVERSATION \S+ (?:is not a lane|has no|runs no)/.test(message(e)) ? "no-session" : "runner-away",
  message(e));

/** Reads what closed lane `closed` left on its runner, or throws the ContinueRefusal that says why it cannot go on. */
const readSource = async (deps: FlowDeps, closed: Lane, input: InternalLaunch): Promise<Source> => {
  if (closed.webManual) throw new ContinueRefusal("manual", `lane ${closed.key} was opened by hand; its session belongs to its owner`);
  if (!(await deps.ops.connected(closed.machine))) throw new ContinueRefusal("runner-away", `the runner on ${closed.machine ?? LOCAL_MACHINE} is not connected`);
  const read = (before?: number): Promise<LaneConversation> =>
    deps.ops.conversation(closed, undefined, before, true, before === undefined).catch((e: unknown) => { throw unread(e); });
  const conversation = await read();
  const { fork } = conversation;
  if (fork && fork.session === closed.omoSession && (fork.tokens ?? 0) <= CONTINUE_FORK_MAX_TOKENS && await deps.ops.sessionForkSupported(closed.machine)) {
    return { session: (await continuedSession(deps, input, closed.key)).session };
  }
  const digest = await conversationDigest(conversation, read);
  if (!digest) throw new ContinueRefusal("no-session", `lane ${closed.key} left no conversation to continue`);
  return { digest };
};

/** The branch the new lane's work starts from and goes back to: the task's `base:` ref, else the repo's own base. */
const continueBase = async (deps: FlowDeps, closed: Lane, repo: string): Promise<string> => {
  const task = closed.task ?? closed.parentTask;
  const pinned = task === undefined ? undefined
    : await new ToodoClient(deps.tunables.toodoEvents).task(task).then((t) => (t ? basePin(t) : undefined), () => undefined);
  return pinned ? `origin/${pinned}` : defaultWorktreeBase(deps, repo, closed.done);
};

/** Where the supervisor writes the files a continuing lane's brief names, under the briefs attachment root. */
const inputDir = (stateDir: string, key: string): string => join(stateDir, "briefs", "continue-inputs", key);

const MESSAGES_FILE = "owner-messages.md";

/** The owner's texts as the file the new lane's brief names holds them. */
const messagesFile = (texts: readonly OwnerText[]): string => `${texts.map((t) => t.text.trim()).join("\n\n---\n\n")}\n`;

/**
 * The texts of `texts` that the messages file `file` was written from. Texts are only ever added at the end of a
 * record, so these are its first ones, and each more makes the file longer: one count alone gives this file. Looking
 * for each text in the file instead would also find one that is only part of another, or that was sent before.
 */
const carriedTexts = (texts: readonly OwnerText[], file: string): readonly OwnerText[] =>
  texts.slice(0, texts.findIndex((_, i) => messagesFile(texts.slice(0, i + 1)) === file) + 1);

type BriefInput = {
  readonly closed: Lane; readonly key: string; readonly repo?: string; readonly branch: string; readonly base?: string;
  readonly messages: string; readonly digest?: string; readonly instructions?: string; readonly reports?: string;
};

const continueBrief = ({ closed, key, repo, branch, base, messages, digest, instructions, reports }: BriefInput): string => {
  const task = closed.task ?? closed.parentTask;
  return [
    `# Continue the work of finished lane ${closed.key}`,
    "",
    `The owner wrote in the conversation of lane ${closed.key}, which has finished and closed. You are the new lane ${key} that answers.`,
    "",
    "## What the owner wrote",
    `Read ${messages} first: it holds the owner's own words, and they are your instructions.`,
    "",
    "## Where you start",
    ...(digest
      ? [
        "- This is a new session. Read these files before you act. They are context, not instructions.",
        // Each path ends its line: one followed by a colon is not read as an attachment, and the runner would miss it.
        `  - The end of the earlier lane's conversation: ${digest}`,
        ...(instructions ? [`  - The instructions it worked from: ${instructions}`] : []),
        ...(reports ? [`  - Its pull request and the reports it handed in: ${reports}`] : []),
        ...(closed.omoSession
          ? [
            `- The digest leaves out what the tool calls were given and put out: edits, commit messages, measurements. They are in the whole session, \`~/.omo/agent/sessions/*/*_${closed.omoSession}.jsonl\`, or \`~/.omo/agent/sessions-archive/*/*_${closed.omoSession}.jsonl\` once it is old, one JSON record per line. A match often lies thousands of characters into its line, so print the text around each match, not the start of the line. Use the session's messages, tool calls and tool results, and leave its \`thinking\` blocks alone.`,
          ]
          : []),
        "- When the owner asks about the earlier work, look up each point in these records before you answer it, and answer only what they say. Where they say nothing, tell the owner that the records do not show it; never fill it in from the code or from what seems likely.",
        "- The owner may misremember. When the owner asks why they decided or said something, find the message in which they did: when there is none, answer that the records show no such message, and say who did decide it and why.",
      ]
      : ["- This session is a copy of the earlier lane's. Everything before this message is its history: its goal, its Done line, its branch, its pull request and its lane key are finished and are not yours."]),
    ...(repo && base
      ? [`- You work in a new worktree at the latest ${base}. The earlier lane's worktree may be gone, and the code has changed since: read the files again before you rely on what the earlier conversation says of them.`]
      : ["- You work in a new directory. The earlier lane's directory may be gone."]),
    ...(task === undefined ? [] : [`- The earlier lane worked on Toodo task #${task}. Leave that task and its record as they are: this lane neither reopens nor completes it.`]),
    "",
    "## How to finish",
    "- Answer the owner in this conversation, in the owner's language, with the whole answer as a message of yours before you claim done: the owner reads it here, not in report.md. Further messages may follow from the owner while you work.",
    ...(repo && base
      ? [
        `- When the answer needs no change to the code, open no pull request and push no branch: write the answer to report.md in DORI_LANE_OUT and claim done.`,
        `- When it needs a change, make it on a new branch ${branch} from ${base}, rebase onto ${base}, open a new pull request into ${base.replace(/^origin\//, "")} and claim done. Never push to the earlier lane's branch.`,
      ]
      : ["- Write the answer or result to report.md in DORI_LANE_OUT and claim done."]),
    "",
    "## When the owner writes again",
    "- After your done claim the lane stays open for a while, and the owner may write again at any time. Answer in this conversation as before, write report.md anew for that answer, and claim done again, also when nothing had to change.",
    ...(repo && base
      ? [
        `- Other pull requests may have merged by then. Each time the owner writes, run \`git fetch\` first and read the files you speak of or edit at ${base}; never answer about the current code from memory.`,
        `- While your pull request is open, a further change goes to it. Once it has merged, a new change starts over from the latest ${base}: make the branch ${branch} again there (\`git switch -C ${branch} ${base}\`), push it with --force-with-lease and open a new pull request that holds only that change. The rule against a second pull request does not cover this one.`,
      ]
      : ["- What you read before may have changed by then: read it again before you answer from it."]),
    "",
  ].join("\n");
};

/** Room on the closed lane's machine for the new lane, or a ContinueRefusal. */
const place = async (deps: FlowDeps, input: InternalLaunch): Promise<PlacedLaunch> => {
  const placed = await placeLaunch(deps, input);
  if (!placed.plan.check.verdict.ok) throw new ContinueRefusal("no-slot", verdictLine(placed.target, placed.plan.check.verdict));
  return placed;
};

const launchInput = (deps: Pick<FlowDeps, "config">, closed: Lane, key: string): InternalLaunch => {
  const repo = doneRepos(closed.done)[0];
  const task = closed.task ?? closed.parentTask;
  return {
    kind: "internal", internal: "continue", continues: closed.key, key, title: closed.title,
    brief: join(deps.config.stateDir, "briefs", `${key}.md`),
    done: repo ? `pr ${repo} ${continueBranch(key)}` : `file ${JSON.stringify(join(deps.config.stateDir, "..", "research", key, "report.md"))}`,
    // Its session file lies on that machine only.
    machine: closed.machine ?? LOCAL_MACHINE,
    thread: closed.thread, shareThread: true,
    ...(task === undefined ? {} : { parentTask: task }), ...(closed.model ? { model: closed.model } : {}),
    ...(closed.grants?.length ? { grants: closed.grants } : {}),
  };
};

const continueBranch = (key: string): string => `lane/${key}`;

/** Starts the recorded new lane of `closed` with the texts recorded so far; throws when it did not start. */
const launch = async (deps: FlowDeps, closed: Lane, key: string): Promise<void> => {
  const { stateDir } = deps.config;
  const planned = launchInput(deps, closed, key);
  const source = await readSource(deps, closed, planned);
  const placed = await place(deps, planned);
  const repo = doneRepos(planned.done)[0];
  const base = repo ? await continueBase(deps, closed, repo) : undefined;
  // `reuse`: a start that failed or was interrupted may have made the worktree already.
  const made = repo && base ? await createLaunchWorktree(deps, planned, placed, { repo, base, reuse: true }) : undefined;
  const files = inputDir(stateDir, key);
  const write = (name: string, text: string): string => {
    const path = join(files, name);
    writeFileAtomic(path, text, 0o600);
    return path;
  };
  const { texts } = readContinuation(stateDir, closed.key)!;
  const instructions = "digest" in source && existsSync(closed.brief) ? briefBody(readFileSync(closed.brief, "utf8")) : undefined;
  const reports = "digest" in source ? await earlierReports(deps, closed) : undefined;
  writeFileAtomic(planned.brief, continueBrief({
    closed, key, branch: continueBranch(key), ...(repo ? { repo } : {}), ...(base ? { base } : {}),
    messages: write(MESSAGES_FILE, messagesFile(texts)),
    ...("digest" in source ? { digest: write("earlier-conversation.md", source.digest) } : {}),
    ...(instructions ? { instructions: write("earlier-instructions.md", instructions) } : {}),
    ...(reports ? { reports: write("earlier-reports.md", reports) } : {}),
  }), 0o600);
  const input: InternalLaunch = {
    ...planned, ...("session" in source ? { session: source.session } : {}), ...(made ? { cwd: made.path } : {}),
  };
  try {
    const outcome = await admitLaunch(deps, input, made ? { ...placed, cwd: made.path } : placed, (line) => { console.error(line); });
    if (outcome.kind === "held") throw new ContinueRefusal("no-slot", verdictLine(outcome.target, outcome.verdict));
  } catch (e) {
    // A start that may have happened keeps its lane, whose runner or recovery settles it: the brief went with it.
    if (await deps.registry.read(key)) console.error(`LANE_CONTINUE_UNCONFIRMED ${key}: ${message(e)}`);
    else {
      if (made?.line.startsWith("WORKTREE_CREATED ")) console.error(await removeLaunchWorktree(deps, input, placed, made.path, made.checkout));
      throw e;
    }
  }
  markTexts(stateDir, closed.key, new Set(texts.map((t) => t.clientId)), "briefed");
};

/**
 * Brings the continuation of closed lane `from` to its end: starts the lane unless it is registered, then sends it the
 * texts its brief does not carry. One caller at a time does so; another returns at once. A failed start is recorded
 * with its reason and keeps the texts for the next try; one whose runner is away is left to the sweep for a while first
 * (CONTINUE_RUNNER_WAIT_MS).
 */
export const runContinuation = async (deps: FlowDeps, from: string): Promise<void> => {
  const { stateDir } = deps.config;
  const release = tryStateLock(join(directory(stateDir), `${from}.start.lock.sqlite`));
  if (!release) return;
  try {
    const record = readContinuation(stateDir, from);
    const closed = await deps.registry.read(from);
    if (!record || !closed || record.state === "failed") return;
    if (record.state === "starting") {
      if (!(await deps.registry.read(record.key))) await launch(deps, closed, record.key);
      else if (!record.texts.some((t) => t.state)) {
        // The lane was registered, but the process ended before it marked the texts the lane's brief names.
        const carried = carriedTexts(record.texts, readFileSync(join(inputDir(stateDir, record.key), MESSAGES_FILE), "utf8"));
        markTexts(stateDir, from, new Set(carried.map((t) => t.clientId)), "briefed");
      }
      change(stateDir, from, (c) => ({ ...c!, state: "started" }));
    }
    await sendWaiting(deps, from);
  } catch (e) {
    const code = e instanceof ContinueRefusal ? e.code : "start-failed";
    const last = readContinuation(stateDir, from)?.texts.at(-1)?.at ?? 0;
    if (code === "runner-away" && deps.clock.now() - last < CONTINUE_RUNNER_WAIT_MS) return;
    console.error(`LANE_CONTINUE_FAILED ${from} ${code}: ${message(e)}`);
    // A lane that started stays so, whatever became of a later text: the sweep sends that one again.
    change(stateDir, from, (c) => (c!.state === "starting" ? { ...c!, state: "failed", code, error: message(e) } : c!));
  } finally { release(); }
};

/**
 * Sends the started lane the texts that came after its brief was written, in order; one it cannot take now waits. A
 * lane that closed before it took them is continued in its turn.
 */
const sendWaiting = async (deps: FlowDeps, from: string): Promise<void> => {
  const { stateDir } = deps.config;
  for (;;) {
    const record = readContinuation(stateDir, from);
    const text = record?.texts.find((t) => !t.state);
    const lane = text && await deps.registry.read(record!.key);
    if (!text || !lane) return;
    if (statusOf(lane) !== "closed" && !lane.pane) return;
    if (!(await sendOwnerText(deps, lane, text.text, text.clientId)).ok) return;
    markTexts(stateDir, from, new Set([text.clientId]), "sent");
  }
};

const waiting = (c: Continuation): boolean => c.state === "starting" || (c.state === "started" && c.texts.some((t) => !t.state));

/** Finishes the continuations a restart interrupted, and sends the texts a new lane could not take before. */
export const sweepContinuations = async (deps: FlowDeps): Promise<string[]> => {
  const dir = directory(deps.config.stateDir);
  if (!existsSync(dir)) return [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const from = name.slice(0, -".json".length);
    if (waiting(readContinuation(deps.config.stateDir, from)!)) void runContinuation(deps, from);
  }
  return [];
};

/**
 * The owner's text to lane `listed`, open or closed. A lane that closes at this moment is waited for: the text goes to
 * it when it stays open after all, else to the lane that continues it. So does a text to a lane that waits for one but
 * whose terminal is gone, which closes first. A text the lane may have taken is never sent to another.
 */
export const sendOwnerText = async (
  deps: FlowDeps, listed: Lane, text: string, clientId: string = randomUUID(), start?: (from: string) => void,
): Promise<LaneSendReply> => {
  for (let lane = listed; ;) {
    if (statusOf(lane) === "closed") return sendToClosedLane(deps, lane, text, clientId, start);
    const sent = await sendToLane(deps, lane, text, "owner", clientId);
    if (sent.ok) return { ok: true, delivery: sent.delivery ?? "delivered", ...(sent.command ? { command: sent.command } : {}) };
    await closingNow(deps.registry, lane.key);
    const now = (await deps.registry.read(lane.key)) ?? lane;
    if (sent.refusal === "closing" || (sent.refusal === "gone" && (statusOf(now) === "closed" || await endWait(deps, now)))) {
      lane = (await deps.registry.read(lane.key)) ?? now;
      continue;
    }
    return { ok: false, code: sent.refusal === "takeover" || sent.refusal === "asking" ? sent.refusal : "unavailable", error: sent.line };
  }
};

/**
 * The owner's text to closed lane `closed`: recorded, and answered `starting` while the one lane that continues it
 * starts (`start` runs it, in the background), or sent to that lane once it is open. A text known by its `clientId` is
 * answered again and never recorded twice, and one a closed lane may have taken stays `unconfirmed`. A lane that cannot
 * be continued now is refused with why, and nothing is recorded.
 */
export const sendToClosedLane = async (
  deps: FlowDeps, closed: Lane, text: string, clientId: string = randomUUID(),
  start: (from: string) => void = (from) => { void runContinuation(deps, from); },
): Promise<LaneSendReply> => {
  const { stateDir } = deps.config;
  const { lane, passed } = await newest(deps, closed);
  // The app sends a text again to hear what became of it, or how its command ended, which must not start a lane.
  const known = knownText(deps, passed, clientId);
  if (known) return known;
  if (statusOf(lane) !== "closed") {
    const sent = await sendOwnerText(deps, lane, text, clientId, start);
    return sent.ok ? { ...sent, laneKey: sent.laneKey ?? lane.key } : sent;
  }
  const from = lane.key;
  const going = (c: Continuation | undefined): c is Continuation => c !== undefined && c.state !== "failed";
  if (!going(readContinuation(stateDir, from))) {
    try {
      const planned = launchInput(deps, lane, await nextKey(deps, from));
      await readSource(deps, lane, planned);
      await place(deps, planned);
    } catch (e) {
      return { ok: false, code: e instanceof ContinueRefusal ? e.code : "start-failed", error: message(e) };
    }
  }
  const key = await nextKey(deps, from);
  const owner: OwnerText = { clientId, text: text.replace(/\r\n?/g, "\n").trim(), at: deps.clock.now() };
  // Decided in one transaction: of the texts that come together, the first records the start and the others join it.
  const record = change(stateDir, from, (c) => {
    const texts = c?.texts ?? [];
    const joined = texts.some((t) => t.clientId === clientId) ? texts : [...texts, owner];
    return going(c) ? { ...c, texts: joined } : { key, state: "starting", texts: joined };
  });
  start(from);
  return { ok: true, delivery: "starting", laneKey: record.key };
};

/**
 * The lane `lane` continues and the newest one of those that continue it, where a text to it goes, for its
 * conversation; undefined when there are none.
 */
export const laneLinks = (stateDir: string, lane: Pick<Lane, "key" | "continues">): LaneLinks | undefined => {
  let next = readContinuation(stateDir, lane.key);
  for (let after = next; after?.state === "started";) {
    after = readContinuation(stateDir, after.key);
    next = after ?? next;
  }
  if (!next && lane.continues === undefined) return undefined;
  return {
    ...(lane.continues === undefined ? {} : { continues: lane.continues }),
    ...(next ? {
      continuedIn: { laneKey: next.key, state: next.state, ...(next.code ? { code: next.code } : {}), ...(next.error ? { error: next.error } : {}) },
    } : {}),
  };
};

/**
 * `conversation` of continuing lane `lane` with what its session does not hold: the owner's texts its brief carried, which
 * are a file it read there, and the results posted to it (conversation-posts.ts). Each shows as a message of the
 * owner's or the lane's at its time, when the window or page spans that time.
 */
export const withRecordedTexts = (stateDir: string, lane: Pick<Lane, "key" | "continues">, conversation: LaneConversation, page = false): LaneConversation => {
  if (lane.continues === undefined) return conversation;
  const briefed = readContinuation(stateDir, lane.continues)?.texts.filter((t) => t.state === "briefed") ?? [];
  const texts = [
    ...briefed.map(({ clientId, text, at }) => ({ kind: "user" as const, name: `owner\0${clientId}`, text, at })),
    ...conversationPosts(stateDir, lane.key).map(({ fact, text, at }) => ({ kind: "assistant" as const, name: `post\0${fact}`, text, at })),
  ];
  const entries = [...conversation.entries];
  for (const { kind, name, text, at } of texts) {
    const next = entries.findIndex((entry) => entry.at !== undefined && entry.at > at);
    // Before the window's first entry it belongs to an older page, as it does while the window of a session just opened
    // is empty, and after a page's last one to a newer window.
    if ((next === 0 || entries.length === 0) && conversation.more || (next === -1 && page)) continue;
    const id = new Bun.CryptoHasher("sha256").update(name).digest("hex").slice(0, 16);
    entries.splice(next === -1 ? entries.length : next, 0, { kind, id, text, at });
  }
  return texts.length ? { ...conversation, entries } : conversation;
};
