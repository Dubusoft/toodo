// `POST /api/rpc/<command>`: runs one of the commands of the shared API (`src/lib/api.ts`),
// with their JSON arguments (camelCase keys) and JSON result.

import type * as B from "../../../src/lib/api.ts";
import type { Commands } from "../../../src/lib/api.ts";
import * as backup from "../commands/backup.ts";
import * as chat from "../commands/chat.ts";
import * as completion from "../commands/completion.ts";
import { getDisplayTimeZone, setDisplayTimeZone } from "../commands/display-time-zone.ts";
import { CommandError, commandError, panicked } from "../commands/errors.ts";
import * as review from "../commands/review.ts";
import { getReviewSummary } from "../commands/review-summaries.ts";
import * as snapshots from "../commands/snapshots.ts";
import * as taskAttachments from "../commands/task-attachments.ts";
import { getTaskContext } from "../commands/task-context.ts";
import * as taskDocuments from "../commands/task-documents.ts";
import * as tasks from "../commands/tasks.ts";
import type { Args, Reply } from "../commands/types.ts";
import { appUpdateCheck } from "../commands/updates.ts";
import * as workspaces from "../commands/workspaces.ts";
import { ArgumentError, bool, i64, optional, required, string, struct, u32, vec, type Decoder } from "../mcp/args.ts";
import {
  criterionInput,
  estimate,
  reportFormat,
  reviewPeriodKind,
  taskStatus,
  taskType,
} from "../mcp/tools/requests.ts";
import { formatScopes } from "../domain/scopes.ts";
import { appLanguage, setAppLanguage } from "../storage/app-language.ts";
import { oauthListGrants, oauthRevokeGrant } from "../storage/oauth.ts";
import { removeAttachmentFiles } from "./attachments.ts";
import { failed } from "./auth.ts";
import { json } from "../surface/auth.ts";
import type { LaneBridge } from "./lane-terminal.ts";
import type { Services } from "./services.ts";
import * as taskLanes from "./task-lanes.ts";
import { VERSION } from "../surface/version.ts";

type Name = keyof Commands;

/** What a parameter takes, as the Rust command's `Deserialize` reads it: `int` (an i64
 * newtype or number), `bool`, `string`, `ints` and `strings` (sequences), `object:<Type>` (a
 * struct read by its decoder in `STRUCTS`), `objects:<Type>` (a sequence of them), or
 * `enum:<a>|<b>`; `?` after it makes it an `Option`. */
type Param = { readonly key: string; readonly kind: string; readonly detail: string; readonly optional: boolean };

type Entry = {
  readonly name: string;
  readonly params: readonly Param[];
  readonly run: (s: Services, args: unknown[], lanes: LaneBridge | null) => unknown;
};

function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function param(spec: string): Param {
  const colon = spec.indexOf(":");
  const type = spec.slice(colon + 1);
  const optional = type.endsWith("?");
  const [kind = "", detail = ""] = (optional ? type.slice(0, -1) : type).split(":");
  return { key: spec.slice(0, colon), kind, detail, optional };
}

/** Declares the command `name` of the bindings: one parameter spec (`<key>:<kind>`) per
 * argument, in the order the bindings pass them, and how it runs. */
type Specs<T extends readonly unknown[]> = { readonly [K in keyof T]: string };

function def<N extends Name>(
  name: N,
  params: Specs<Args<N>>,
  run: (s: Services, ...args: Args<N>) => Reply<N> | Promise<Reply<N>>,
): Entry {
  return laneDef(name, params, (s, _lanes, ...args) => run(s, ...args));
}

/** `def` for a command that also asks the supervisor about lanes: `null` when the server runs none. */
function laneDef<N extends Name>(
  name: N,
  params: Specs<Args<N>>,
  run: (s: Services, lanes: LaneBridge | null, ...args: Args<N>) => Reply<N> | Promise<Reply<N>>,
): Entry {
  return {
    name: snakeCase(name),
    params: (params as readonly string[]).map(param),
    run: (s, args, lanes) => run(s, lanes, ...(args as Args<N>)),
  };
}

/** Commands outside the shared API that older versions of Dori and the web app still call, on
 * every lane launch and workspace screen: each answers an empty list, whatever its arguments. */
const EMPTY_LIST_COMMANDS: ReadonlySet<string> = new Set(["list_guidelines", "list_effective_guidelines"]);

/** The commands a read-only device may run: they only read. `mcp_server_info` is left out
 * because it shows the MCP token, which can change data. */
export const READ_COMMANDS: ReadonlySet<string> = new Set([
  "app_info",
  "check_update",
  "get_app_language",
  "get_display_time_zone",
  "list_connected_apps",
  "list_workspaces",
  "get_workspace",
  "list_tasks",
  "search_tasks",
  "list_task_relations",
  "get_task",
  "get_task_context",
  "list_task_attachments",
  "list_task_documents",
  "get_task_document",
  "review_period",
  "list_archive",
  ...EMPTY_LIST_COMMANDS,
  "review_report",
  "get_review_summary",
  "get_review_time_zone",
  "list_review_snapshots",
  "get_review_snapshot",
  "get_backup_settings",
  "list_backups",
  "list_chat",
  "get_chat_message",
  "list_chat_channels",
  "list_chat_threads",
  "search_chat",
]);

/** The commands that change tasks or what shows with them, which the other open apps then load again. */
const TASK_COMMANDS: ReadonlySet<string> = new Set([
  "create_task",
  "update_task",
  "move_task",
  "start_task",
  "request_resume",
  "pause_task",
  "wait_task",
  "end_wait",
  "complete_task",
  "conclude_task",
  "reopen_task",
  "set_task_outcome",
  "set_completion_note",
  "check_criterion",
  "close_note",
  "delete_task",
  "delete_done_tasks",
  "restore_task",
  "purge_task",
  "add_dependency",
  "remove_dependency",
  "add_task_relation",
  "remove_task_relation",
  "attach_to_task",
  "remove_task_attachment",
  "delete_workspace",
  "restore_workspace",
  "purge_workspace",
]);

/** The commands that change workspaces, which the other open apps then load again. */
const WORKSPACE_COMMANDS: ReadonlySet<string> = new Set([
  "create_workspace",
  "update_workspace",
  "delete_workspace",
  "restore_workspace",
  "purge_workspace",
]);

/** Whether `command` may change data. Commands that only read leave the notifications'
 * baseline alone: the app polls some of them, and moving the baseline on each poll would
 * swallow a change an agent just made. */
export function changesData(command: string): boolean {
  return !READ_COMMANDS.has(command) && command !== "mcp_server_info" && command !== "get_backup_status";
}

/** Announces a change of the chat (a person's message, a channel, a thread, or what people
 * read) to connected clients and the agent. */
function chatChanged<T>(s: Services, result: T): T {
  s.chatChanged();
  return result;
}

function appInfo(): B.AppInfo {
  return { name: "toodo", version: VERSION };
}

const ENTRIES: readonly Entry[] = [
  def("appInfo", [], () => appInfo()),
  def("checkUpdate", [], () => appUpdateCheck(VERSION)),
  def("getAppLanguage", [], (s) => appLanguage(s.reader.db)),
  def("setAppLanguage", ["language:enum:en|ko?"], (s, language) => {
    const set = setAppLanguage(s.storage.db, language);
    s.appLanguageChanged(set);
    return set;
  }),
  def("getDisplayTimeZone", [], (s) => getDisplayTimeZone(s.reader)),
  def("setDisplayTimeZone", ["timeZone:string?"], (s, zone) => setDisplayTimeZone(s.storage, zone)),
  def("listConnectedApps", [], (s) => ({
    publicMcpUrl: s.publicUrl === null ? null : `${s.publicUrl}/mcp`,
    apps: oauthListGrants(s.reader.db, s.reader.now()).map((grant) => ({
      grantId: grant.id,
      clientName: grant.clientName,
      clientId: grant.clientId,
      scopes: formatScopes(grant.scopes),
      createdAt: grant.createdAt,
      lastUsedAt: grant.lastUsedAt,
    })),
  })),
  def("revokeConnectedApp", ["grantId:int"], (s, grant) => {
    oauthRevokeGrant(s.storage.db, grant, s.storage.now());
    return null;
  }),

  def("listWorkspaces", [], (s) => workspaces.listWorkspaces(s.reader)),
  def("getWorkspace", ["id:int"], (s, id) => workspaces.getWorkspace(s.reader, id)),
  def("createWorkspace", ["workspace:object:NewWorkspace"], (s, w) => workspaces.createWorkspace(s.storage, w)),
  def("updateWorkspace", ["workspace:object:Workspace"], (s, w) => workspaces.updateWorkspace(s.storage, w)),
  def("deleteWorkspace", ["id:int"], (s, id) => workspaces.deleteWorkspace(s.storage, id)),
  def("restoreWorkspace", ["id:int"], (s, id) => workspaces.restoreWorkspace(s.storage, id)),
  def("purgeWorkspace", ["id:int"], (s, id) => workspaces.purgeWorkspace(s.storage, id)),
  def("listArchive", [], (s) => workspaces.listArchive(s.reader)),
  def("listTasks", ["filter:object:TaskListFilter?"], (s, filter) => tasks.listTasks(s.reader, filter)),
  def("searchTasks", ["query:string", "limit:int?", "workspaceId:int?", "documents:bool?"], (s, query, limit, workspace, documents) =>
    tasks.searchTasks(s.reader, query, limit, workspace, documents)),
  def("listTaskRelations", [], (s) => tasks.listTaskRelations(s.reader)),
  def("addTaskRelation", ["taskId:int", "relatedId:int"], (s, task, related) =>
    tasks.addTaskRelation(s.storage, task, related)),
  def("removeTaskRelation", ["taskId:int", "relatedId:int"], (s, task, related) =>
    tasks.removeTaskRelation(s.storage, task, related)),
  def("getTask", ["id:int"], (s, id) => tasks.getTask(s.reader, id)),
  def("getTaskContext", ["id:int", "limit:int?"], (s, id, limit) => getTaskContext(s.reader, id, limit)),
  def("listTaskDocuments", ["taskId:int"], (s, task) => taskDocuments.listTaskDocuments(s.reader, task)),
  def("getTaskDocument", ["id:int", "offset:int?", "limit:int?"], (s, id, offset, limit) =>
    taskDocuments.getTaskDocument(s.reader, id, offset, limit)),
  def("listTaskAttachments", ["taskId:int"], (s, task) =>
    taskAttachments.listTaskAttachments(s.reader, s.attachmentDir, task)),
  def("attachToTask", ["taskId:int", "attachments:ints"], (s, task, ids) => {
    taskAttachments.attachToTask(s.storage, "user", task, ids);
    return taskAttachments.listTaskAttachments(s.reader, s.attachmentDir, task);
  }),
  def("removeTaskAttachment", ["taskId:int", "attachmentId:int"], (s, task, id) => {
    removeAttachmentFiles(s, [taskAttachments.removeTaskAttachment(s.storage, task, id)]);
    return null;
  }),
  def("createTask", ["task:object:NewTask"], (s, task) => tasks.createTask(s.storage, task)),
  def("checkCriterion", ["taskId:int", "criterionId:int", "met:bool", "evidence:string?"], (s, task, criterion, met, evidence) =>
    tasks.checkCriterion(s.storage, task, criterion, met, evidence)),
  def("closeNote", ["taskId:int", "noteId:int", "note:string?"], (s, task, noteId, note) =>
    tasks.closeNote(s.storage, task, noteId, note)),
  def("updateTask", ["task:object:TaskEdit"], (s, edit) => tasks.updateTask(s.storage, edit)),
  def("moveTask", ["id:int", "workspaceId:int"], (s, id, workspace) => tasks.moveTask(s.storage, id, workspace)),
  laneDef("pauseTask", ["id:int"], taskLanes.pauseTask),
  def("waitTask", ["id:int", "until:int", "reason:string?"], (s, id, until, reason) =>
    tasks.waitTask(s.storage, id, until, reason)),
  def("endWait", ["id:int"], (s, id) => tasks.endWait(s.storage, id)),
  def("setCompletionNote", ["id:int", "note:string"], (s, id, note) => tasks.setCompletionNote(s.storage, id, note)),
  def("reopenTask", ["id:int", "reason:string"], (s, id, reason) => tasks.reopenTask(s.storage, id, reason)),
  def("setTaskOutcome", ["id:int", "resolution:enum:merged|completed|not_adopted", "note:string"], (s, id, resolution, note) =>
    tasks.setTaskOutcome(s.storage, id, resolution, note)),
  def("deleteTask", ["id:int"], (s, id) => tasks.deleteTask(s.storage, id)),
  def("deleteDoneTasks", ["workspaceId:int"], (s, id) => tasks.deleteDoneTasks(s.storage, id)),
  def("restoreTask", ["id:int"], (s, id) => tasks.restoreTask(s.storage, id)),
  def("purgeTask", ["id:int"], (s, id) => tasks.purgeTask(s.storage, id)),
  def("addDependency", ["taskId:int", "dependsOn:int", "confirmPause:bool"], (s, task, dependsOn, confirm) =>
    tasks.addDependency(s.storage, task, dependsOn, confirm)),
  def("removeDependency", ["taskId:int", "dependsOn:int"], (s, task, dependsOn) =>
    tasks.removeDependency(s.storage, task, dependsOn)),
  laneDef("startTask", ["id:int", "reason:string?", "refs:strings?"], taskLanes.startTask),
  def("requestResume", ["id:int"], (s, id) => tasks.requestResume(s.storage, id)),
  def("completeTask", ["id:int", "note:string?", "refs:strings?"], (s, id, note, refs) =>
    completion.completeTask(s.storage, id, note, refs)),
  def("concludeTask", ["id:int", "note:string", "outcome:enum:not_adopted|shipped_with?", "shippedWith:int?"], (s, id, note, outcome, shippedWith) =>
    completion.concludeTask(s.storage, id, note, outcome, shippedWith)),

  def("mcpServerInfo", [], (s) => s.mcp),
  def("reviewPeriod", ["from:string", "to:string"], (s, from, to) => review.reviewPeriod(s.reader, from, to)),
  def("reviewReport", ["request:object:ReviewReportRequest"], (s, request) => review.reviewReport(s.reader, request)),
  def("getReviewSummary", ["request:object:ReviewSummaryRequest"], (s, request) => getReviewSummary(s.reader, request)),
  def("getReviewTimeZone", [], (s) => review.getReviewTimeZone(s.reader)),
  def("setReviewTimeZone", ["timeZone:string?"], (s, zone) => review.setReviewTimeZone(s.storage, zone)),
  def("listReviewSnapshots", [], (s) => snapshots.listReviewSnapshots(s.reader)),
  def("getReviewSnapshot", ["id:int"], (s, id) => snapshots.getReviewSnapshot(s.reader, id)),
  def("deleteReviewSnapshot", ["id:int"], (s, id) => snapshots.deleteReviewSnapshot(s.storage, id)),

  def("listChat", ["place:object:ChatPlace", "before:int?"], (s, place, before) => chat.listChat(s.reader, s.chat, place, before)),
  def("getChatMessage", ["id:int"], (s, id) => chat.getChatMessage(s.reader, id)),
  def("sendChatMessage", ["place:object:ChatPlace", "body:string", "clientId:string", "attachments:ints", "replyTo:int?"], (s, place, body, client, files, replyTo) =>
    chatChanged(s, chat.sendChatMessage(s.storage, place, body, client, files, replyTo))),
  def("chooseChatAction", ["messageId:int", "key:string", "clientId:string"], (s, message, key, client) =>
    chatChanged(s, chat.chooseChatAction(s.storage, message, key, client))),
  def("saveChatFormDraft", ["messageId:int", "answers:objects:ChatFormAnswer"], (s, message, answers) =>
    chatChanged(s, chat.saveChatFormDraft(s.storage, message, answers))),
  def("submitChatForm", ["messageId:int", "answers:objects:ChatFormAnswer", "clientId:string", "note:string?"], (s, message, answers, client, note) =>
    chatChanged(s, chat.submitChatForm(s.storage, message, answers, client, note))),
  def("dismissChatForm", ["messageId:int", "clientId:string"], (s, message, client) =>
    chatChanged(s, chat.dismissChatForm(s.storage, message, client))),
  def("deleteChatMessage", ["id:int"], (s, id) => {
    removeAttachmentFiles(s, chat.deleteChatMessage(s.storage, id));
    return chatChanged(s, null);
  }),
  def("searchChat", ["query:string", "place:object:ChatPlace?"], (s, query, place) => chat.searchChat(s.reader, query, place)),
  def("markChatRead", ["place:object:ChatPlace", "upTo:int"], (s, place, upTo) =>
    chatChanged(s, chat.markChatRead(s.storage, place, upTo))),
  def("listChatChannels", [], (s) => chat.listChatChannels(s.reader)),
  def("createChatChannel", ["name:string"], (s, name) => chatChanged(s, chat.createChatChannel(s.storage, name))),
  def("updateChatChannel", ["id:int", "edit:object:ChatChannelEdit"], (s, id, edit) =>
    chatChanged(s, chat.updateChatChannel(s.storage, id, edit))),
  def("reorderChatChannels", ["ids:ints"], (s, ids) => chatChanged(s, chat.reorderChatChannels(s.storage, ids))),
  def("deleteChatChannel", ["id:int"], (s, id) => {
    removeAttachmentFiles(s, chat.deleteChatChannel(s.storage, id));
    return chatChanged(s, null);
  }),
  def("listChatThreads", ["filter:object:ChatThreadFilter"], (s, filter) => chat.listChatThreads(s.reader, filter)),
  def("createChatThread", ["thread:object:NewChatThread"], (s, thread) =>
    chatChanged(s, chat.createChatThread(s.storage, thread))),

  def("getBackupSettings", [], (s) => backup.getBackupSettings(s.backups)),
  def("getBackupStatus", [], (s) => backup.getBackupStatus(s.backups)),
  def("saveBackupSettings", ["settings:object:BackupSettings"], (s, settings) =>
    backup.saveBackupSettings(s.storage, s.backups, settings)),
  def("listBackups", [], (s) => backup.listBackups(s.backups)),
  def("restoreBackup", ["name:string"], (s, name) => backup.restoreBackup(s.storage, s.backups, name)),
];

/** Every command `/api/rpc` serves, by its name in the bindings. */
export const COMMANDS: ReadonlyMap<string, Entry> = new Map(ENTRIES.map((entry) => [entry.name, entry]));

/** The arguments do not match the command's parameters; the message is serde's. */
class BadArguments extends Error {}

/** `{ "channel": id }` or `{ "thread": id }`, as serde reads the enum `ChatPlace`. */
const chatPlaceFields = struct("ChatPlace", { channel: optional(i64), thread: optional(i64) });

const chatPlace: Decoder<B.ChatPlace> = (value) => {
  const { channel, thread } = chatPlaceFields(value);
  if (channel !== null && thread === null) return { channel };
  if (thread !== null && channel === null) return { thread };
  throw new ArgumentError("expected a map with exactly one of `channel` or `thread`");
};

/** Which summary to read, or to ask for (`review-summary-request.ts`). */
export const reviewSummaryRequest: Decoder<B.ReviewSummaryRequest> = struct("ReviewSummaryRequest", {
  period: required(reviewPeriodKind),
  date: optional(string),
  from: optional(string),
  to: optional(string),
  workspaceId: optional(i64),
}, false);

/** How each `object:<Type>` parameter is read, field by field, as the Rust command's
 * `Deserialize` read it: a field of the wrong type, an unknown variant, or a missing
 * required field is refused as invalid arguments naming the field, and a missing `Option` is
 * `null`. Keys a struct does not know are ignored. */
const STRUCTS: Readonly<Record<string, Decoder<unknown>>> = {
  NewWorkspace: struct("NewWorkspace", {
    name: required(string),
    description: optional(string),
    repository: optional(string),
    machine: optional(string),
  }, false),
  Workspace: struct("Workspace", {
    id: required(i64),
    name: required(string),
    description: optional(string),
    repository: optional(string),
    machine: optional(string),
    archivedAt: optional(i64),
  }, false),
  TaskListFilter: struct("TaskListFilter", {
    workspaceId: optional(i64),
    statuses: optional(vec(taskStatus)),
    ids: optional(vec(i64)),
    before: optional(i64),
    completedSince: optional(i64),
    limit: optional(i64),
  }, false),
  NewTask: struct("NewTask", {
    workspaceId: required(i64),
    taskType: required(taskType),
    title: required(string),
    description: required(string),
    estimate: optional(estimate),
    dueDate: optional(string),
    labels: optional(vec(string)),
    autopilot: optional(bool),
    criteria: required(vec(criterionInput)),
  }, false),
  TaskEdit: struct("TaskEdit", {
    status: optional(taskStatus),
    id: required(i64),
    taskType: required(taskType),
    title: required(string),
    description: required(string),
    estimate: optional(estimate),
    dueDate: optional(string),
    labels: optional(vec(string)),
    autopilot: optional(bool),
    criteria: optional(vec(criterionInput)),
  }, false),
  ReviewReportRequest: struct("ReviewReportRequest", {
    period: required(reviewPeriodKind),
    date: optional(string),
    from: optional(string),
    to: optional(string),
    format: required(reportFormat),
    timeZone: optional(string),
    workspaceId: optional(i64),
    label: optional(string),
  }, false),
  ReviewSummaryRequest: reviewSummaryRequest,
  ChatPlace: chatPlace,
  ChatFormAnswer: struct("ChatFormAnswer", {
    item: required(string),
    choice: optional(i64),
    text: optional(string),
  }, false),
  ChatChannelEdit: struct("ChatChannelEdit", { name: optional(string), push: optional(bool) }, false),
  ChatThreadFilter: struct("ChatThreadFilter", {
    channelId: optional(i64),
    taskId: optional(i64),
  }, false),
  NewChatThread: struct("NewChatThread", {
    title: required(string),
    taskId: required(i64),
  }, false),
  BackupSettings: struct("BackupSettings", {
    enabled: required(bool),
    intervalHours: required(u32),
    keep: required(u32),
    directory: optional(string),
  }, false),
};

/** A JSON value as serde names what it found. */
function unexpected(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return `boolean \`${value}\``;
  if (typeof value === "number") return Number.isInteger(value) ? `integer \`${value}\`` : `floating point \`${value}\``;
  if (typeof value === "string") return `string ${JSON.stringify(value)}`;
  return Array.isArray(value) ? "sequence" : "map";
}

function invalidType(value: unknown, expected: string): BadArguments {
  return new BadArguments(`invalid type: ${unexpected(value)}, expected ${expected}`);
}

function checkInt(value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw invalidType(value, "i64");
}

function checkString(value: unknown): void {
  if (typeof value !== "string") throw invalidType(value, "a string");
}

/** `value` as the struct of parameter `p` at `at` (its key, or an index of it), read by its decoder. */
function readStruct(p: Param, at: string, value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidType(value, p.detail === "ChatPlace" ? "enum ChatPlace" : `struct ${p.detail}`);
  }
  const decode = STRUCTS[p.detail];
  if (decode === undefined) throw new Error(`no decoder for struct ${p.detail}`);
  try {
    return decode(value);
  } catch (error) {
    if (error instanceof ArgumentError) throw new BadArguments(error.at(at).message);
    throw error;
  }
}

/** `value` as the parameter `p` takes it: as it is, or a struct as its decoder read it. */
function readValue(p: Param, value: unknown): unknown {
  switch (p.kind) {
    case "int":
      checkInt(value);
      return value;
    case "bool":
      if (typeof value !== "boolean") throw invalidType(value, "a boolean");
      return value;
    case "string":
      checkString(value);
      return value;
    case "ints":
    case "strings":
      if (!Array.isArray(value)) throw invalidType(value, "a sequence");
      for (const item of value) (p.kind === "ints" ? checkInt : checkString)(item);
      return value;
    case "object":
      return readStruct(p, p.key, value);
    case "objects":
      if (!Array.isArray(value)) throw invalidType(value, "a sequence");
      return value.map((item, index) => readStruct(p, `${p.key}[${index}]`, item));
    case "enum": {
      const variants = p.detail.split("|");
      if (typeof value !== "string") throw invalidType(value, `enum ${p.key}`);
      if (!variants.includes(value)) {
        const quoted = variants.map((variant) => `\`${variant}\``);
        const expected = quoted.length === 2 ? `${quoted[0]} or ${quoted[1]}` : `one of ${quoted.join(", ")}`;
        throw new BadArguments(`unknown variant \`${value}\`, expected ${expected}`);
      }
      return value;
    }
    default:
      throw new Error(`unknown parameter kind ${p.kind}`);
  }
}

/** The arguments of `entry` from the JSON object `args`, in the order it takes them. Keys it
 * does not know are ignored; a missing `Option` is `null`. */
function parseArgs(entry: Entry, args: unknown): unknown[] {
  const object = args === null ? {} : args;
  if (typeof object !== "object" || Array.isArray(object)) throw invalidType(args, "struct Args");
  const given = object as Record<string, unknown>;
  return entry.params.map((p) => {
    const value = Object.hasOwn(given, p.key) ? given[p.key] : undefined;
    if (value === undefined || (value === null && p.optional)) {
      if (p.optional) return null;
      throw new BadArguments(`missing field \`${p.key}\``);
    }
    return readValue(p, value);
  });
}

/** `400` for a request body that does not match what the route takes. */
export function badArguments(message: string): Response {
  return json(
    400,
    new CommandError(
      "invalidArguments",
      `invalid arguments: ${message}; reload the web app so that it matches the server's version`,
    ),
  );
}

/** Runs `command` with the JSON `args`, answering with its result or its error. */
async function dispatch(s: Services, lanes: LaneBridge | null, command: string, args: unknown): Promise<Response> {
  if (EMPTY_LIST_COMMANDS.has(command)) return json(200, []);
  const entry = COMMANDS.get(command);
  if (entry === undefined) {
    return json(
      404,
      new CommandError(
        "unknownCommand",
        "unknown command; reload the web app so that it matches the server's version",
      ),
    );
  }
  let parsed: unknown[];
  try {
    parsed = parseArgs(entry, args);
  } catch (error) {
    if (error instanceof BadArguments) return badArguments(error.message);
    throw error;
  }
  try {
    return json(200, (await entry.run(s, parsed, lanes)) ?? null);
  } catch (error) {
    let reported: CommandError;
    try {
      reported = commandError(error);
    } catch {
      reported = panicked(error);
    }
    return failed(reported);
  }
}

/** `POST /api/rpc/<command>` with the request body `body`, from the app `client` (its `CLIENT_HEADER`). A command that
 * changed workspaces or tasks then tells the open apps so. One that may change data but changes no tasks announces the
 * status changes it made, and moves the notifications' baseline: changes the user makes in the app are not news to
 * them. */
export async function handle(
  s: Services, command: string, body: string, client: string | null, lanes: LaneBridge | null = null,
): Promise<Response> {
  let args: unknown = {};
  if (body !== "") {
    try {
      args = JSON.parse(body);
    } catch (error) {
      return badArguments(error instanceof Error ? error.message : String(error));
    }
  }
  const reply = await dispatch(s, lanes, command, args);
  if (reply.ok && WORKSPACE_COMMANDS.has(command)) s.workspacesChangedInApp(client);
  if (reply.ok && TASK_COMMANDS.has(command)) {
    s.tasksChangedInApp(client);
  } else if (changesData(command)) {
    s.announceStatusChanges();
    s.pushWorker?.tasksSeen();
  }
  return reply;
}
