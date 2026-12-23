// The arguments of the tools, read as the `serde` derives of the Rust server read them;
// their JSON schemas are those of `tools.json`.

import type * as B from "../../../../src/lib/api.ts";
import {
  ArgumentError,
  aliased,
  bool,
  defaulted,
  f64,
  i64,
  ignored,
  optional,
  present,
  required,
  string,
  struct,
  u32,
  untagged,
  usize,
  variants,
  vec,
  type Decoder,
} from "../args.ts";

export const taskStatus = variants("planned", "in_progress", "in_review", "done");
export const taskType = variants("feat", "fix", "modify", "refactor", "docs", "test", "chore", "rnd");
export const guidelineKind = variants("rule", "memory");
export const guidelineEffect = variants("unrated", "helped", "no_effect", "harmful");
const checkKind = variants("manual", "url");
const concludeOutcome = variants("not_adopted", "shipped_with");
export const reviewPeriodKind = variants("week", "month", "quarter", "year", "custom");
export const reportFormat = variants("markdown", "csv");
const progressNoteKind = variants("progress", "decision");
/** The orders list_tasks lists tasks in: by ID, by what finishing each one frees, or by due date. */
const listOrder = variants("id", "unblocks", "due");
export const threadStatus = variants("open", "closed");

export const estimate: Decoder<B.Estimate> = struct(
  "Estimate",
  { unit: required(variants("hours", "days", "weeks", "months")), amount: required(f64) },
  false,
);

export const criterionInput: Decoder<B.CriterionInput> = struct("CriterionInput", {
  id: optional(i64),
  text: optional(string),
  kind: optional(checkKind),
  target: optional(string),
});

const chatActionFields = struct("ChatAction", {
  key: required(string),
  label: required(string),
  style: optional(variants("default", "primary", "danger")),
});

const chatAction: Decoder<B.ChatAction> = (value) => {
  const { key, label, style } = chatActionFields(value);
  return style === null ? { key, label } : { key, label, style };
};

/** One task ID or several, as `depends_on` of the dependency tools takes them. */
const taskIds: Decoder<number[]> = untagged<number[]>(
  "a task id or an array of task ids, e.g. 3 or [3, 4]",
  (value) => [i64(value)],
  vec(i64),
);

const list = <T>(item: Decoder<T>) => defaulted(vec(item), () => [] as T[]);
const flag = defaulted(bool, () => false);
const nullable = <T>(decode: Decoder<T>): Decoder<T | null> => (value) => (value === null ? null : decode(value));

const chatFormDetail = struct("ChatFormDetail", { label: required(string), text: required(string) });

const chatFormItemFields = struct("ChatFormItem", {
  id: required(string),
  question: required(string),
  details: list(chatFormDetail),
  options: required(vec(string)),
  option_descriptions: optional(vec(nullable(string))),
  recommend: optional(i64),
  allow_text: flag,
});

/** A form item as `reply_in_chat` takes it, with `option_descriptions` and `allow_text` in snake case. */
const chatFormItem: Decoder<B.ChatFormItem> = (value) => {
  const { option_descriptions, allow_text, ...item } = chatFormItemFields(value);
  return {
    ...item,
    ...(option_descriptions === null ? {} : { optionDescriptions: option_descriptions }),
    allowText: allow_text,
  };
};

const chatForm = struct("ChatForm", { title: required(string), items: required(vec(chatFormItem)) });

export const listTasks = struct("ListTasks", {
  workspace_id: optional(i64),
  status: optional(vec(taskStatus)),
  ready: optional(bool),
  limit: optional(u32),
  before_id: optional(i64),
  autopilot: optional(bool),
  order: defaulted(listOrder, () => "id" as const),
  brief: flag,
});

export const createWorkspace = struct("CreateWorkspace", {
  name: required(string),
  description: optional(string),
  repository: optional(string),
  machine: optional(string),
});

export const updateWorkspace = struct("UpdateWorkspace", {
  id: required(i64),
  name: optional(string),
  description: present(string),
  repository: present(string),
  machine: present(string),
});

export const archiveWorkspace = struct("ArchiveWorkspace", { id: required(i64), confirm: flag });

export const currentTask = struct("CurrentTask", { ref: optional(string) });

const taskFields = {
  workspace_id: required(i64),
  task_type: required(taskType),
  title: required(string),
  description: defaulted(string, () => ""),
};

export const createTask = struct("CreateTask", {
  ...taskFields,
  depends_on: list(i64),
  related: list(i64),
  estimate: optional(estimate),
  due_date: optional(string),
  labels: list(string),
  refs: list(string),
  autopilot: flag,
  criteria: list(criterionInput),
  // What the Rust server's lead sent with a create; nothing reads it.
  request_id: ignored,
});

export type CreateTask = ReturnType<typeof createTask>;

export const planTask = struct("PlanTask", {
  key: required(string),
  ...taskFields,
  depends_on: list(i64),
  depends_on_keys: list(string),
  related: list(i64),
  related_keys: list(string),
  estimate: optional(estimate),
  due_date: optional(string),
  labels: list(string),
  refs: list(string),
  autopilot: flag,
  criteria: list(criterionInput),
});

export type PlanTask = ReturnType<typeof planTask>;

export const createPlan = struct("CreatePlan", { tasks: required(vec(planTask)) });

export const updateTask = struct("UpdateTask", {
  id: required(i64),
  task_type: optional(taskType),
  status: optional(taskStatus),
  title: optional(string),
  description: optional(string),
  estimate: present(estimate),
  due_date: present(string),
  labels: optional(vec(string)),
  refs: optional(vec(string)),
  remove_refs: optional(vec(string)),
  autopilot: optional(bool),
  criteria: optional(vec(criterionInput)),
  criteria_reason: optional(string),
  verbose: optional(bool),
});

export type UpdateTask = ReturnType<typeof updateTask>;

export const checkCriterion = struct("CheckCriterion", {
  task_id: optional(i64),
  criterion_id: aliased(required(i64), "id"),
  met: optional(bool),
  evidence: optional(string),
  verbose: optional(bool),
});

export const addCriterion = struct("AddCriterion", {
  task_id: required(i64),
  text: required(string),
  kind: required(checkKind),
  target: optional(string),
  verbose: optional(bool),
});

export const removeCriterion = struct("RemoveCriterion", {
  task_id: optional(i64),
  criterion_id: aliased(required(i64), "id"),
  reason: optional(string),
  verbose: optional(bool),
});

export const addDependencies = struct("AddDependencies", { task_id: required(i64), depends_on: required(taskIds) });

export const dependency = struct("Dependency", { task_id: required(i64), depends_on: required(taskIds) });

export const addNote = struct("AddNote", { task_id: required(i64), note: required(string), verbose: optional(bool) });

export type AddNote = ReturnType<typeof addNote>;

export const addProgressNote = struct("AddProgressNote", {
  task_id: required(i64),
  note: required(string),
  kind: optional(progressNoteKind),
  verbose: optional(bool),
});

export const pauseTask = struct("PauseTask", { id: required(i64), reason: required(string), verbose: optional(bool) });

export const moveTask = struct("MoveTask", { id: required(i64), workspace_id: required(i64) });

export const waitTask = struct("WaitTask", {
  id: required(i64),
  until: required(string),
  reason: optional(string),
  verbose: optional(bool),
});

export const endWait = struct("EndWait", { id: required(i64), note: optional(string), verbose: optional(bool) });

export const resumeTask = struct("ResumeTask", { id: required(i64), note: optional(string), verbose: optional(bool) });

export const deleteTask = struct("DeleteTask", { id: required(i64), confirm: flag });

export const deleteDoneTasks = struct("DeleteDoneTasks", { workspace_id: required(i64), confirm: flag });

export const reopenTask = struct("ReopenTask", { id: required(i64), reason: required(string), confirm: flag });

export const startTask = struct("StartTask", {
  id: required(i64),
  reason: optional(string),
  refs: list(string),
  // What the Rust server's lead sent with a start; nothing reads it.
  request_id: ignored,
  verbose: optional(bool),
});

export const completeTask = struct("CompleteTask", {
  id: required(i64),
  note: optional(string),
  refs: list(string),
  verbose: optional(bool),
});

export const searchTasks = struct("SearchTasks", {
  query: required(string),
  workspace_id: optional(i64),
  status: optional(taskStatus),
  limit: optional(u32),
});

export const reviewReport = struct("ReviewReportRequest", {
  period: required(reviewPeriodKind),
  date: optional(string),
  from: optional(string),
  to: optional(string),
  format: optional(reportFormat),
  time_zone: optional(string),
  workspace_id: optional(i64),
  label: optional(string),
});

export const getTask = struct("GetTask", { id: required(i64) });

const guidelineScope = struct("GetGuidelines", {
  scope: optional(variants("global")),
  workspace_id: optional(i64),
});

/** Exactly one of `scope: "global"`, for the global guidelines, and `workspace_id`, for those
 * a task of that workspace follows. */
export const getGuidelines: Decoder<
  { scope: "global"; workspace_id: null } | { scope: null; workspace_id: number }
> = (value) => {
  const read = guidelineScope(value);
  if (read.scope !== null && read.workspace_id === null) return { scope: read.scope, workspace_id: null };
  if (read.scope === null && read.workspace_id !== null) return { scope: null, workspace_id: read.workspace_id };
  throw new ArgumentError(
    `send exactly one of scope and workspace_id: call get_guidelines {"scope": "global"} for the global guidelines, or get_guidelines {"workspace_id": 1} with the workspaceId of your task for every guideline it follows`,
  );
};

export const addGuideline = struct("AddGuideline", {
  workspace_id: required(i64),
  kind: optional(guidelineKind),
  body: required(string),
});

export const updateGuideline = struct("UpdateGuideline", {
  id: required(i64),
  kind: optional(guidelineKind),
  body: optional(string),
  effect: optional(guidelineEffect),
});

export const removeGuideline = struct("RemoveGuideline", { id: required(i64) });

export const related = struct("Related", { task_id: required(i64), related_id: required(i64) });

export const concludeTask = struct("ConcludeTask", {
  id: required(i64),
  note: required(string),
  outcome: optional(concludeOutcome),
  shipped_with: optional(i64),
});

export const replyInChat = struct("ReplyInChat", {
  body: defaulted(string, () => ""),
  handles: list(i64),
  channel_id: optional(i64),
  thread_id: optional(i64),
  actions: list(chatAction),
  changeable: defaulted(bool, () => false),
  form: optional(chatForm),
  attachments: list(i64),
  effect_key: optional(string),
});

/** `take_pending` and `take_deleted_chat`: the messages to take, or every pending one without `ids`. */
export const takeChat = struct("TakeChat", { ids: optional(vec(i64)) });

export const closeChatActions = struct("CloseChatActions", {
  id: required(i64),
  decided_key: optional(string),
  decided_note: optional(string),
});

export const attachToTask = struct("AttachToTask", {
  task_id: required(i64),
  attachments: required(vec(i64)),
});

export const searchChat = struct("SearchChat", {
  query: required(string),
  channel_id: optional(i64),
  thread_id: optional(i64),
  limit: optional(u32),
});

export const ackChat = struct("AckChat", { ids: required(vec(i64)) });

export const markChatHandled = struct("MarkChatHandled", {
  id: required(i64),
  reply_id: optional(i64),
  task_id: optional(i64),
});

export const listChat = struct("ListChat", {
  channel_id: optional(i64),
  thread_id: optional(i64),
  before: optional(i64),
  limit: optional(usize),
});

export const setTyping = struct("SetTyping", {
  typing: required(bool),
  channel_id: optional(i64),
  thread_id: optional(i64),
});

export const createChannel = struct("CreateChannel", { name: required(string) });

export const listThreads = struct("ListThreads", {
  channel_id: optional(i64),
  task_id: optional(i64),
});

const threadRequest = struct("CreateThread", {
  title: required(string),
  task_id: optional(i64),
  lead_questions: optional(bool),
});

/** A title and exactly one of `task_id`, the task whose thread it is, and `lead_questions: true`, the
 * task-less thread of the lead's questions to the owner; `task_id` is null for the latter. */
export const createThread: Decoder<{ title: string; task_id: number | null }> = (value) => {
  const read = threadRequest(value);
  const leadQuestions = read.lead_questions === true;
  if ((read.task_id === null) === !leadQuestions) {
    throw new ArgumentError(
      `send exactly one of task_id and lead_questions: create_thread {"task_id": 5, "title": "..."} opens the thread of task 5, and create_thread {"lead_questions": true, "title": "..."} the thread of the lead's questions to the owner`,
    );
  }
  return { title: read.title, task_id: read.task_id };
};

export const listStickyNotes = struct("ListStickyNotes", {
  open: defaulted(bool, () => true),
  workspace_id: optional(i64),
  before: optional(i64),
});

const stickyNoteRef = struct("GetStickyNote", { id: optional(i64), thread_id: optional(i64) });

/** Exactly one of `id`, the note's, and `thread_id`, a thread it was asked about in before
 * questions moved to the board. */
export const getStickyNote: Decoder<{ id: number; thread_id: null } | { id: null; thread_id: number }> = (value) => {
  const read = stickyNoteRef(value);
  if (read.id !== null && read.thread_id === null) return { id: read.id, thread_id: null };
  if (read.id === null && read.thread_id !== null) return { id: null, thread_id: read.thread_id };
  throw new ArgumentError(
    `send exactly one of id and thread_id: get_sticky_note {"id": 5} reads sticky note 5, and get_sticky_note {"thread_id": 9} the note asked about in thread 9`,
  );
};

export const askStickyNote = struct("AskStickyNote", {
  id: required(i64),
  question: required(string),
});

export const closeStickyNote = struct("CloseStickyNote", {
  id: required(i64),
  task_ids: list(i64),
  note: optional(string),
});

export const updateThread = struct("UpdateThread", {
  id: required(i64),
  title: optional(string),
  status: optional(threadStatus),
  task_id: optional(i64),
  unlink_task: flag,
  awaiting: defaulted<boolean | undefined>(bool, () => undefined),
  question: optional(string),
  status_line: optional(string),
  status_source: optional(string),
  status_version: optional(i64),
});
