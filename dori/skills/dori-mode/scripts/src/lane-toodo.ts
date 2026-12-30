import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { depSatisfied } from "./autopilot.ts";
import type { OwnerDecision } from "./decision-store.ts";
import { fileSecretKind } from "./redact.ts";
import type { FlowDeps } from "./done-flow.ts";
import { isRecord } from "./guards.ts";
import { installedLaneFile, installedLaneFiles, LANE_SUMMARY_NAME, laneOutputDir, validateLaneOutput } from "./lane-files.ts";
import type { LaneFile } from "./runner/protocol.ts";
import { interviewRestNotes } from "./runner/decision-doc.ts";
import { TOODO_FILES_MAX, toodoChat, toodoErrorText, toodoRef } from "./messenger/toodo-chat.ts";
import { type ClaimedPull, claimVersion, type Lane, type LaneStatus, statusOf } from "./registry.ts";
import { type ToodoClient, type ToodoFile, ToodoMcp, ToodoWriter, toAttachment } from "./toodo-client.ts";
import { recordReported } from "./lane-outcomes.ts";
import {
  banmalEndings, type CheckContext, checkOwnerPost, type FollowUp, isResultStage, type OwnerPost, parseLaneFollowUps, parseLaneSummary, type PostState, type PostSummary, postStatusText, type Problem,
  problemText, renderOwnerPost, type StatusKind,
} from "./owner-post.ts";
import { addConversationPost, postsInConversation } from "./conversation-posts.ts";
import { digestOf, type OwnerPostRecord, readOwnerPost, unreceipted, writeOwnerPost } from "./owner-post-store.ts";
import type { AppendOutcome } from "./task-finish.ts";

/*
 * A lane on the Toodo chat: every lane works on one task, and its output goes to that task's thread. Toodo failures never
 * fail a launch: they come back as one line.
 */

type LaneToodoDeps = Pick<FlowDeps, "tunables">;


export const pullRequestRef = (repo: string, number: number): string =>
  `pr:https://github.com/${repo.toLowerCase()}/pull/${number}`;

/** Names one run of `lane` in Toodo: a relaunch is another run. An adopted lane has no file run and counts as one. */
export const laneRunId = (lane: Pick<Lane, "key" | "fileRun">): string =>
  `lane:${lane.key}${lane.fileRun ? `:${lane.fileRun.id}` : ""}`;

/**
 * Starts the task of a freshly launched or adopted task lane with the `lane:<key>` ref (nothing is written when it
 * already is) and finds or opens its thread. Only a task lane calls it: an internal lane serves another lane's task and
 * never starts one, and no lane gets a task made for it. Returns the note line for the launch output.
 */
export const startLaneTask = async (deps: LaneToodoDeps, lane: Lane, task: number): Promise<string> => {
  try {
    await new ToodoWriter(deps.tunables.toodoWriter).startTask(task, { reason: `Lane ${lane.key}`, refs: [`lane:${lane.key}`] });
    const place = await toodoChat(deps.tunables.toodoWriter).taskThread(task, lane.title);
    return `LANE_TASK_LINKED ${lane.key} #${task} ${toodoRef(place)}`;
  } catch (e) {
    return `LANE_TASK_LINK_FAILED ${lane.key}: ${toodoErrorText(e)}`;
  }
};

/** The ToodoWriter writes that record a lane's status on its task (FlowDeps.laneTaskWriter). */
export type LaneTaskWriter = Pick<ToodoWriter, "review" | "pause" | "resume" | "backToInProgress" | "addProgressNote">;

/** A lane status change its task records, committed to the registry already. */
type LaneTransition =
  | { readonly kind: "done-claimed"; readonly pulls: readonly ClaimedPull[] }
  | { readonly kind: "paused"; readonly note: string }
  | { readonly kind: "resumed" }
  | { readonly kind: "not-done"; readonly reasons: readonly string[] };

/**
 * Records a committed lane status change on the lane's Toodo task: a done claim puts it in review with a `pr:<url>` ref
 * per claimed PR and `lane:<key>`, a pause pauses it with the pause note as reason, a resume resumes it, and an objection
 * moves it back to in progress. Skipped for a lane with no task. A Toodo failure never fails the lane's operation: it is
 * logged as one TOODO_TASK_STATUS_FAILED line.
 */
export const recordLaneTransition = async (
  deps: Pick<FlowDeps, "tunables" | "laneTaskWriter">, lane: Lane, transition: LaneTransition,
): Promise<void> => {
  const task = lane.task;
  if (task === undefined) return;
  const writer = deps.laneTaskWriter ?? new ToodoWriter(deps.tunables.toodoWriter);
  try {
    switch (transition.kind) {
      case "done-claimed":
        await writer.review(task, [...transition.pulls.map((p) => pullRequestRef(p.repo, p.number)), `lane:${lane.key}`]);
        return;
      case "paused":
        await writer.pause(task, transition.note.trim() || `Lane ${lane.key} paused`);
        return;
      case "resumed":
        await writer.resume(task, `Lane ${lane.key} resumed`);
        return;
      case "not-done":
        await writer.backToInProgress(task, `Lane ${lane.key} not done: ${transition.reasons.join("; ")}`);
        return;
      default: {
        const unreachable: never = transition;
        throw new Error(`unknown lane transition ${JSON.stringify(unreachable)}`);
      }
    }
  } catch (e) {
    console.error(`TOODO_TASK_STATUS_FAILED ${lane.key} ${transition.kind}: ${toodoErrorText(e)}`);
  }
};

/** The lane statuses of a lane at work: not paused by dori and with no done claim pending (`not-done` is a lane back at work after an objection). */
const LIVE_LANE_STATUSES: ReadonlySet<LaneStatus> = new Set(["working", "not-done"]);

/** The reason toodo-server records when it pauses an in-progress task that gains an unfinished prerequisite (task-dependencies.ts). */
const DEPENDENCY_PAUSE = "Waiting on ";

/** Whether `task` is planned, was started, its latest move is toodo-server's dependency pause, and every prerequisite is done. */
const dependencyPauseCleared = async (reader: Pick<ToodoClient, "taskMoves" | "tasksByIds">, task: number): Promise<boolean> => {
  const moves = await reader.taskMoves(task);
  if (!moves || moves.task.status !== "planned" || moves.startedAt === null) return false;
  if (moves.latest?.status !== "planned" || !moves.latest.reason?.startsWith(DEPENDENCY_PAUSE)) return false;
  const deps = await reader.tasksByIds(moves.task.dependsOn);
  return moves.task.dependsOn.every((id) => deps.some((d) => d.id === id && depSatisfied(d)));
};

/**
 * Resumes the task of every live lane (LIVE_LANE_STATUSES) that toodo-server paused for a newly added prerequisite once
 * every prerequisite is done (merged, completed, or not adopted): the task is planned, was started, and its latest move
 * is that `Waiting on ` pause, so a manual pause or a dori lane pause is never undone. A resume is one LANE_TASK_RESUMED line;
 * a lane whose task cannot be read or resumed is one TOODO_TASK_STATUS_FAILED line, never thrown. A task left as it is
 * logs nothing.
 */
export const resumeWaitingLaneTasks = async (
  lanes: readonly Lane[], reader: Pick<ToodoClient, "taskMoves" | "tasksByIds">, writer: Pick<ToodoWriter, "resume">,
  log: (line: string) => void = (line) => { console.error(line); },
): Promise<void> => {
  for (const lane of lanes) {
    const task = lane.task;
    if (task === undefined || !LIVE_LANE_STATUSES.has(statusOf(lane))) continue;
    try {
      if (!await dependencyPauseCleared(reader, task)) continue;
      await writer.resume(task, `Lane ${lane.key} is running and its prerequisites are done; resumed after a dependency pause`);
      log(`LANE_TASK_RESUMED ${lane.key} #${task}`);
    } catch (e) {
      log(`TOODO_TASK_STATUS_FAILED ${lane.key} resume-ready: ${toodoErrorText(e)}`);
    }
  }
};

/**
 * Records a routed milestone report as a kind "progress" note on the lane's Toodo task (idempotent by exact text). A
 * decision interview's summary (runner/decision-doc.ts) also records a kind "decision" note for each item the owner's
 * "나머지는 추천대로" closed without a card of its own. Skipped for a lane with no task or an empty text. A Toodo failure is
 * logged as one TOODO_TASK_NOTE_FAILED line, never thrown.
 */
export const recordLaneMilestone = async (deps: Pick<FlowDeps, "tunables" | "laneTaskWriter">, lane: Lane, text: string): Promise<void> => {
  if (lane.task === undefined || !text.trim()) return;
  const writer = deps.laneTaskWriter ?? new ToodoWriter(deps.tunables.toodoWriter);
  for (const [note, kind] of [[text, "progress"] as const, ...interviewRestNotes(text).map((n) => [n, "decision"] as const)]) {
    try {
      await writer.addProgressNote(lane.task, note, kind);
    } catch (e) {
      console.error(`TOODO_TASK_NOTE_FAILED ${lane.key} milestone${kind === "decision" ? " interview decision" : ""}: ${toodoErrorText(e)}`);
    }
  }
};

/** The report kinds of a lane whose status line is a fixed text (owner-post.ts kindStatusText). */
export type LaneStatusKind = StatusKind;

/** Lane states in which a result post's status stands against later report rows of the same claim. */
const SETTLING: ReadonlySet<string> = new Set(["done-claimed", "verified-done", "closed"]);

/**
 * Sets lane `lane`'s public status (registry `publicStatus`) to `text` and writes it as its task thread's status line,
 * with the lane key as source and a version that only grows (max of the last + 1 and now). A report row's status
 * (`kind` its report kind) never replaces a result post's status while the lane is settling the same claim. A result
 * status keeps `state`, the stage and checks of its post, for readers that word it in their own language. Returns
 * false when nothing was set. The status line is written only on a server that advertises it; its failure throws.
 */
export const setPublicStatus = async (
  deps: Pick<FlowDeps, "tunables" | "registry" | "clock">, lane: Lane, text: string,
  source: string | { readonly kind: LaneStatusKind; readonly blockedEventId?: string; readonly resumeVersion?: number },
  claimAt?: string | null,
  state?: NonNullable<Lane["publicStatus"]>["state"],
): Promise<boolean> => {
  const kind = typeof source === "string" ? source : source.kind;
  let version = 0;
  const stored = await deps.registry.update(lane.key, (current) => {
    if (!current) return undefined;
    const held = current.publicStatus;
    // A result post, another blocker or a pause can land between the activity snapshot and this lock.
    if (typeof source !== "string" && source.resumeVersion !== undefined &&
      (statusOf(current) !== "working" || held?.kind !== "blocked" || held.version !== source.resumeVersion)) return undefined;
    if (kind !== "result" && held?.kind === "result" && SETTLING.has(statusOf(current)) && (held.claimAt ?? null) === claimVersion(current.claim)) return undefined;
    const now = deps.clock.now();
    version = Math.max((held?.version ?? 0) + 1, now);
    const result = kind === "result" ? { claimAt: claimAt ?? null, ...(state ? { state } : {}) } : {};
    const blocker = typeof source !== "string" && source.blockedEventId ? { blockedEventId: source.blockedEventId } : {};
    return { ...current, publicStatus: { text, kind, at: now, version, ...result, ...blocker } };
  });
  if (!stored || stored.publicStatus?.version !== version || lane.task === undefined) return Boolean(stored && stored.publicStatus?.version === version);
  const chat = toodoChat(deps.tunables.toodoWriter);
  if (!(await chat.capabilities()).statusLine) return true;
  const thread = await chat.taskThread(lane.task, lane.title);
  await chat.statusLine(thread.id, text, lane.key, version);
  return true;
};

/** A post the contract refused: nothing was posted. `problems` say what to fix. */
export class OwnerPostRefused extends Error {
  constructor(readonly problems: readonly Problem[], message: string) { super(message); }
}

/** What became of a post's report receipt: written now, written by an earlier run, none for its stage, or none because the claim changed. */
export type ReceiptStatus = "written" | "already-written" | "not-applicable" | "superseded";

/** How a publication ended: posted (or the server replayed the same post) with its stage and receipt, a duplicate of a fact already posted, or not posted because the server cannot dedupe a supervisor post. */
export type Published =
  | { readonly kind: "posted"; readonly message: string; readonly target: string; readonly replayed: boolean; readonly stage: PostState["stage"]; readonly receipt: ReceiptStatus }
  | { readonly kind: "duplicate"; readonly existing?: number }
  | { readonly kind: "unkeyed" };

type PublishOptions = {
  /** What makes this fact one fact (claim time, merge commits, ...): part of its effect key. */
  readonly anchor: string;
  /** Review files attached to the post (uploaded once, kept for retries). */
  readonly files?: readonly ToodoFile[];
  /** `required`: a server without effect keys gets nothing (the supervisor's own posts); `preferred`: post unkeyed (a person's one command). */
  readonly keyed: "required" | "preferred";
  /** The commits the post's lane names, refused in its text. */
  readonly shas?: readonly string[];
  /** The receipt's note. */
  readonly note?: string;
};

const KEY_MAX = 200;

/** The effect key of one public fact: its thread, lane, state and anchor (a long one ends in a hash). */
export const ownerPostKey = (thread: number, lane: string, state: PostState, anchor: string): string => {
  const key = `owner-post:${thread}:${lane}:${state.stage}:${state.checks ?? "-"}:${state.task}:${anchor}`;
  return key.length <= KEY_MAX ? key : `${key.slice(0, KEY_MAX - 33)}:${digestOf(key).slice(0, 32)}`;
};

/**
 * The message already posted under a keyed post's effect key with other content, when `e` is the server's refusal for
 * it (server/src/storage/errors.ts chat_effect_conflict); undefined for any other failure.
 */
export const conflictingPost = (e: unknown): number | undefined => {
  const conflict = /already posted chat message (\d+) with other content/.exec(toodoErrorText(e));
  return conflict ? Number(conflict[1]) : undefined;
};

const upload = async (chat: ReturnType<typeof toodoChat>, lane: Lane, files: readonly ToodoFile[]): Promise<number[]> => {
  const ids: number[] = [];
  for (const file of files.slice(0, TOODO_FILES_MAX)) {
    const secret = fileSecretKind(file);
    if (secret) {
      console.error(`TOODO_FILE_SECRET_SKIPPED ${lane.key} ${file.name}: it holds ${secret === "stored" ? "a value from the secret store" : "a credential"}; not attached`);
      continue;
    }
    try { ids.push((await chat.upload(file)).id); } catch (e) { console.error(`TOODO_CHAT_UPLOAD_FAILED ${lane.key} ${file.name}: ${toodoErrorText(e)}`); }
  }
  return ids;
};

/**
 * Writes the report receipt of a posted result once, only for the claim it answered: a lane whose claim changed since
 * gets none (`superseded`, logged), so the later claim stays owed. The record is saved either way.
 */
const settleReceipt = async (deps: Pick<FlowDeps, "config" | "registry" | "clock">, record: OwnerPostRecord, note?: string): Promise<ReceiptStatus> => {
  const posted = record.posted;
  if (!posted?.result) return "not-applicable";
  if (posted.receipt !== false) return posted.receipt === true ? "already-written" : "superseded";
  const lane = await deps.registry.read(record.lane);
  const current = claimVersion(lane?.claim);
  let receipt: true | "superseded" = true;
  if (current === posted.claimAt) {
    recordReported(deps.config.stateDir, record.lane, deps.clock.now(), note, { message: `toodo:${posted.id}`, target: posted.target }, posted.claimAt ?? undefined);
  } else {
    receipt = "superseded";
    console.error(`OWNER_POST_RECEIPT_SUPERSEDED ${record.lane} toodo:${posted.id}: posted for an earlier claim; the current claim is still unreported`);
  }
  writeOwnerPost(deps.config.stateDir, { ...record, posted: { ...posted, receipt } });
  return receipt === true ? "written" : receipt;
};

/** Writes the receipts of every result post whose receipt a crash left unwritten (the supervisor's pass). */
export const settleOwnerPostReceipts = async (deps: Pick<FlowDeps, "config" | "registry" | "clock">): Promise<void> => {
  for (const record of unreceipted(deps.config.stateDir)) {
    try { await settleReceipt(deps, record, "receipt recovered by the supervisor"); } catch (e) {
      console.error(`OWNER_POST_RECEIPT_FAILED ${record.lane}: ${toodoErrorText(e)}`);
    }
  }
};

/**
 * The one way a result or state post about lane `lane` reaches the owner: `post` is checked (owner-post.ts
 * checkOwnerPost; refused with OwnerPostRefused, nothing posted), rendered in the owner's language, and posted into the
 * lane's task thread under the effect key of its fact, so a retry never posts it twice and another text for the same
 * fact is a duplicate, never a second post. A result post writes its report receipt (lane-outcomes.ts) for the claim it
 * answered. Every post sets the lane's public status to its state. A lane that continues a closed one has no task: its
 * post goes to its conversation instead (conversation-posts.ts), without files or a public status.
 */
export const publishOwnerPost = async (
  deps: Pick<FlowDeps, "config" | "tunables" | "registry" | "clock">, lane: Lane, post: OwnerPost, opts: PublishOptions,
): Promise<Published> => {
  if (lane.task === undefined && !postsInConversation(lane)) throw new OwnerPostRefused([], `lane ${lane.key} has no Toodo task: its posts go to its task thread`);
  const problems = checkOwnerPost(post, { laneKeys: [lane.key], shas: opts.shas ?? [], bannedTerms: deps.config.ownerBannedTerms });
  if (problems.length) throw new OwnerPostRefused(problems, problemText(problems));
  const body = renderOwnerPost(post, deps.config.ownerLanguage);
  const informal = banmalEndings(body);
  if (informal.length) console.error(`OWNER_POST_TONE_WARNING ${lane.key} ${informal.join(", ")}: end these sentences in polite speech (…요 or …니다); posted anyway`);
  const fresh = (await deps.registry.read(lane.key)) ?? lane;
  // A claimed-stage post and its effect key describe the claim read when deriving the stage.
  const claimAt = claimVersion(post.state.stage === "claimed" ? lane.claim : fresh.claim);
  const result = isResultStage(post.state.stage);
  if (lane.task === undefined) {
    const { stateDir } = deps.config;
    const at = deps.clock.now();
    const message = `conversation:${lane.key}`;
    const standing = addConversationPost(stateDir, lane.key, { fact: `${post.state.stage}:${opts.anchor}`, text: body, at });
    // Also for a fact posted before: a crash may have left it without its receipt.
    if (result) recordReported(stateDir, lane.key, at, opts.note, { message, target: message }, claimAt ?? undefined);
    if (standing.text !== body) return { kind: "duplicate" };
    return { kind: "posted", message, target: message, replayed: standing.at !== at, stage: post.state.stage, receipt: result ? "written" : "not-applicable" };
  }
  const chat = toodoChat(deps.tunables.toodoWriter);
  const thread = await chat.taskThread(lane.task, lane.title);
  const target = toodoRef(thread);
  const posted = (message: string, destination: string, replayed: boolean, receipt: ReceiptStatus): Published =>
    ({ kind: "posted", message, target: destination, replayed, stage: post.state.stage, receipt });
  const status = async (): Promise<void> => {
    const state = { stage: post.state.stage, ...(post.state.checks ? { checks: post.state.checks } : {}) };
    try { await setPublicStatus(deps, fresh, postStatusText(post.state, deps.config.ownerLanguage), "result", claimAt, state); } catch (e) {
      console.error(`TOODO_STATUS_LINE_FAILED ${lane.key}: ${toodoErrorText(e)}`);
    }
  };
  if (!(await chat.capabilities()).effectKey) {
    if (opts.keyed === "required") return { kind: "unkeyed" };
    const sent = await chat.reply(thread, body, [], await upload(chat, lane, opts.files ?? []));
    if (result) recordReported(deps.config.stateDir, lane.key, deps.clock.now(), opts.note, { message: `toodo:${sent.id}`, target }, claimAt ?? undefined);
    await status();
    return posted(`toodo:${sent.id}`, target, false, result ? "written" : "not-applicable");
  }
  const key = ownerPostKey(thread.id, lane.key, post.state, opts.anchor);
  const stateDir = deps.config.stateDir;
  const digest = digestOf(body);
  let record = readOwnerPost(stateDir, key, lane.key);
  const send = async (pending: NonNullable<OwnerPostRecord["pending"]>): Promise<Published> => {
    try {
      const sent = await chat.reply(thread, pending.body, [], pending.attachments, [], false, undefined, key);
      record = { ...record, pending: undefined, posted: { id: sent.id, digest: pending.digest, target, result, claimAt, receipt: false } };
      writeOwnerPost(stateDir, record);
      const receipt = await settleReceipt(deps, record, opts.note);
      return posted(`toodo:${sent.id}`, target, sent.replayed === true, receipt);
    } catch (e) {
      const existing = conflictingPost(e);
      if (existing === undefined) throw e;
      record = { ...record, pending: undefined, rejected: [...record.rejected, pending.digest], existing };
      writeOwnerPost(stateDir, record);
      return { kind: "duplicate", existing };
    }
  };
  if (record.posted) {
    if (record.posted.digest !== digest) return { kind: "duplicate", existing: record.posted.id };
    const receipt = await settleReceipt(deps, record, opts.note);
    return posted(`toodo:${record.posted.id}`, record.posted.target, true, receipt);
  }
  if (record.rejected.includes(digest)) return { kind: "duplicate", ...(record.existing !== undefined ? { existing: record.existing } : {}) };
  if (record.pending && record.pending.digest !== digest) {
    // The earlier writer's text goes first: this fact's post is the one its key reserved.
    const first = await send(record.pending);
    if (first.kind === "posted") return { kind: "duplicate", existing: Number(first.message.slice("toodo:".length)) };
  }
  const pending = record.pending?.digest === digest ? record.pending : { digest, body, attachments: await upload(chat, lane, opts.files ?? []) };
  record = { ...record, pending };
  writeOwnerPost(stateDir, record);
  const published = await send(pending);
  if (published.kind === "posted") await status();
  return published;
};

/** A review file the owner looks at in the task thread: an image (GIFs included) or a video, by its extension's MIME type. */
const isReviewMedia = (contentType: string): boolean => contentType.startsWith("image/") || contentType.startsWith("video/");

/** The reports a lane writes at the top of DORI_LANE_OUT, whose text its report post carries. */
const REPORT_FILES = new Set(["report.md", "not-adopted.md"]);
export const isReportFile = (path: string): boolean => REPORT_FILES.has(basename(path));

/**
 * The files lane `key` left in DORI_LANE_OUT, as installed on the lead (lane-files.ts laneOutputDir), in path order,
 * that `keep` takes by their path there and media type. Dot files and dot directories never count: dori's receipt
 * (lane-file-contract.ts MARKER) and other hidden files are not outputs.
 */
const outputFiles = (stateDir: string, key: string, keep: (path: string, contentType: string) => boolean): ToodoFile[] => {
  const dir = laneOutputDir(stateDir, key);
  if (!existsSync(dir)) return [];
  const outputs = installedLaneFiles(dir, key) ?? readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()
    .map((path) => ({ path, installed: path }));
  return outputs
    .filter(({ path, installed }) => !path.split(/[\\/]/).some((part) => part.startsWith(".")) && keep(path, Bun.file(join(dir, installed)).type)
      && statSync(join(dir, installed)).isFile())
    .map(({ path, installed }) => ({ name: basename(path), data: new Uint8Array(readFileSync(join(dir, installed))), contentType: Bun.file(join(dir, installed)).type }));
};

/**
 * The review files of lane `key`'s output: its images, GIFs and videos, which the task thread shows as attachments.
 * Nothing else is attached or named there: report.md and not-adopted.md are the report's text already, and any other
 * file (a secret, data, a hand-off for the lead) stays in the lane's research directory.
 */
export const laneOutputFiles = (stateDir: string, key: string): ToodoFile[] =>
  outputFiles(stateDir, key, (_, contentType) => isReviewMedia(contentType));

/** The captures of a lane's question: the uploaded files' ids, and whether some capture could not be attached. */
export type LaneCaptures = { readonly attachments: readonly number[]; readonly missed: boolean };

const IMAGE_EXTENSION = "\\.(?:png|jpe?g|gif|webp)";
const IMAGE_FILE = new RegExp(`${IMAGE_EXTENSION}$`, "i");
const HTTP_URL = /https?:\/\/\S+/gi;
/**
 * An image name or path in prose: it ends at its extension, which a Korean particle may follow with no space between
 * but no further name part (`home.png.bak`). A name with a space in it is read from its last space on.
 */
const IMAGE_NAME = new RegExp(
  `[^\\s\`"'“”‘’<>()\\[\\]{}「」『』《》,;:*|=·、]+?${IMAGE_EXTENSION}(?![A-Za-z0-9_]|[.-][A-Za-z0-9])`, "gi",
);

/** The components of `path` with / or \ between them, compared without case (a lane's output has no two such paths). */
const pathParts = (path: string): string[] =>
  path.normalize("NFC").toLowerCase().split(/[\\/]/).filter((part) => part && part !== ".");

/** The images the items of `form` name in a question, an option or its description, in the order the owner reads them. */
const namedImages = (form: OwnerDecision["form"]): string[] =>
  (form?.items ?? [])
    .flatMap((item) => [item.question, ...item.options.flatMap((option, i) => [option, item.optionDescriptions?.[i] ?? ""])])
    .flatMap((text) => text.replace(HTTP_URL, " ").match(IMAGE_NAME) ?? []);

/**
 * The files of `images` that `name` names: those sharing the most trailing path components with it (at least the base
 * name), and of these the ones nearest the top of DORI_LANE_OUT, so `home.png` is that file before `shots/home.png`.
 * Files that still tie are all taken: the owner sees every candidate instead of one that may be the wrong one.
 */
const imagesNamed = (name: string, images: readonly LaneFile[]): LaneFile[] => {
  const wanted = pathParts(name).reverse();
  const ranked = images.map((file) => {
    const parts = pathParts(file.path).reverse();
    const differs = parts.findIndex((part, i) => part !== wanted[i]);
    return { file, shared: differs < 0 ? parts.length : differs, depth: parts.length };
  }).filter((r) => r.shared > 0);
  const shared = Math.max(...ranked.map((r) => r.shared));
  const closest = ranked.filter((r) => r.shared === shared);
  const depth = Math.min(...closest.map((r) => r.depth));
  return closest.filter((r) => r.depth === depth).map((r) => r.file);
};

/**
 * Uploads the images the form of lane decision `d` names from the running lane's DORI_LANE_OUT, for the form's message.
 * The runner is asked only when an image is named, and nothing is installed on the lead: that is a done claim's
 * (done-claim.ts). `missed` says a capture that should be there was not attached; a named image that is not in
 * DORI_LANE_OUT may be just a file the question is about, so it is only logged. Never throws: a capture problem must
 * not hold back the question.
 */
export const laneQuestionCaptures = async (
  deps: Pick<FlowDeps, "tunables" | "registry" | "ops">, d: Pick<OwnerDecision, "lane" | "form">,
): Promise<LaneCaptures> => {
  const names = namedImages(d.form);
  if (d.lane === undefined || !names.length) return { attachments: [], missed: false };
  try {
    const lane = await deps.registry.read(d.lane);
    // Only a lane with a file run has a DORI_LANE_OUT.
    if (!lane?.fileRun) {
      console.error(`LANE_CAPTURE_NOT_FOUND ${d.lane} ${names.join(", ")}: the lane has no DORI_LANE_OUT; not attached`);
      return { attachments: [], missed: false };
    }
    const snapshot = await deps.ops.files(lane);
    if (!snapshot) throw new Error("the runner has no output snapshot of this lane");
    validateLaneOutput(lane.key, snapshot, lane.fileRun);
    const images = snapshot.tree.files.filter(({ path }) => IMAGE_FILE.test(path) && !path.split("/").some((part) => part.startsWith(".")));
    const picked = new Set<LaneFile>();
    for (const name of names) {
      const found = imagesNamed(name, images);
      if (!found.length) console.error(`LANE_CAPTURE_NOT_FOUND ${lane.key} ${name}: not in DORI_LANE_OUT; not attached`);
      for (const file of found) picked.add(file);
    }
    if (!picked.size) return { attachments: [], missed: false };
    if (picked.size > TOODO_FILES_MAX) console.error(`LANE_CAPTURES_OVER_LIMIT ${lane.key}: ${picked.size} captures named; only the first ${TOODO_FILES_MAX} are attached`);
    const attachments = await upload(toodoChat(deps.tunables.toodoWriter), lane, [...picked].map((file) => ({
      name: basename(file.path), data: new Uint8Array(Buffer.from(file.base64, "base64")), contentType: Bun.file(file.path.toLowerCase()).type,
    })));
    return { attachments, missed: attachments.length < picked.size };
  } catch (e) {
    console.error(`LANE_CAPTURES_FAILED ${d.lane}: ${toodoErrorText(e)}`);
    return { attachments: [], missed: true };
  }
};

/**
 * The summary lane `key` wrote in DORI_LANE_OUT (summary.md, owner-post.ts parseLaneSummary), checked with the lane's
 * key and `ctx` (the commits its PRs name) and in `language`. A file that is missing gives none silently; one that
 * cannot be read or does not pass gives none and logs LANE_SUMMARY_SKIPPED. Never throws.
 */
export const laneSummary = (stateDir: string, key: string, language: string | undefined, ctx: CheckContext = {}): PostSummary | undefined => {
  const text = readLaneSummaryText(stateDir, key, "LANE_SUMMARY_SKIPPED");
  if (text === undefined) return undefined;
  const parsed = parseLaneSummary(text, language, { ...ctx, laneKeys: [key, ...(ctx.laneKeys ?? [])] });
  if ("why" in parsed) {
    console.error(`LANE_SUMMARY_SKIPPED ${key}: ${parsed.why}`);
    return undefined;
  }
  return parsed.summary;
};

/** The text of lane `key`'s summary.md, or undefined when it is missing (silently) or cannot be read (logged as `skipped`). */
const readLaneSummaryText = (stateDir: string, key: string, skipped: string): string | undefined => {
  try {
    const file = installedLaneFile(laneOutputDir(stateDir, key), key, LANE_SUMMARY_NAME);
    if (!existsSync(file)) return undefined;
    return readFileSync(file, "utf8");
  } catch (e) {
    console.error(`${skipped} ${key}: ${LANE_SUMMARY_NAME} could not be read: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
};

/**
 * The follow-up work `lane` suggested in its summary.md (owner-post.ts parseLaneFollowUps), checked like laneSummary; none
 * once a post of the lead's settled them (Lane.followUpsSettled), so nothing is offered to the owner twice.
 * A missing file gives none silently; an unreadable file, and each line dropped, logs LANE_FOLLOW_UPS_SKIPPED. Never throws.
 */
export const laneFollowUps = (
  stateDir: string, lane: Pick<Lane, "key" | "followUpsSettled">, language: string | undefined, ctx: CheckContext = {},
): FollowUp[] => {
  if (lane.followUpsSettled) return [];
  const { key } = lane;
  const text = readLaneSummaryText(stateDir, key, "LANE_FOLLOW_UPS_SKIPPED");
  if (text === undefined) return [];
  const { followUps, dropped } = parseLaneFollowUps(text, language, { ...ctx, laneKeys: [key, ...(ctx.laneKeys ?? [])] });
  for (const why of dropped) console.error(`LANE_FOLLOW_UPS_SKIPPED ${key}: ${why}`);
  return followUps;
};

/**
 * The outputs of lane `key` its task keeps, which open from the task in the app: the review files as attachments and
 * the report itself (report.md, not-adopted.md) as a document. Every other file stays in the lane's research directory,
 * as for the thread.
 */
export const laneTaskFiles = (stateDir: string, key: string): ToodoFile[] =>
  outputFiles(stateDir, key, (path, contentType) => REPORT_FILES.has(path) || isReviewMedia(contentType));

/** The longest document toodo-server stores, in UTF-8 bytes. */
const DOCUMENT_BYTES_MAX = 256 * 1024;

/**
 * Stores the text of each of `reports` as a document of task `task`, named after its file, with the lane's run
 * as source: another lane or run gets its own, and the same text sent again changes nothing. Returns the files that are
 * stored. An older server gets no call and stores none; any other report that is not stored is logged. Never throws.
 */
const putReportDocuments = async (mcp: ToodoMcp, task: number, lane: Lane, reports: readonly ToodoFile[]): Promise<Set<ToodoFile>> => {
  const stored = new Set<ToodoFile>();
  for (const file of reports) {
    const skip = (why: string): void => { console.error(`TOODO_TASK_DOCUMENT_SKIPPED ${lane.key} ${file.name}: ${why}; not stored as a document`); };
    try {
      if (!(await mcp.probeCapabilities()).taskDocuments) return stored;
      const secret = fileSecretKind(file);
      const bytes = file.data.byteLength;
      if (secret) skip(`it holds ${secret === "stored" ? "a value from the secret store" : "a credential"}`);
      else if (bytes > DOCUMENT_BYTES_MAX) skip(`it has ${bytes} bytes, over the limit of ${DOCUMENT_BYTES_MAX}`);
      else {
        await mcp.call("put_task_document", { task_id: task, name: file.name, source: laneRunId(lane), body: reportText(file) });
        stored.add(file);
      }
    } catch (e) {
      console.error(`TOODO_TASK_DOCUMENT_FAILED ${lane.key} ${file.name}: ${toodoErrorText(e)}`);
    }
  }
  return stored;
};

/** The text of report `file`. Throws when it is not UTF-8, which a document would not keep as it is. */
const reportText = (file: ToodoFile): string => new TextDecoder("utf-8", { fatal: true }).decode(file.data);

/** The documents of `lane`'s run that `read`, a get_task answer, lists; an older server lists none. */
const runDocuments = (read: unknown, lane: Lane): Record<string, unknown>[] =>
  (isRecord(read) && Array.isArray(read.documents) ? read.documents : []).filter(isRecord).filter((d) => d.source === laneRunId(lane));

/** The attachments `read`, a get_task answer, lists. */
const taskAttachments = (read: unknown) =>
  (isRecord(read) && Array.isArray(read.attachments) ? read.attachments : []).flatMap((raw) => toAttachment(raw) ?? []);

/** How a task keeps a lane's report: as a document, or as an attachment when it could not be stored as one. */
export type ReportPlace = "document" | "attachment";

/** How `lane`'s task keeps its report (report.md), read back from toodo; undefined when it has none. */
export const taskReportPlace = async (deps: Pick<FlowDeps, "tunables">, lane: Lane): Promise<ReportPlace | undefined> => {
  if (lane.task === undefined) return undefined;
  const read = await new ToodoMcp(deps.tunables.toodoWriter).call("get_task", { id: lane.task });
  if (runDocuments(read, lane).some((d) => d.name === "report.md")) return "document";
  return taskAttachments(read).some((a) => a.name === "report.md") ? "attachment" : undefined;
};

/**
 * Attaches `files` to task `task` of `lane`, except `reports`, those of them that are the lane's reports, which are
 * stored as documents instead (putReportDocuments). A report that could not be stored is attached, unless the task has
 * its document from an earlier call, by name, run and length. A file the task has already, by name and size, is not
 * attached again.
 * A file that holds a secret, or whose upload fails (logged as TOODO_TASK_UPLOAD_FAILED), is left out and returned with
 * why; reading the task or attaching throws.
 */
export const attachTaskFiles = async (
  deps: Pick<FlowDeps, "tunables">, task: number, lane: Lane, files: readonly ToodoFile[],
  reports: readonly ToodoFile[] = files.filter((f) => isReportFile(f.name)),
): Promise<readonly { readonly file: ToodoFile; readonly why: "secret" | "upload" }[]> => {
  const { key } = lane;
  const left: { file: ToodoFile; why: "secret" | "upload" }[] = [];
  const mcp = new ToodoMcp(deps.tunables.toodoWriter);
  const stored = await putReportDocuments(mcp, task, lane, reports);
  const read = await mcp.call("get_task", { id: task });
  const documents = runDocuments(read, lane);
  // The server counts a document's length in code points.
  const hasDocument = (file: ToodoFile): boolean => stored.has(file) || (reports.includes(file)
    && documents.some((d) => d.name === file.name && d.length === [...new TextDecoder().decode(file.data)].length));
  const kept = new Set(taskAttachments(read).map((a) => `${a.size} ${a.name}`));
  const ids: number[] = [];
  for (const file of files.filter((f) => !hasDocument(f) && !kept.has(`${f.data.byteLength} ${f.name}`))) {
    const secret = fileSecretKind(file);
    if (secret) {
      console.error(`TOODO_FILE_SECRET_SKIPPED ${key} ${file.name}: it holds ${secret === "stored" ? "a value from the secret store" : "a credential"}; not attached`);
      left.push({ file, why: "secret" });
      continue;
    }
    try { ids.push((await mcp.uploadAttachment(file)).id); } catch (e) {
      left.push({ file, why: "upload" });
      console.error(`TOODO_TASK_UPLOAD_FAILED ${key} ${file.name}: ${toodoErrorText(e)}`);
    }
  }
  for (let i = 0; i < ids.length; i += TOODO_FILES_MAX) {
    await mcp.call("attach_to_task", { task_id: task, attachments: ids.slice(i, i + TOODO_FILES_MAX) });
  }
  return left;
};

/**
 * Puts lane `lane`'s outputs (laneTaskFiles) on its task (attachTaskFiles), and says how the task keeps its report
 * afterwards (taskReportPlace). A file the task has already is not added again, so a report posted again adds nothing
 * twice. A file whose upload fails is logged as TOODO_TASK_UPLOAD_FAILED and left out; any other failure is logged as
 * TOODO_TASK_ATTACH_FAILED. Never throws.
 */
export const attachLaneOutput = async (deps: Pick<FlowDeps, "config" | "tunables">, lane: Lane): Promise<ReportPlace | undefined> => {
  if (lane.task === undefined) return undefined;
  const files = laneTaskFiles(deps.config.stateDir, lane.key);
  try {
    if (files.length) await attachTaskFiles(deps, lane.task, lane, files);
    return await taskReportPlace(deps, lane);
  } catch (e) {
    console.error(`TOODO_TASK_ATTACH_FAILED ${lane.key}: ${toodoErrorText(e)}`);
    return undefined;
  }
};

/** The name of the task attachment that keeps lane `key`'s last workflow DAG after the lane closes (attachLaneDag). */
export const laneDagAttachmentName = (key: string): string => `lane-dag-${key}.json`;

/**
 * Attaches lane `lane`'s last workflow DAG, as its runner reads it (`ops.dag`, so a remote-runner lane's too), to its
 * task as `lane-dag-<key>.json` (application/json, the DAG's JSON), so the app still shows the graph once the lane is
 * closed and its DAG file is gone. Called by the close before the runner retires the lane's files. Nothing is written
 * for a lane without a task or a DAG with no run and no task; the same file, by name and size, is not attached again,
 * and a re-run's newer DAG is attached beside the older one (the app shows the newest). Any failure is logged as
 * TOODO_LANE_DAG_ATTACH_FAILED. Never throws.
 */
export const attachLaneDag = async (deps: Pick<FlowDeps, "tunables" | "ops">, lane: Lane): Promise<void> => {
  if (lane.task === undefined) return;
  try {
    const dag = await deps.ops.dag(lane);
    if (dag === undefined || (dag.runs.length === 0 && !dag.tasks?.length)) return;
    const file: ToodoFile = { name: laneDagAttachmentName(lane.key), data: new TextEncoder().encode(JSON.stringify(dag)), contentType: "application/json" };
    await attachTaskFiles(deps, lane.task, lane, [file]);
  } catch (e) {
    console.error(`TOODO_LANE_DAG_ATTACH_FAILED ${lane.key}: ${toodoErrorText(e)}`);
  }
};

/**
 * The supervisor's follow-up of lane `lane`'s outcome (task-finish.ts TaskFinisherDeps.append): `post` published as the
 * fact `anchor` names, only on a server that dedupes it. A duplicate of a fact already posted is not posted again.
 */
export const appendOwnerPost = async (
  deps: Pick<FlowDeps, "config" | "tunables" | "registry" | "clock">, lane: Lane, post: OwnerPost, anchor: string,
): Promise<AppendOutcome> => {
  const published = await publishOwnerPost(deps, lane, post, { anchor, keyed: "required", note: "follow-up posted by the supervisor" });
  switch (published.kind) {
    case "posted": return { appended: true, message: published.message };
    case "duplicate": return { appended: false, why: `this fact is already posted${published.existing !== undefined ? ` (toodo:${published.existing})` : ""}` };
    case "unkeyed": return { appended: false, why: "the Toodo server cannot dedupe posts (no effect_key)" };
  }
};
