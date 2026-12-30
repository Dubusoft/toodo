// The Toodo API the web app and the server share: every type that crosses `/api/rpc` and
// the event stream, each command with the arguments it sends and the reply it gets
// (`makeCommands`, typed `Commands`), and each event with its payload (`makeEvents`,
// typed `Events`). The server implements the commands and sends the events against these
// types, so `npm run typecheck` fails when the two drift apart. It imports nothing: the web
// app passes in how it invokes commands and listens to events (`bindings.ts`).

/** The shortest server password accepted, in characters; length rather than character classes keeps it out of reach
 * because it is guessed online only behind the attempt limits. */
export const MIN_PASSWORD_LENGTH = 12;

/** Runs a command on the server and resolves with its reply, or rejects with its error. */
export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** Calls `handler` with each event named `event`; resolves with a function that stops. */
export type Listen = <T>(
	event: string,
	handler: (event: { event: string; id: number; payload: T }) => void,
) => Promise<() => void>;

/** The commands, run through `invoke`. */
export function makeCommands(invoke: Invoke) {
	return {
		appInfo: () => invoke<AppInfo>("app_info"),
		/**
		 *  Asks GitHub's releases (`TOODO_RELEASES_API`, else Dubusoft/toodo's) for the newest
		 *  version on the channel of the running server.
		 */
		checkUpdate: () => invoke<UpdateCheck>("check_update"),
		/**
		 *  The language the web app's screens are in on every device; `null` while none is set,
		 *  and the app follows Dori's language.
		 */
		getAppLanguage: () => invoke<AppLanguage | null>("get_app_language"),
		/**  Sets the language of the web app's screens on every device; `null` unsets it. */
		setAppLanguage: (language: AppLanguage | null) => invoke<AppLanguage | null>("set_app_language", { language }),
		/**
		 *  The IANA time zone the web app shows dates in on every device; `null` while none is
		 *  set, and each device shows its own.
		 */
		getDisplayTimeZone: () => typedError<string | null, CommandError>(invoke("get_display_time_zone")),
		/**  Sets the IANA time zone the web app shows dates in on every device; `null` or blank unsets it. */
		setDisplayTimeZone: (timeZone: string | null) => typedError<string | null, CommandError>(invoke("set_display_time_zone", { timeZone })),
		listWorkspaces: () => typedError<Workspace[], CommandError>(invoke("list_workspaces")),
		getWorkspace: (id: WorkspaceId) => typedError<Workspace, CommandError>(invoke("get_workspace", { id })),
		/**  Stores a workspace without inspecting its external location. */
		createWorkspace: (workspace: NewWorkspace) => typedError<Workspace, CommandError>(invoke("create_workspace", { workspace })),
		updateWorkspace: (workspace: Workspace) => typedError<Workspace, CommandError>(invoke("update_workspace", { workspace })),
		/**
		 *  Removes a workspace from Toodo by archiving it with its tasks: they leave the lists but
		 *  stay in reviews, and [`restore_workspace`] brings them back. [`purge_workspace`]
		 *  deletes them for good.
		 */
		deleteWorkspace: (id: WorkspaceId) => typedError<null, CommandError>(invoke("delete_workspace", { id })),
		/**  Brings an archived workspace back with its tasks. */
		restoreWorkspace: (id: WorkspaceId) => typedError<Workspace, CommandError>(invoke("restore_workspace", { id })),
		/**
		 *  Deletes an archived workspace for good with its tasks, their history, and commit
		 *  records; a workspace that is not archived is rejected.
		 */
		purgeWorkspace: (id: WorkspaceId) => typedError<null, CommandError>(invoke("purge_workspace", { id })),
		/**  The workspaces and tasks deleting archived, to restore or purge. */
		listArchive: () => typedError<Archive, CommandError>(invoke("list_archive")),
		/**
		 *  Tasks ordered by ID, each with its dependencies, which may belong to another
		 *  workspace: every task without a filter, else those the filter selects. With a limit,
		 *  the matching tasks with the highest IDs; pass the lowest ID of a full page as `before`
		 *  to read the next.
		 */
		listTasks: (filter: {
		/**  Only tasks of this workspace. */
		workspaceId?: WorkspaceId | null,
		/**  Only tasks with one of these statuses; omitted or empty for any status. */
		statuses?: TaskStatus[] | null,
		/**  Only these tasks, at most 500. */
		ids?: TaskId[] | null,
		/**  Only tasks with a lower ID: the lowest ID of the previous page, to read the next. */
		before?: TaskId | null,
		/**
		 *  At most this many tasks (1 to 500), those with the highest IDs; a full page means
		 *  older ones may follow.
		 */
		limit?: number | null,
	} | null) => typedError<Task[], CommandError>(invoke("list_tasks", { filter })),
		/**
		 *  Live tasks of every workspace, or of `workspaceId` alone, whose own text contains every word
		 *  of the query, best match first, then tasks with some of the words in their text and documents;
		 *  at most `limit` (default 20, at most 100). A blank query finds none. Each is its ID; with
		 *  `documents`, a task that a document adds words to is that document's hit instead. An older
		 *  server ignores `documents` and answers with IDs alone.
		 */
		searchTasks: (query: string, limit: number | null, workspaceId?: WorkspaceId | null, documents?: boolean | null) => typedError<(TaskId | TaskDocumentHit)[], CommandError>(invoke("search_tasks", { query, limit, workspaceId, documents })),
		/**  Every related link between tasks, which neither block nor wait on each other. */
		listTaskRelations: () => typedError<TaskRelation[], CommandError>(invoke("list_task_relations")),
		/**  Links two tasks, from any workspaces, as related; linking twice keeps one link. */
		addTaskRelation: (taskId: TaskId, relatedId: TaskId) => typedError<null, CommandError>(invoke("add_task_relation", { taskId, relatedId })),
		/**  Removes the related link between two tasks, given in either order. */
		removeTaskRelation: (taskId: TaskId, relatedId: TaskId) => typedError<null, CommandError>(invoke("remove_task_relation", { taskId, relatedId })),
		getTask: (id: TaskId) => typedError<Task & { documents: TaskDocument[] }, CommandError>(invoke("get_task", { id })),
		/**
		 *  What to know of a task before working on it, in at most `limit` characters of JSON: 2,000 to
		 *  24,000, 8,000 by default. `getTask` has its whole history.
		 */
		getTaskContext: (id: TaskId, limit: number | null) => typedError<TaskContext, CommandError>(invoke("get_task_context", { id, limit })),
		listTaskDocuments: (taskId: TaskId) => typedError<TaskDocument[], CommandError>(invoke("list_task_documents", { taskId })),
		/**  Read up to 16,000 Unicode code points, starting at zero by default. */
		getTaskDocument: (id: DocumentId, offset: number | null, limit: number | null) => typedError<TaskDocumentPart, CommandError>(invoke("get_task_document", { id, offset, limit })),
		/**
		 *  The files attached to a task, in the order they were uploaded; people's apps read each
		 *  at `/api/chat/attachments/<id>`.
		 */
		listTaskAttachments: (taskId: TaskId) => typedError<TaskAttachment[], CommandError>(invoke("list_task_attachments", { taskId })),
		/**
		 *  Attaches files uploaded for it (`POST /api/chat/attachments`) to a task, which keeps
		 *  them apart from the chat; returns the task's files.
		 */
		attachToTask: (taskId: TaskId, attachments: ChatAttachmentId[]) => typedError<TaskAttachment[], CommandError>(invoke("attach_to_task", { taskId, attachments })),
		/**  Removes a file from a task and deletes it. */
		removeTaskAttachment: (taskId: TaskId, attachmentId: ChatAttachmentId) => typedError<null, CommandError>(invoke("remove_task_attachment", { taskId, attachmentId })),
		/**  Creates a `planned` task without dependencies, with its completion criteria. */
		createTask: (task: NewTask) => typedError<Task, CommandError>(invoke("create_task", { task })),
		updateTask: (task: TaskEdit) => typedError<Task, CommandError>(invoke("update_task", { task })),
		/**
		 *  Moves a task, in any status, into another live workspace, keeping its ID, history,
		 *  notes, criteria, refs, and links.
		 */
		moveTask: (id: TaskId, workspaceId: WorkspaceId) => typedError<Task, CommandError>(invoke("move_task", { id, workspaceId })),
		/**
		 *  Asks autopilot to run a paused task marked for it again: its open lane goes on, or else a
		 *  new one starts. The task stays `planned` with `resumeRequestedAt` set until a lane works on it.
		 */
		requestResume: (id: TaskId) => typedError<Task, CommandError>(invoke("request_resume", { id })),
		/**  Pauses an `in_progress` or `in_review` task by returning it to `planned`. */
		pauseTask: (id: TaskId) => typedError<Task, CommandError>(invoke("pause_task", { id })),
		/**
		 *  Makes a `planned`, `in_progress`, or `in_review` task wait until `until`: it is paused
		 *  (`planned`) until then and returns on its own to the status it had, also after a
		 *  restart of the server. A task that already waits gets the new time. `reason`, if given,
		 *  is kept with the progress note the wait records.
		 */
		waitTask: (id: TaskId, until: Timestamp, reason: string | null) => typedError<Task, CommandError>(invoke("wait_task", { id, until, reason })),
		/**
		 *  Ends the wait of a task now: it returns to the status it had when the wait began, as
		 *  when the time passes.
		 */
		endWait: (id: TaskId) => typedError<Task, CommandError>(invoke("end_wait", { id })),
		/**
		 *  Stores what the user wrote about the outcome of a `done` task, for reviews. The note
		 *  is trimmed; an empty one clears it, except for a task that was not adopted, whose note
		 *  is its required conclusion.
		 */
		setCompletionNote: (id: TaskId, note: string) => typedError<Task, CommandError>(invoke("set_completion_note", { id, note })),
		/**
		 *  Reopens a `done` task that was completed or concluded by mistake: it becomes `planned`
		 *  again, paused if it was started, so Start (or Resume) continues the work on its branch.
		 *  Its resolution, completion note, and `merged_with` are cleared; `reason`, required, is
		 *  kept as a progress note with the earlier outcome, and the timeline records the
		 *  reopening. Rejected while a task that depends on it has started: it built on the
		 *  outcome, which Set outcome corrects instead.
		 */
		reopenTask: (id: TaskId, reason: string) => typedError<Task, CommandError>(invoke("reopen_task", { id, reason })),
		/**
		 *  Corrects how a `done` task ended without reopening it: `resolution` replaces its
		 *  resolution and `note`, required, its completion note; the earlier outcome is kept as
		 *  a progress note. Merged needs a recorded merge, its own pull request's or the one it
		 *  shipped with; for work another task or pull request shipped, use
		 *  `complete_task_merged_with`. Every outcome of a done task releases its dependents alike.
		 */
		setTaskOutcome: (id: TaskId, resolution: TaskResolution, note: string) => typedError<Task, CommandError>(invoke("set_task_outcome", { id, resolution, note })),
		/**
		 *  Checks (`met`) or unchecks a manual completion criterion of a task that is not done,
		 *  with what shows it; blank evidence is none. A task in progress whose criteria are then
		 *  all met awaits completion until it is completed.
		 */
		checkCriterion: (taskId: TaskId, criterionId: CriterionId, met: boolean, evidence: string | null) => typedError<Task, CommandError>(invoke("check_criterion", { taskId, criterionId, met, evidence })),
		/**
		 *  Resolves an open blocker or withdraws a decision in force; `note` says how or why, and
		 *  blank is none. Rejected for a note that is already closed and for a progress note.
		 */
		closeNote: (taskId: TaskId, noteId: number, note: string | null) => typedError<Task, CommandError>(invoke("close_note", { taskId, noteId, note })),
		/**  Archives the task while preserving its history. */
		deleteTask: (id: TaskId) => typedError<null, CommandError>(invoke("delete_task", { id })),
		/**
		 *  Archives every `done` (completed or concluded) task of a live workspace in one go, as
		 *  [`delete_task`] does for one task, keeping their history; returns how many were
		 *  archived.
		 */
		deleteDoneTasks: (workspaceId: WorkspaceId) => typedError<number, CommandError>(invoke("delete_done_tasks", { workspaceId })),
		/**
		 *  Brings an archived task of a live workspace back with its dependencies; its worktree,
		 *  removed when it was deleted, is not recreated.
		 */
		restoreTask: (id: TaskId) => typedError<Task, CommandError>(invoke("restore_task", { id })),
		/**
		 *  Deletes an archived task for good with its history, commit records, and links; a task
		 *  that is not archived is rejected.
		 */
		purgeTask: (id: TaskId) => typedError<null, CommandError>(invoke("purge_task", { id })),
		/**  Adds a prerequisite, pausing a blocked active task when confirmed. */
		addDependency: (taskId: TaskId, dependsOn: TaskId, confirmPause: boolean) => typedError<DependencyOutcome, CommandError>(invoke("add_dependency", { taskId, dependsOn, confirmPause })),
		removeDependency: (taskId: TaskId, dependsOn: TaskId) => typedError<null, CommandError>(invoke("remove_dependency", { taskId, dependsOn })),
		/**  Starts a ready task and records the supplied reason and references. */
		startTask: (id: TaskId, reason: string | null, refs: string[] | null) => typedError<Task, CommandError>(invoke("start_task", { id, reason, refs })),
		/**  Completes a task after its manual criteria and URL checks succeed. */
		completeTask: (id: TaskId, note: string | null, refs: string[] | null) => typedError<Task, CommandError>(invoke("complete_task", { id, note, refs })),
		/**  Records the conclusion of work or identifies the completed task that shipped it. */
		concludeTask: (id: TaskId, note: string, outcome: "not_adopted" | "shipped_with" | null, shippedWith: number | null) => typedError<Task, CommandError>(invoke("conclude_task", { id, note, outcome, shippedWith })),
		mcpServerInfo: () => invoke<McpServerInfo>("mcp_server_info"),
		/**  Lists live OAuth connections and the MCP URL to paste into a chat app. */
		listConnectedApps: () => typedError<ConnectedApps, CommandError>(invoke("list_connected_apps")),
		/**  Disconnects an app by revoking its whole token family. */
		revokeConnectedApp: (grantId: OAuthGrantId) => typedError<null, CommandError>(invoke("revoke_connected_app", { grantId })),
		/**
		 *  Tasks of every workspace that reached a milestone or got a commit from midnight of the
		 *  day `from` to midnight after the day `to` (both `YYYY-MM-DD`) in the review time zone
		 *  of the server, archived ones included, ordered by outcome, then by time. The caller
		 *  picks the days, such as those of a week, a month, or a year.
		 */
		reviewPeriod: (from: string, to: string) => typedError<ReviewPeriodEntries, CommandError>(invoke("review_period", { from, to })),
		/**
		 *  The review of a period rendered as Markdown, in full or brief, or CSV, as the web app, the MCP tool
		 *  `review_report`, and `toodo review` show it; see [`ReviewReportRequest`].
		 */
		reviewReport: (request: ReviewReportRequest) => typedError<ReviewReport, CommandError>(invoke("review_report", { request })),
		/**
		 *  The summary an agent wrote of a period, judged in the review time zone of the server,
		 *  with what changed in the period since; `null` when none was written.
		 */
		getReviewSummary: (request: ReviewSummaryRequest) => typedError<ReviewSummary | null, CommandError>(invoke("get_review_summary", { request })),
		/**  The time zone reviewed periods are judged in. */
		getReviewTimeZone: () => typedError<ReviewTimeZone, CommandError>(invoke("get_review_time_zone")),
		/**
		 *  Sets the IANA time zone (e.g. `Europe/Berlin`) reviewed periods are judged in, on
		 *  every device and for MCP and `toodo review`; `null` or blank goes back to the
		 *  server's own.
		 */
		setReviewTimeZone: (timeZone: string | null) => typedError<ReviewTimeZone, CommandError>(invoke("set_review_time_zone", { timeZone })),
		/**  The saved reviews, the most recently saved first. */
		listReviewSnapshots: () => typedError<ReviewSnapshotSummary[], CommandError>(invoke("list_review_snapshots")),
		/**  The saved review `id` exactly as it was saved. */
		getReviewSnapshot: (id: ReviewSnapshotId) => typedError<ReviewSnapshot, CommandError>(invoke("get_review_snapshot", { id })),
		/**  Deletes the saved review `id`. */
		deleteReviewSnapshot: (id: ReviewSnapshotId) => typedError<null, CommandError>(invoke("delete_review_snapshot", { id })),
		getBackupSettings: () => invoke<BackupSettings>("get_backup_settings"),
		/**  Whether the latest automatic backup failed, and why. */
		getBackupStatus: () => invoke<BackupStatus>("get_backup_status"),
		/**
		 *  Saves the automatic backup settings, then writes an automatic backup if one is now
		 *  due. A backup directory in the settings is created if needed and must be writable.
		 */
		saveBackupSettings: (settings: BackupSettings) => typedError<BackupSettings, CommandError>(invoke("save_backup_settings", { settings })),
		/**  Backups in Toodo's backup directory, newest first. */
		listBackups: () => typedError<BackupEntry[], CommandError>(invoke("list_backups")),
		/**
		 *  Replaces all data with the backup named `name` in Toodo's backup directory (see
		 *  [`list_backups`]). The current data is first saved as a pre-restore backup, which is
		 *  returned.
		 */
		restoreBackup: (name: string) => typedError<BackupEntry, CommandError>(invoke("restore_backup", { name })),
		/**
		 *  The latest messages of `place` before `before` (the latest of all without it), and what
		 *  the agent is doing.
		 */
		listChat: (place: ChatPlace, before: number | null) => typedError<ChatView, CommandError>(invoke("list_chat", { place, before })),
		/**
		 *  The message `id`, with the channel and thread it was written in; a missing one fails
		 *  with `chatMessageNotFound`.
		 */
		getChatMessage: (id: ChatMessageId) => typedError<ChatMessage, CommandError>(invoke("get_chat_message", { id })),
		/**
		 *  Sends a person's message to the agent in `place`, a channel or an open thread, with the
		 *  files uploaded for it (`POST /api/chat/attachments`); `body` may be blank when there are
		 *  files. `client_id` names it, so sending it again after a lost answer stores it once.
		 *  `reply_to` names the message in the same place it replies to, which may be deleted by now.
		 */
		sendChatMessage: (place: ChatPlace, body: string, clientId: string, attachments: ChatAttachmentId[], replyTo: ChatMessageId | null) => typedError<ChatMessage, CommandError>(invoke("send_chat_message", { place, body, clientId, attachments, replyTo })),
		/**
		 *  Chooses the action `key` on the agent's message `message_id`: the agent gets the choice
		 *  as a person's message with the action's label. A message takes one choice. `client_id`
		 *  names the click, so sending it again stores it once. Returns the person's message.
		 */
		chooseChatAction: (messageId: ChatMessageId, key: string, clientId: string) => typedError<ChatMessage, CommandError>(invoke("choose_chat_action", { messageId, key, clientId })),
		/**
		 *  Saves `answers` as the draft of the form on the agent's message `message_id`, replacing
		 *  the earlier draft, so every device reopens the form with them. Fails once the agent
		 *  closed the message's actions. Returns the agent's message.
		 */
		saveChatFormDraft: (messageId: ChatMessageId, answers: ChatFormAnswer[]) => typedError<ChatMessage, CommandError>(invoke("save_chat_form_draft", { messageId, answers })),
		/**
		 *  Submits `answers`, one for every item, to the form on the agent's message `message_id`:
		 *  the agent gets them as a person's message with `formOf`. A form takes a new submission,
		 *  which replaces the earlier one, until the agent closes the message's actions. `client_id`
		 *  names the submission, so sending it again stores it once. `note` is what the person adds to
		 *  the whole submission, or `null` for nothing. Returns the person's message.
		 */
		submitChatForm: (messageId: ChatMessageId, answers: ChatFormAnswer[], clientId: string, note: string | null) => typedError<ChatMessage, CommandError>(invoke("submit_chat_form", { messageId, answers, clientId, note })),
		/**
		 *  Closes the form on the agent's message `message_id` without answering it: the agent gets
		 *  a person's message with `formOf` and no answers, and the message's actions close, so the
		 *  form takes no further answers. `client_id` names the closing, so sending it again stores
		 *  it once. Returns the person's message.
		 */
		dismissChatForm: (messageId: ChatMessageId, clientId: string) => typedError<ChatMessage, CommandError>(invoke("dismiss_chat_form", { messageId, clientId })),
		/**
		 *  The messages matching `query` (every word, as a case-insensitive substring), best match
		 *  first; `place` keeps to a channel with its threads, or one thread.
		 */
		searchChat: (query: string, place: ({ channel: ChatChannelId }) & { thread?: never } | ({ thread: ChatThreadId }) & { channel?: never } | null) => typedError<ChatSearchHit[], CommandError>(invoke("search_chat", { query, place })),
		/**  Records that people read `place` up to message `up_to`, which clears its unread count. */
		markChatRead: (place: ChatPlace, upTo: ChatMessageId) => typedError<null, CommandError>(invoke("mark_chat_read", { place, upTo })),
		/**  Every channel, in the order people set (new ones last), with its unread count. */
		listChatChannels: () => typedError<ChatChannel[], CommandError>(invoke("list_chat_channels")),
		/**  Makes a channel; its name is shown after `#`, which it may start with. */
		createChatChannel: (name: string) => typedError<ChatChannel, CommandError>(invoke("create_chat_channel", { name })),
		/**  Renames a channel or turns its notifications on or off. */
		updateChatChannel: (id: ChatChannelId, edit: ChatChannelEdit) => typedError<ChatChannel, CommandError>(invoke("update_chat_channel", { id, edit })),
		/**
		 *  Puts the channels in the order `ids` names, each once; a channel it leaves out keeps its
		 *  place after them. Returns every channel in the new order.
		 */
		reorderChatChannels: (ids: ChatChannelId[]) => typedError<ChatChannel[], CommandError>(invoke("reorder_chat_channels", { ids })),
		/**
		 *  Deletes a channel other than the default room (channel 1) for good, with its threads,
		 *  messages, and their attachments.
		 */
		deleteChatChannel: (id: ChatChannelId) => typedError<null, CommandError>(invoke("delete_chat_channel", { id })),
		/**
		 *  Deletes a person's own message for good, with its attachments. The agent's and the
		 *  system's messages, and a message that records a choice, are refused
		 *  (`chatMessageNotDeletable`).
		 */
		deleteChatMessage: (id: ChatMessageId) => typedError<null, CommandError>(invoke("delete_chat_message", { id })),
		/**  The threads `filter` selects, the latest active first. */
		listChatThreads: (filter: ChatThreadFilter) => typedError<ChatThread[], CommandError>(invoke("list_chat_threads", { filter })),
		/**  Opens a thread under a channel, following a task if one is given. */
		createChatThread: (thread: NewChatThread) => typedError<ChatThread, CommandError>(invoke("create_chat_thread", { thread })),
	};
}

export type Commands = ReturnType<typeof makeCommands>;

/** The events, received through `listen`. */
export function makeEvents(listen: Listen) {
	function makeEvent<T>(name: string) {
		return {
			listen: (cb: (event: { event: string; id: number; payload: T }) => void) => listen<T>(name, cb),
		};
	}
	return {
		tasksChanged: makeEvent<TasksChanged>("tasks-changed"),
		workspacesChanged: makeEvent<WorkspacesChanged>("workspaces-changed"),
		taskStatusChanged: makeEvent<TaskStatusChanged>("task-status-changed"),
		taskReady: makeEvent<TaskReady>("task-ready"),
		chatChanged: makeEvent<ChatChanged>("chat-changed"),
		chatTyping: makeEvent<ChatTyping>("chat-typing"),
		chatActivity: makeEvent<ChatActivityChanged>("chat-activity"),
		appLanguageChanged: makeEvent<AppLanguageChanged>("app-language-changed"),
		reviewSummaryChanged: makeEvent<ReviewSummaryChanged>("review-summary-changed"),
	};
}

export type Events = ReturnType<typeof makeEvents>;

/* Types */
export type AppInfo = {
	name: string,
	version: string,
};

/**  A language the web app's screens can be in. */
export type AppLanguage = "en" | "ko";

/**
 *  What deleting moved to the archive: workspaces, archived with their tasks, and tasks of
 *  live workspaces, each ordered by ID.
 */
export type Archive = {
	workspaces: Workspace[],
	tasks: Task[],
};

/**  A backup in Toodo's backup directory. */
export type BackupEntry = {
	path: string,
	kind: BackupKind,
	createdAt: Timestamp,
	sizeBytes: number,
};

/**  An automatic backup that failed, and why. */
export type BackupFailure = {
	at: Timestamp,
	message: string,
};

export type BackupKind = "automatic" | "preRestore" | "preMigration";

export type BackupSettings = {
	enabled: boolean,
	intervalHours: number,
	/**  Number of automatic backups kept; older ones are deleted. */
	keep: number,
	/**
	 *  Absolute path of the directory backups are written to, e.g. on another disk;
	 *  `null` (or empty) keeps them in the data directory.
	 */
	directory?: string | null,
};

/**  How automatic backups have gone since the server started. */
export type BackupStatus = {
	/**  The latest automatic backup failed; cleared once one succeeds again. */
	lastFailure: BackupFailure | null,
};

/**
 *  A choice offered on the agent's message, shown as a button. A person's click comes back
 *  to the agent with `key`.
 */
export type ChatAction = {
	/**  What the agent gets back when this is chosen, e.g. `approve`; unique in the message. */
	key: string,
	/**  What the button says. */
	label: string,
	style?: ChatActionStyle,
};

/**
 *  How an action's button looks: plain (`default`), the suggested choice (`primary`), or a
 *  destructive one (`danger`).
 */
export type ChatActionStyle = "default" | "primary" | "danger";

/**
 *  What the agent is doing while it works, as Dori's supervisor reads it from the agent's session: `doing`, the kind
 *  of work, which the app names in its own language, and `step`, the to-do the agent marked under way, in the words
 *  the agent wrote it in (Dori's language), when it has one that reads as plain words. `text` is the newest item of
 *  the agent's current turn in its own words, as a working lane's line on the Agents page shows it: for a reply, its
 *  newest non-empty line; for a tool call, its one-line title. None holds a command, a path, or an event name; `text`
 *  is absent when the item has no such words and from an older supervisor.
 */
export type ChatActivity = {
	doing: ChatActivityDoing,
	step: string | null,
	text?: string,
};

/**  The agent's activity changed: unset once it stopped working or the supervisor stopped saying. */
export type ChatActivityChanged = {
	activity: ChatActivity | null,
};

/**
 *  The kind of work the agent is doing: thinking, writing its answer, reading files or the web, editing files,
 *  running a command, reading or answering the owner's messages, working with lanes or Toodo tasks, handing work to
 *  subagents, or something else (`working`).
 */
export type ChatActivityDoing = "thinking" | "writing" | "reading" | "searching" | "editing" | "running" | "messages" | "replying" | "lanes" | "tasks" | "delegating" | "working";

/**  How the app shows the agent: the name and avatar the server is configured with. */
export type ChatAgent = {
	name: string,
	/**  An `https` URL or a path on the server. */
	avatarUrl: string | null,
};

/**
 *  A file uploaded to the chat. People's apps read it at
 *  `/api/chat/attachments/<id>`, the agent at `/mcp/attachments/<id>`.
 */
export type ChatAttachment = {
	id: ChatAttachmentId,
	name: string,
	contentType: string,
	/**  Bytes. */
	size: number,
};

export type ChatAttachmentId = number;

/** A file attached to a task. */
export type TaskAttachment = ChatAttachment & {
	/**
	 *  Set when the agent attached a text that the task also has as a document of the same name; the app
	 *  lists it there only. Unset for every other file, and by servers older than the field.
	 */
	storedAsDocument?: boolean,
};

/**  Who wrote a chat message: a person in the app, the agent connected over MCP, or Toodo. */
export type ChatAuthor = "user" | "agent" | "system";

/**
 *  The chat got a message, a channel or thread changed, people read some of it, or the
 *  agent's receipts on a message changed.
 */
export type ChatChanged = null;

/**  A channel of the chat. */
export type ChatChannel = {
	id: ChatChannelId,
	name: string,
	/**  Whether the agent's messages in it and its threads notify devices. */
	push: boolean,
	createdAt: Timestamp,
	/**
	 *  Messages of the agent and Toodo not read yet, in it and its threads that follow no task
	 *  and are not archived.
	 */
	unread: number,
};

/**  What changes on a channel; an omitted or `null` field stays. */
export type ChatChannelEdit = {
	name?: string | null,
	/**  Whether the agent's messages in the channel notify devices. */
	push?: boolean | null,
};

export type ChatChannelId = number;

/**  The action a person chose on the agent's message, and the person's message recording it. */
export type ChatChoice = {
	key: string,
	at: Timestamp,
	choiceId: ChatMessageId,
};

/**
 *  Questions the agent asks together on its message, answered in one dialog: each item is a
 *  question with numbered options, the suggested one, and optionally a free-text answer.
 */
export type ChatForm = {
	/**  What the form is about, shown on its card and at the head of its dialog. */
	title: string,
	/**  1 to 30 items, in the order they are asked. */
	items: ChatFormItem[],
};

/**  One answer on a form: the 1-based `choice` of an option, or the free `text`; never both. */
export type ChatFormAnswer = {
	/**  The item's `id`. */
	item: string,
	choice: number | null,
	text: string | null,
};

/**  A labelled paragraph that explains a form item, such as its background or impact. */
export type ChatFormDetail = {
	label: string,
	text: string,
};

/**  One question of a form. */
export type ChatFormItem = {
	/**  Unique in the form, such as `D1`: 1 to 16 letters, digits, `_`, or `-`. */
	id: string,
	question: string,
	details: ChatFormDetail[],
	/**  Up to 9 options; none only when the item takes a text answer (`allowText`) and suggests nothing. */
	options: string[],
	/**  The description shown under each option, entry i for option i, or `null` for an option without one:
	 * as long as `options` when given, and omitted when no option has a description. */
	optionDescriptions?: (string | null)[],
	/**  The suggested option, 1-based. */
	recommend: number | null,
	/**  Whether a free-text answer is taken in place of an option. */
	allowText: boolean,
	/**  Whether the text answer is a one-time value, such as a login code: only on an item without options. It is in no
	 * draft or message body, and its submission holds it only until the form closes; the text is empty from then on.
	 * Omitted when it is not. */
	oneTime?: boolean,
};

/**  The form on the agent's message, with what people saved and submitted on it. */
export type ChatFormState = {
	form: ChatForm,
	/**  The answers saved and not necessarily submitted, shared by every device. */
	draft: ChatFormAnswer[],
	draftAt: Timestamp | null,
	/**  The newest submission and the person's message recording it. */
	submitted: ChatFormSubmission | null,
	/**  What the agent tells people while the form takes answers, as plain text, such as that it went on without
	 * them; `null` when nothing. Older servers send none. */
	notice?: string | null,
};

/**  A person's message that submitted a form: the agent's message and the answers. */
export type ChatFormOf = {
	messageId: ChatMessageId,
	answers: ChatFormAnswer[],
	/**  What the person added to the whole submission, or `null` when nothing. */
	note: string | null,
};

/**  A submission of a form. */
export type ChatFormSubmission = {
	at: Timestamp,
	answerId: ChatMessageId,
	answers: ChatFormAnswer[],
	/**  What the person added to the whole submission, or `null` when nothing. */
	note: string | null,
};

/**
 *  What the agent decided on its own message when no person answered: the key of the action it
 *  chose and the answer it sent, either of which may be unset.
 */
export type ChatDecided = {
	key: string | null,
	note: string | null,
};

/**  The agent's message and the key of the action a person's message chose. */
export type ChatChoiceOf = {
	messageId: ChatMessageId,
	key: string,
};

/**  The message a person's message replies to, with what it says; `original` is `null` once it was deleted. */
export type ChatReplyTo = {
	messageId: ChatMessageId,
	original: { author: ChatAuthor, body: string } | null,
};

/**
 *  A chat message. The receipts are set only on a person's messages: when the agent
 *  received it, acknowledged it, and handled it with a reply or a task.
 */
export type ChatMessage = {
	id: ChatMessageId,
	/** The original client ID, when the sender supplied one. */
	readonly clientId?: string,
	channelId: ChatChannelId,
	/**  The thread it is in; unset for a message in the channel itself. */
	threadId: ChatThreadId | null,
	author: ChatAuthor,
	body: string,
	at: Timestamp,
	deliveredAt: Timestamp | null,
	ackedAt: Timestamp | null,
	handledAt: Timestamp | null,
	handledReplyId: ChatMessageId | null,
	handledTaskId: TaskId | null,
	/**  A person's message the agent neither handled nor answered in time. */
	overdue: boolean,
	/**  The choices the agent offers on its message, shown as buttons. */
	actions: ChatAction[],
	/**
	 *  The action a person chose on the agent's message: the newest of `choices`. A message
	 *  takes no other unless it is `changeable` and its actions are not closed.
	 */
	chosen: ChatChoice | null,
	/**  Every choice made on the agent's message, oldest first. */
	choices: ChatChoice[],
	/**  Whether a person may change the choice until the agent closes the actions. */
	changeable: boolean,
	/**  When the agent closed the actions: the message takes no choice since. */
	actionsClosed: { at: Timestamp } | null,
	/**
	 *  What the agent decided itself on its message when no person answered, recorded as it closed the
	 *  actions. Optional for older servers; this server always sends it, `null` unless the agent decided.
	 */
	readonly decided?: ChatDecided | null,
	/**  The form the agent asks on its message; it takes answers until the actions are closed. */
	form: ChatFormState | null,
	/**  On a person's message that submits a form: the agent's message and the answers. */
	formOf: ChatFormOf | null,
	/**  On a person's message that records a choice: the agent's message and the action. */
	choiceOf: ChatChoiceOf | null,
	/**  On a person's message that replies to another: that message. A server older than replies leaves it out. */
	readonly replyTo?: ChatReplyTo | null,
	attachments: ChatAttachment[],
};

export type ChatMessageId = number;

/**
 *  Where a message is: a channel itself (`{ "channel": 1 }`) or one of its threads
 *  (`{ "thread": 3 }`).
 */
export type ChatPlace = ({ channel: ChatChannelId }) & { thread?: never } | ({ thread: ChatThreadId }) & { channel?: never };

/**  A message a search found, with the name of its channel and the title of its thread. */
export type ChatSearchHit = {
	message: ChatMessage,
	channelName: string,
	threadTitle: string | null,
};

/**  A thread under a channel, which may follow a task. */
export type ChatThread = {
	id: ChatThreadId,
	channelId: ChatChannelId,
	title: string,
	taskId: TaskId | null,
	status: ChatThreadStatus,
	createdAt: Timestamp,
	/**  Set while it is closed. */
	closedAt: Timestamp | null,
	/**  Messages of the agent and Toodo in it not read yet. */
	unread: number,
	lastMessageAt: Timestamp | null,
	/**  Its latest message on one line, cut short; e.g. the latest status a lane reported. */
	lastMessage: string | null,
	/**
	 *  Set while the agent waits on the people's answer in it, such as a decision or a request;
	 *  it is listed first then, and its task needs an answer.
	 */
	awaitingAt: Timestamp | null,
	/**
	 *  What the agent waits on in it, on one line, such as the question of the decision it
	 *  asked; set only while it waits and said what on. Later messages leave it.
	 */
	awaitingQuestion: string | null,
	/**
	 *  What the agent working in it is doing, on one line, as it last said; posts leave it. A server older than
	 *  the status line leaves it out.
	 */
	statusLine?: string | null,
	/**  When the status line was set; unset with it. */
	statusLineAt?: Timestamp | null,
};

/**
 *  What changes on a thread; an omitted or `null` field stays. `unlinkTask` drops its task
 *  and cannot go with `taskId`.
 */
export type ChatThreadEdit = {
	title?: string | null,
	status?: ChatThreadStatus | null,
	taskId?: TaskId | null,
	unlinkTask?: boolean,
};

/**  Which threads to list: of a channel, of a task, or all. */
export type ChatThreadFilter = {
	channelId?: ChatChannelId | null,
	taskId?: TaskId | null,
};

export type ChatThreadId = number;

/**  Whether a thread takes messages: open, or closed until it is reopened. */
export type ChatThreadStatus = "open" | "closed";

/**
 *  The agent started or stopped writing a message in `place`: `until` is when it counts as
 *  stopped unless it says so again, unset once it stopped or posted there.
 */
export type ChatTyping = {
	place: ChatPlace,
	until: Timestamp | null,
};

/**  The latest messages of the chat and what the agent is doing. */
export type ChatView = {
	agent: ChatAgent,
	/**  Oldest first. */
	messages: ChatMessage[],
	/**  Whether messages before the first one remain. */
	hasEarlier: boolean,
	/**
	 *  Until when the agent said it is writing in this place; unset when it posted here since
	 *  or never said.
	 */
	typingUntil: Timestamp | null,
	/**  What the agent is doing now, the same in every place; unset when it is not working or nobody said. */
	activity: ChatActivity | null,
};

/**  How a completion criterion is checked: by hand (`manual`) or by Toodo. */
export type CheckKind = 
/**  Checked by the user or an agent, with evidence. */
"manual" | 
/**  A GET of `target`, an http(s) URL, succeeds. */
"url";

/**  Who checked a criterion last. */
export type CheckedBy = "user" | "agent" | "toodo";

export type CommandError = {
	kind: CommandErrorKind,
	code: CommandErrorCode,
	message: string,
};

/**
 *  What went wrong, as a stable machine-readable code. The RPC endpoint and the MCP tools
 *  return the same codes, so the web app and agents can react to a code instead of the
 *  message text. Each code belongs to one [`CommandErrorKind`]; the generic codes named
 *  after a kind cover failures without a more specific code.
 */
export type CommandErrorCode = 
/**  An argument is malformed. */
"invalidInput" | 
/**
 *  The request body does not match the command's parameters, e.g. after the server
 *  was updated and the web app was not reloaded.
 */
"invalidArguments" | 
/**  A referenced object does not exist. */
"notFound" | 
/**  No command or tool has this name. */
"unknownCommand" | "workspaceNotFound" | "taskNotFound" | "criterionNotFound" | "dependencyNotFound" | "relationNotFound" | "runNotFound" | "chatMessageNotFound" | "chatChannelNotFound" | "chatThreadNotFound" | 
/**  The request breaks a rule. */
"rejected" | 
/**
 *  Only a person's own chat message can be deleted, not the agent's or the system's, nor
 *  one that records a choice.
 */
"chatMessageNotDeletable" | 
/**  The dependency would make the task DAG cyclic or make a task depend on itself. */
"dependencyCycle" | 
/**  The task cannot move to the requested status from its current one. */
"invalidTransition" | 
/**  A prerequisite of the task is not done yet. */
"dependenciesNotDone" | 
/**  The caller may not use this tool, e.g. a chat app connected over OAuth. */
"notPermitted" | 
/**  Dori does not run or answer, so whether the task's lane stopped, or goes on, is not known. */
"laneUnavailable" | 
/**  The machine of the task's lane is not connected. */
"laneUnreachable" | 
/**  The task's lane did not confirm that it stopped. */
"laneNotPaused" | 
/**  The task's lane did not go on. */
"laneNotResumed" | 
/**  The task's lane claimed done and waits for its merge, so there is no work to pause. */
"laneFinished" | 
/**  An external tool failed. */
"external" | 
/**  The server failed. */
"internal" | 
/**  The database failed or holds data the server cannot read. */
"storageFailed" | 
/**  The command stopped unexpectedly on the server; the details are in the server log. */
"commandPanicked";

export type CommandErrorKind = 
/**  An argument is malformed, e.g. a relative path or an empty title. */
"invalidInput" | 
/**  A referenced workspace or task does not exist. */
"notFound" | 
/**
 *  An external tool reported an error, e.g. git could not clone a repository or the
 *  path is not inside a git repository.
 */
"external" | 
/**
 *  The request is well-formed but breaks a rule, e.g. a dependency cycle or a
 *  forbidden status transition.
 */
"rejected" | 
/**  The database failed or holds data the app cannot read. */
"internal";

export type CommitRecord = {
	taskId: TaskId,
	sha: string,
	message: string,
	author: string,
	/**  Commit timestamp in seconds since the Unix epoch. */
	committedAt: number,
};

/**  How work ends without completing its own criteria. */
export type ConcludeOutcome = "not_adopted" | "shipped_with";

/**  A live app connection shown in Settings. */
export type ConnectedApp = {
	grantId: OAuthGrantId,
	clientName: string | null,
	clientId: string,
	scopes: string,
	createdAt: Timestamp,
	lastUsedAt: Timestamp | null,
};

export type ConnectedApps = {
	publicMcpUrl: string | null,
	apps: ConnectedApp[],
};

/**  A completion criterion of a task. */
export type Criterion = {
	id: CriterionId,
	text: string,
	kind: CheckKind,
	/**  The HTTP URL to check; absent for manual criteria. */
	target: string | null,
	state: CriterionState,
	/**  What showed the last check's result, or why it failed. */
	evidence: string | null,
	checkedBy: CheckedBy | null,
	checkedAt: Timestamp | null,
};

export type CriterionId = number;

/**
 *  A completion criterion given when creating or editing a task: an existing one by `id`
 *  (only when editing), or a new one.
 */
export type CriterionInput = {
	/**
	 *  An existing criterion of the task, which keeps its state unless its kind or
	 *  target changes; omit it for a new criterion. `{"id": N}` alone keeps criterion N
	 *  as it is.
	 */
	id?: CriterionId | null,
	/**
	 *  What has to hold, in words, e.g. `The server answers /health`. Required for a new
	 *  criterion; the stored text when omitted with `id`.
	 */
	text?: string | null,
	/**  Required for a new criterion; the stored kind when omitted with `id`. */
	kind?: CheckKind | null,
	/**
	 *  The http(s) URL of a `url` criterion or the shell command of a `command`
	 *  criterion; omit it for other kinds. With `id`, the stored target when omitted and
	 *  the kind stays the same.
	 */
	target?: string | null,
};

export type CriterionState = "pending" | "met" | 
/**  The last HTTP check failed; completion checks it again. */
"failed";

/**  What adding a prerequisite in the app did. */
export type DependencyOutcome = 
/**
 *  The dependency was added, pausing the task if it blocks it and the pause was
 *  confirmed.
 */
"added" | 
/**
 *  The prerequisite would pause the task, which is in progress; nothing was added.
 *  Ask the user, then add it again with the pause confirmed.
 */
"confirm_pause";

/**  The expected size of a task. */
export type Estimate = {
	unit: EstimateUnit,
	/**
	 *  Greater than 0 and at most 10000, e.g. 1.5; never NaN or infinite.
	 */
	amount: number,
};

/**
 *  The unit of time an estimate counts, compared with the time the task spends in
 *  progress or in review. A day is 24 hours, a week 7 days, and a month 30 days.
 */
export type EstimateUnit = "hours" | "days" | "weeks" | "months";

/**
 *  An input or resize sent on a web terminal lease
 *  (`POST /api/lanes/:key/terminal/:id/actions`), or the browser's `credit` for output it
 *  rendered, or `close`. `input` and `resize` share one sequence: the first is `seq` 1 and
 *  each next one adds 1; the one just applied may come again (answered without applying it
 *  twice), any other number closes the lease. `bytesB64` is base64 of at most
 *  `LANE_TERMINAL_INPUT_MAX_BYTES` bytes; `through` is the offset just past the last
 *  output byte rendered (see `LaneTerminalEvent` `data`). A watch lease never sends input.
 *  Its `resize`, like the size it opened at, fits the pane to the watch's room, the latest
 *  room winning; while a writer holds the lane it is ignored, not applied later. `scroll`
 *  scrolls the agent's own history while its terminal is on the alternate screen: `lines`
 *  (a nonzero integer of at most
 *  `LANE_WATCH_SCROLL_MAX_LINES`) wheel steps toward older output when negative, newer when
 *  positive. It is not part of the input sequence.
 */
export type LaneTerminalAction =
	| { type: "input", seq: number, bytesB64: string }
	| { type: "resize", seq: number, cols: number, rows: number }
	| { type: "scroll", lines: number }
	| { type: "credit", through: number }
	| { type: "close" };

/**
 *  Why a web terminal stream ended: `closed` by the browser, the lease `expired`, the
 *  caller's access was `revoked`, the lane or its task changed (`lane`), the terminal
 *  connection was `lost` (hc EOF or the supervisor restarted), or output `overflow`ed the
 *  credit window. Nothing is replayed after any of them: control starts afresh.
 */
export type LaneTerminalCloseReason = "closed" | "expired" | "revoked" | "lane" | "lost" | "overflow" | "ended";

/**
 *  An event of a web terminal stream (`GET /api/lanes/:key/terminal`, server-sent events
 *  whose event name is `type` and whose data is the JSON of the whole event). `ready`
 *  comes once, when the terminal is attached; `data` carries output bytes in order, `offset`
 *  counting from 0 on this lease, the first ones repainting the screen; `size` reports
 *  the lane terminal's size before the first data when known and on every resize; `closed`
 *  comes last.
 */
export type LaneTerminalEvent =
	| { type: "ready" }
	| { type: "size", cols: number, rows: number }
	| { type: "data", offset: number, bytesB64: string }
	| { type: "closed", reason: LaneTerminalCloseReason };

/**
 *  A reserved web terminal writer (`POST /api/lanes/:key/terminal`): `id` names the lease
 *  in its action route; `ticket`, sent once in the `LANE_TERMINAL_TICKET_HEADER` of the
 *  stream request, opens it, before `expiresAt` (epoch milliseconds).
 */
export type LaneTerminalLease = {
	id: string,
	ticket: string,
	expiresAt: number,
};

/**  The body of `POST /api/lanes/:key/terminal`: the terminal size the browser fits. */
export type LaneTerminalOpen = {
	cols: number,
	rows: number,
};

/**
 *  The answer to `POST /api/tasks/:id/manual-start`: `started` once the lane's agent waits
 *  idle and the task is in progress with the ref `lane:<laneKey>` (the same answer for a
 *  retry with the same request); `held` when no runner has room now (nothing was queued and
 *  the task is unchanged); `unconfirmed` when the launch or its cleanup could not be
 *  confirmed, so another start waits until lane `laneKey` is settled.
 */
export type ManualLaneStartReply =
	| { outcome: "started", task: Task, laneKey: string }
	| { outcome: "held", detail: string }
	| { outcome: "unconfirmed", laneKey: string, detail: string };

/**
 *  The body of `POST /api/tasks/:id/manual-start`, the web app's Start of a planned task:
 *  a lane opens for it with its agent waiting for the owner. `requestId` names this attempt
 *  (`MANUAL_START_REQUEST_ID`); a retry after a lost answer sends the same one.
 */
export type ManualLaneStartRequest = {
	requestId: string,
};

/**
 *  The body of `POST /api/workspaces/:id/lanes`. With `machine`, a label `GET /api/lane-machines`
 *  lists, the lane opens on that machine or not at all; without it, Dori places the lane.
 */
export type WorkspaceLaneStartRequest = ManualLaneStartRequest & { machine?: string };

/**
 *  Why a machine cannot open a lane in a workspace now: its runner is not connected
 *  (`disconnected`), it has no checkout of the workspace's repository (`no-repository`) or no
 *  folder set for new worktrees (`no-worktree-root`), or it has no room (`no-room`). `detail` is
 *  Dori's own wording.
 */
export type LaneMachineBlock = {
	code: "disconnected" | "no-repository" | "no-worktree-root" | "no-room",
	detail: string,
};

/**
 *  The machines a lane without a task can open on in one workspace: `machine` is where it opens
 *  when none is picked, `machines` every machine Dori knows, `blocked` when it cannot open there.
 */
export type WorkspaceLaneMachines = {
	workspace: WorkspaceId,
	machine: string,
	machines: Array<{ label: string, blocked: LaneMachineBlock | null }>,
};

/**
 *  The answer to `POST /api/workspaces/:id/lanes`: the same outcomes as a task's manual start for a
 *  lane the owner works in without a task, which leaves no task behind.
 */
export type WorkspaceLaneStartReply =
	| { outcome: "started", laneKey: string }
	| Exclude<ManualLaneStartReply, { outcome: "started" }>;

/**
 *  The JSON body of the `502` of `POST /api/workspaces/:id/lanes` when the lane did not start:
 *  the new worktree could not be made, or its dependencies not be installed, as `code` says when
 *  it was one of these. No agent runs then, in no other folder either.
 */
export type WorkspaceLaneFailure = {
	code?: "worktree-failed" | "install-failed",
	message: string,
};

/**
 *  Why `POST /api/tasks/:id/manual-start` and `POST /api/workspaces/:id/lanes` can open no lane
 *  at all, though nothing failed: the JSON body of a `503` when the server runs no Dori
 *  supervisor (`no-supervisor`). A task stays as it was; the web app then starts it without a
 *  lane (status only). Any other refusal carries no such code.
 */
export type ManualLaneStartNoLane = {
	code: "no-supervisor",
	message: string,
};

export type McpRejection = {
	reason: McpRejectionReason,
	at: Timestamp,
	/**  How many requests `/mcp` turned away since the server started. */
	count: number,
};

/**  Why `/mcp` turned a request away. */
export type McpRejectionReason = 
/**  No `Authorization` header. */
"no_header" | 
/**  The header is not `Bearer <token>`. */
"not_bearer" | 
/**  A token this server does not accept, e.g. an old or another server's one. */
"wrong_token" | 
/**  The web sign-in token instead of the MCP token. */
"web_token";

export type McpServerInfo = {
	url: string,
	/**  Bearer token agents send in the `Authorization` header. */
	token: string | null,
	/**  Why the server is not running, e.g. its port is taken. */
	error: string | null,
	/**
	 *  Tells this server apart from other Toodo servers; `401` answers from `/mcp` and
	 *  the MCP `serverInfo` name it too.
	 */
	instance: string,
	/**  The last request `/mcp` turned away, from agents here or on SSH machines. */
	lastRejection: McpRejection | null,
	/**  When `/mcp` last let an agent's request through (MCP token or OAuth access token) since the server started; `null` until then. */
	lastAgentAt: Timestamp | null,
};

/**  The thread of a task that has none yet, opened in the default room. */
export type NewChatThread = {
	title: string,
	taskId: TaskId,
};

export type NewTask = {
	workspaceId: WorkspaceId,
	taskType: TaskType,
	title: string,
	description: string,
	estimate: Estimate | null,
	/**  `YYYY-MM-DD`; blank or `null` for none. */
	dueDate: string | null,
	/**  Labels such as a project or goal; none when omitted. */
	labels?: string[],
	/**  Whether to mark the task for autopilot; not marked when omitted. */
	autopilot?: boolean,
	/**  Completion criteria in order; an `id` is not allowed here. */
	criteria: CriterionInput[],
};

export type NewWorkspace = {
	name: string,
	description: string | null,
	repository: string | null,
	/**  The Dori runner the workspace lives on (`local` for the server's host); unset when omitted, blank, or `null`. */
	machine?: string | null,
};

/**  What a note left on a task records. */
export type NoteKind = 
/**  Progress made. */
"progress" | 
/**  Something that stops the work until someone acts on it. */
"blocker" | 
/**  A decision taken, and why. */
"decision";

/**  An OAuth app with an unrevoked grant and a live token. */
export type OAuthGrantId = number;

/**  A merged pull request as GitHub reported it when it completed its task. */
export type PullRequestSnapshot = {
	number: number,
	title: string,
	additions: number,
	deletions: number,
	changedFiles: number,
	/**  The commit the merge put on the base branch. */
	mergeCommitSha: string | null,
	/**  Submitted reviews by anyone but the author of the pull request. */
	reviewCount: number,
	/**  Distinct reviewers other than the author of the pull request. */
	reviewerCount: number,
	firstReviewedAt: Timestamp | null,
};

/**  The file format of a review report. */
export type ReportFormat = 
/**  Markdown, for pasting into a status update or a year-end report. */
"markdown" | 
/**
 *  Markdown for an agent that summarizes the period: the ID, title, and first sentence of
 *  the completion note of each task, and the time of the records. A month, quarter, year, or
 *  custom period of more than 31 days has the summaries written of its weeks, or of a year's
 *  months, and the titles of the tasks none of them covers.
 */
"brief" | 
/**
 *  One row per reviewed task (RFC 4180, CRLF line ends, led by a UTF-8 byte order
 *  mark), for spreadsheets.
 */
"csv";

/**  A task with activity in a reviewed period. */
export type ReviewEntry = {
	pullRequest: PullRequestSnapshot | null,
	task: Task,
	outcome: ReviewOutcome,
	/**  Time of the outcome: the milestone, or the latest commit for `worked_on`. */
	at: Timestamp,
	/**  Commits of the task made in the period, oldest first. */
	commits: CommitRecord[],
	/**
	 *  Whether the task or its workspace was deleted, which archives it; its work still
	 *  counts.
	 */
	archived: boolean,
};

/**
 *  What happened to a task during a reviewed period: the most advanced milestone it
 *  reached in the period, or `worked_on` when it only got commits.
 */
export type ReviewOutcome = "completed" | "opened_for_review" | "started" | "worked_on" | "planned";

/**
 *  The reviewed tasks of the days `from` to `to`, with the period the server judged
 *  them by.
 */
export type ReviewPeriodEntries = {
	/**  The first and last day, as `YYYY-MM-DD` in `timeZone`. */
	from: string,
	to: string,
	/**
	 *  The period as `[start, end)`: midnight of `from` to midnight after `to` in
	 *  `timeZone`.
	 */
	start: Timestamp,
	end: Timestamp,
	timeZone: string,
	entries: ReviewEntry[],
};

/**  The kind of a reviewed period. */
export type ReviewPeriodKind = 
/**  Seven days, from a Monday unless `from` names another first day. */
"week" | 
/**  A calendar month. */
"month" | 
/**  A calendar quarter. */
"quarter" | 
/**  A calendar year. */
"year" | 
/**  The days `from` to `to`, both included. */
"custom";

/**  A rendered review report. */
export type ReviewReport = {
	/**  A file name for the report, e.g. `toodo-review-2026-Q4.md`. */
	fileName: string,
	/**  `text/markdown` or `text/csv`. */
	mediaType: string,
	/**  The first and last day of the reviewed period, as `YYYY-MM-DD`. */
	from: string,
	to: string,
	contents: string,
};

/**  Which review report to render. Days are `YYYY-MM-DD` in `timeZone`. */
export type ReviewReportRequest = {
	period: ReviewPeriodKind,
	/**
	 *  A day inside the period, for any kind but `custom`; today when neither `date` nor
	 *  `from` is given.
	 */
	date?: string | null,
	/**
	 *  The first day of the period: required for `custom`, any first day of a `week`, and
	 *  a day inside a month, quarter, or year.
	 */
	from?: string | null,
	/**  The last day of a `custom` period, included. */
	to?: string | null,
	format: ReportFormat,
	/**
	 *  An IANA time zone such as `Europe/Berlin` that the days, the period, and the times
	 *  in the report are in; the review time zone of the server when omitted (see
	 *  [`ReviewTimeZone`]).
	 */
	timeZone?: string | null,
	/**  Only tasks of this workspace. */
	workspaceId?: WorkspaceId | null,
	/**  Only tasks with this label. */
	label?: string | null,
};

/**
 *  A saved review as it was when saved: its reviewed tasks, the names of their
 *  workspaces, and its report as Markdown and CSV.
 */
export type ReviewSnapshot = {
	summary: ReviewSnapshotSummary,
	/**  Kept as the JSON it was saved as, so later changes to tasks do not touch it. */
	entries: ReviewEntry[],
	workspaces: ReviewWorkspaceName[],
	/**  The report as `review_report` rendered it when saved. */
	markdown: ReviewReport,
	csv: ReviewReport,
};

/**  The ID of a saved review. */
export type ReviewSnapshotId = number;

/**  A saved review, without its contents. */
export type ReviewSnapshotSummary = {
	id: ReviewSnapshotId,
	title: string,
	period: ReviewPeriodKind,
	/**  The first and last day, as `YYYY-MM-DD` in `timeZone`. */
	from: string,
	to: string,
	timeZone: string,
	workspaceId: WorkspaceId | null,
	label: string | null,
	/**  The period as `[start, end)`. */
	start: Timestamp,
	end: Timestamp,
	/**  When it was saved; durations and due dates in it are judged at this time. */
	savedAt: Timestamp,
	entryCount: number,
};

/**
 *  The summary an agent wrote of a period, one per workspace and days, with what changed in
 *  the period since.
 */
export type ReviewSummary = {
	period: ReviewPeriodKind,
	/**  The first and last day, as `YYYY-MM-DD` in the review time zone. */
	from: string,
	to: string,
	/**  `null` for the summary of all workspaces. */
	workspaceId: WorkspaceId | null,
	lines: ReviewSummaryLine[],
	topics: ReviewSummaryTopic[],
	/**
	 *  The tasks completed in the period that no topic has, those completed after the summary
	 *  was written included, in the order they were completed.
	 */
	otherTaskIds: TaskId[],
	/**  The time of the records it was written from. */
	asOf: Timestamp,
	writtenAt: Timestamp,
	/**  How many tasks were completed in the period after `asOf`. */
	completedSince: number,
	/**
	 *  How many tasks completed in the period by `asOf` were reopened after it and are not
	 *  completed in the period again.
	 */
	reopenedSince: number,
};

/**  The summary of the days `from` to `to` was written, for a workspace or all (`null`). */
export type ReviewSummaryChanged = {
	workspaceId: WorkspaceId | null,
	from: string,
	to: string,
};

/**  A line of a summary with the tasks it rests on. */
export type ReviewSummaryLine = {
	text: string,
	/**  Tasks with a milestone in the period; empty only when `nothingLeft`. */
	taskIds: TaskId[],
	/**  Whether it says that no work is left, which rests on no task. */
	nothingLeft: boolean,
};

/**
 *  Which summary to read: a period as for [`ReviewReportRequest`], judged in the review time
 *  zone of the server.
 */
export type ReviewSummaryRequest = {
	period: ReviewPeriodKind,
	date?: string | null,
	from?: string | null,
	to?: string | null,
	/**  The summary of this workspace; the one of all workspaces when omitted. */
	workspaceId?: WorkspaceId | null,
};

/**  A topic of a summary with its tasks; a task is in one topic at most. */
export type ReviewSummaryTopic = {
	name: string,
	taskIds: TaskId[],
};

/**
 *  The time zone the server judges reviewed periods in, so a period covers the same
 *  time on every device.
 */
export type ReviewTimeZone = {
	/**
	 *  The IANA time zone in use: the one set, else the server's own (`UTC` when the
	 *  server's has no IANA name).
	 */
	timeZone: string,
	/**  The time zone set for reviews; `null` while the server's own is used. */
	configured: string | null,
};

/**  The name of a workspace as a saved review shows it. */
export type ReviewWorkspaceName = {
	id: WorkspaceId,
	name: string,
};

export type Task = {
	id: TaskId,
	workspaceId: WorkspaceId,
	taskType: TaskType,
	title: string,
	description: string,
	status: TaskStatus,
	/**  How the task ended; set exactly when it is `done`. */
	resolution: TaskResolution | null,
	/**  Tasks this task depends on, in ascending ID order. */
	dependsOn: TaskId[],
	/**  The expected size of the task, if estimated. */
	estimate: Estimate | null,
	/**  The day the task should be done by, as `YYYY-MM-DD` in local time. */
	dueDate: string | null,
	/**  Labels such as a project or goal, sorted. */
	labels: string[],
	/**
	 *  References to where the work is tracked or discussed, in the order they were added,
	 *  e.g. `lane:search-api`, `discord:<thread>`, `pr:<number>`, or a URL. Toodo does not
	 *  interpret them.
	 */
	refs: string[],
	/**
	 *  What the user wrote about the outcome of a `done` task; for a `not_adopted` one,
	 *  why it was not adopted.
	 */
	completionNote: string | null,
	/**
	 *  Status history, oldest event first. Empty for tasks created before Toodo
	 *  recorded it.
	 */
	timeline: TaskEvent[],
	milestones: TaskMilestones,
	/**  Notes agents left on the task through the MCP server and those the server wrote, oldest first. */
	notes: TaskNote[],
	/**  What has to hold for the task to be done, in order. */
	criteria: Criterion[],
	/**
	 *  The wait the task is paused for: it is `planned` until `until`, then returns to
	 *  the status it had when the wait began. `None` when it does not wait.
	 */
	wait: TaskWait | null,
	/**
	 *  Whether the task is marked for autopilot (agent auto-start): an agent starts it
	 *  automatically once it is ready.
	 */
	autopilot: boolean,
	/**  Since when the task is marked for autopilot; `None` when it is not. */
	autopilotAt: Timestamp | null,
	/**
	 *  When the owner asked, with Resume, that autopilot run the paused task again; `None` when
	 *  nobody did, or once its status changed since. While it is set, the task waits to start.
	 */
	resumeRequestedAt: Timestamp | null,
};

/**  The editable task fields. Lifecycle commands handle status changes other than review. */
export type TaskEdit = {
	/**  Only in_review is set here; other transitions use lifecycle commands. */
	status: TaskStatus | null,
	id: TaskId,
	taskType: TaskType,
	title: string,
	description: string,
	/**  `null` clears the estimate. */
	estimate: Estimate | null,
	/**  `YYYY-MM-DD`; blank or `null` clears the due date. */
	dueDate: string | null,
	/**  The new labels, which replace the current ones; `null` or omitted keeps them. */
	labels?: string[] | null,
	/**
	 *  Marks the task for autopilot (`true`) or clears the mark (`false`); `null` or
	 *  omitted keeps it. Marking a marked task keeps the time it was marked.
	 */
	autopilot?: boolean | null,
	/**
	 *  The new completion criteria in order, which replace the current ones; `null`
	 *  keeps them. The criteria of a done task cannot change.
	 */
	criteria: CriterionInput[] | null,
	/**
	 *  Why `criteria` changes the text, kind, or target of existing criteria or leaves
	 *  some out. The task records each such change, with the previous wording and this
	 *  reason, as a decision note; blank or omitted records that no reason was given.
	 */
	criteriaReason?: string | null,
};

export type TaskEvent = {
	status: TaskStatus,
	at: Timestamp,
	/**  The change reopened the task: it follows a move to `done`. */
	reopened: boolean,
	/**
	 *  Why the change happened: on a move back to `planned`, the reason of a pause, the
	 *  prerequisites the task waits on, or why it was reopened; on a start or completion,
	 *  the reason or note given with it; `null` when none was recorded.
	 */
	reason: string | null,
};

export type TaskId = number;

export type DocumentId = number;

/**
 *  A task as `get_task_context` returns it, each text cut to a length and each list to a number of
 *  items; a cut text ends in `…`.
 */
export type TaskContext = {
	id: TaskId,
	workspaceId: WorkspaceId,
	taskType: TaskType,
	title: string,
	status: TaskStatus,
	resolution: TaskResolution | null,
	wait: TaskWait | null,
	/**  Its latest `lane:` and `pr:` refs, in the order they were added. */
	refs: string[],
	description: string,
	/**  Those not met first. `target` is the URL of a URL criterion, `null` for a manual one. */
	criteria: { id: CriterionId, state: CriterionState, text: string, target: string | null, evidence: string | null }[],
	/**  Its completion note. */
	conclusion: string | null,
	/**  The decisions in force, newest first. */
	decisions: { id: number, at: Timestamp, decidedBy: DecidedBy | null, text: string }[],
	/**  The open blockers, newest first. */
	blockers: { id: number, at: Timestamp, text: string }[],
	/**  The tasks it depends on, unfinished ones first, with their decisions in force. */
	prerequisites: {
		id: TaskId,
		title: string,
		status: TaskStatus,
		resolution: TaskResolution | null,
		conclusion: string | null,
		decisions: string[],
	}[],
	/**  The latest progress notes, newest first. */
	progress: { id: number, at: Timestamp, text: string }[],
	/**  The start of each document, newest first; `length` counts the characters of the whole. */
	documents: { id: DocumentId, name: string, source: string, length: number, text: string }[],
	/**  Related tasks, newest first. */
	related: {
		id: TaskId,
		title: string,
		status: TaskStatus,
		resolution: TaskResolution | null,
		conclusion: string | null,
	}[],
	/**  What was left out, how much of it, and how to read it; `null` when nothing was. */
	cut: string | null,
};

/** Metadata only. A task may have documents of the same name from different sources. */
export type TaskDocument = {
	id: DocumentId,
	taskId: TaskId,
	name: string,
	source: string,
	revision: number,
	length: number,
	createdAt: number,
	updatedAt: number,
};

/** A task that a search found by a document: `document.taskId` names the task. */
export type TaskDocumentHit = {
	/** The document with the most of the query's words that the task's own text lacks. */
	document: TaskDocument,
	/** The part of the document that holds the most of those words, as plain text on one line. */
	passage: string,
};

export type TaskDocumentPart = {
	document: TaskDocument,
	text: string,
	/** Unicode code points, not UTF-16 units. Null at the end; restart if revision changes. */
	nextOffset: number | null,
};

/**
 *  Which tasks `list_tasks` returns; every condition given must hold. Without a limit,
 *  every matching task.
 */
export type TaskListFilter = {
	/**  Only tasks of this workspace. */
	workspaceId?: WorkspaceId | null,
	/**  Only tasks with one of these statuses; omitted or empty for any status. */
	statuses?: TaskStatus[] | null,
	/**  Only these tasks, at most 500. */
	ids?: TaskId[] | null,
	/**  Only tasks with a lower ID: the lowest ID of the previous page, to read the next. */
	before?: TaskId | null,
	/**  Only done tasks whose latest completion is at or after this time. */
	completedSince?: Timestamp | null,
	/**
	 *  At most this many tasks (1 to 500), those with the highest IDs; a full page means
	 *  older ones may follow.
	 */
	limit?: number | null,
};

/**
 *  Milestones derived from a task's status history (see `docs/architecture.md`, Task
 *  Timeline); `null` when not reached or not recorded.
 */
export type TaskMilestones = {
	plannedAt: Timestamp | null,
	startedAt: Timestamp | null,
	reviewAt: Timestamp | null,
	/**  The latest completion, unless the task was reopened after it. */
	completedAt: Timestamp | null,
	/**  The latest reopening of the task after it was done. */
	reopenedAt: Timestamp | null,
	/**  The latest pause, unless the task was started again after it. */
	pausedAt: Timestamp | null,
	/**  The latest move to `in_review`. */
	lastReviewAt: Timestamp | null,
	/**
	 *  Seconds spent in progress or in review up to the latest status change, pauses left
	 *  out; the current period of an active task is not counted yet.
	 */
	activeSeconds: number,
	/**  How often the task was paused after work started. */
	pauseCount: number,
};

/**  Who wrote a note: a person in the web app, an agent over MCP, or the server itself. */
export type NoteAuthor = "user" | "agent" | "toodo";

/**  Who took a decision. */
export type DecidedBy = "owner" | "agent";

/**
 *  A note left on a task while working on it. This server always sends every field; one older than
 *  the state of notes leaves out all but `kind`, `body`, and `at`.
 */
export type TaskNote = {
	id?: number,
	kind: NoteKind,
	/**  Markdown. */
	body: string,
	at: Timestamp,
	/**  `null` on a note recorded before authors were kept. */
	author?: NoteAuthor | null,
	/**  Who took the decision; `null` when not recorded, and on the other kinds. */
	decidedBy?: DecidedBy | null,
	/**
	 *  When the blocker was resolved, or the decision replaced or withdrawn; `null` while it stands,
	 *  and on progress notes.
	 */
	closedAt?: Timestamp | null,
	/**  ID of the decision that replaced this one; `null` when none did. */
	closedBy?: number | null,
	/**  How the blocker was resolved or why the decision was withdrawn; `null` when not said. */
	closedNote?: string | null,
};

/**
 *  A planned task became ready: the last of its unfinished dependencies, `unblockedBy`,
 *  moved to `done`, or was adopted after it was concluded as not adopted.
 */
export type TaskReady = {
	taskId: TaskId,
	workspaceId: WorkspaceId,
	unblockedBy: TaskId,
	/**  When `unblockedBy` moved to `done` or was adopted. */
	at: Timestamp,
};

/**
 *  A related link between two tasks, which may belong to different workspaces. The link
 *  goes both ways; `task_id` is the lower ID.
 */
export type TaskRelation = {
	taskId: TaskId,
	relatedId: TaskId,
};

/**  How a `done` task ended. */
export type TaskResolution = 
/**  Its pull request was merged. */
"merged" | 
/**  Its criteria were met without a pull request or a merge. */
"completed" | 
/**
 *  Concluded without merging; the completion note says why. Dependents stay
 *  waiting.
 */
"not_adopted";

export type TaskStatus = "planned" | "in_progress" | "in_review" | "done";

/**  The status of a task changed, through any surface: the web app or MCP. A newly created task reports `from: null` and `to: "planned"`. */
export type TaskStatusChanged = {
	taskId: TaskId,
	workspaceId: WorkspaceId,
	from: TaskStatus | null,
	to: TaskStatus,
	/**  When the change was recorded in the task's status history. */
	at: Timestamp,
};

export type TaskType = "feat" | "fix" | "modify" | "refactor" | "docs" | "test" | "chore" | "rnd";

/**  A wait on a task. */
export type TaskWait = {
	/**  When the wait ends, in seconds since the Unix epoch. */
	until: Timestamp,
	/**  The status the task returns to then: `planned`, `in_progress`, or `in_review`. */
	status: TaskStatus,
};

/**  Tasks changed, through any surface: the web app, MCP, or the server itself. */
export type TasksChanged = {
	/**  The workspace of the tasks; null for a change made in an app, which names none. */
	workspaceId: WorkspaceId | null,
	/**
	 *  Set when a person made the change in an app: the id that app sent in `CLIENT_HEADER`, or null when it sent none.
	 */
	client?: string | null,
};

/**  Seconds since the Unix epoch (UTC). */
export type Timestamp = number;

/**  The version this server runs and the newest one released on the channel it follows. */
export type UpdateCheck = {
	/**  The version this server runs. */
	current: string,
	/**  The release channel the version follows: `dev` for a prerelease, else `latest`. */
	channel: string,
	/**  The newest version on the channel, when GitHub's releases told it. */
	latest: string | null,
	/**  Whether `latest` is newer than `current`. */
	newer: boolean,
	/**  Why the newest version is unknown, with what to do about it. */
	error: string | null,
};

/**
 * The server's own update as `GET /api/server-update` answers it: the supervisor's `dori update`, started from the app
 * or by the supervisor itself.
 */
export type ServerUpdateStatus = {
	/** False when this server cannot update itself from the app (no Dori supervisor, e.g. `toodo init --no-dori`). */
	readonly supported: boolean;
	readonly state: "idle" | "running" | "succeeded" | "failed";
	readonly trigger: "manual" | "auto" | null;
	/** Epoch ms. */
	readonly startedAt: number | null;
	/** Epoch ms. */
	readonly endedAt: number | null;
	/** 0 succeeded; non-zero failed (2 = installed but degraded post-install work). */
	readonly exitCode: number | null;
	/** The live log while running; the result lines once ended. */
	readonly log: string;
};

export type Workspace = {
	id: WorkspaceId,
	name: string,
	description: string | null,
	repository: string | null,
	/**
	 *  The Dori runner the workspace lives on (`local` for the server's host), which the
	 *  navigation shows it under; `null` when unset, which places it by its lanes. A blank
	 *  one is stored as `null`.
	 */
	machine: string | null,
	archivedAt: Timestamp | null,
};

export type WorkspaceId = number;

/**
 *  Workspaces changed, through any surface. Null unless a person made the change in an app: then `client` is the id
 *  that app sent in `CLIENT_HEADER`, or null when it sent none.
 */
export type WorkspacesChanged = { client: string | null } | null;

/** The App language was set or unset, from any device or agent: the language now set. */
export type AppLanguageChanged = AppLanguage | null;

/** What a `ManualLaneStartRequest`'s `requestId` must match. */
export const MANUAL_START_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** The smallest and largest `cols` and `rows` of a web terminal. */
export const LANE_TERMINAL_MIN_SIZE = 2;
export const LANE_TERMINAL_MAX_SIZE = 300;

/** The most bytes one `input` action carries, decoded. */
export const LANE_TERMINAL_INPUT_MAX_BYTES = 4096;

/**
 * The most output bytes a web terminal stream sends past the browser's last `credit`. The first paint (10,000 lines of
 * history, about 1.5 MB) arrives one window per credit round trip, so a small window makes it crawl over a slow link.
 */
export const LANE_TERMINAL_WINDOW_BYTES = 256 * 1024;

/**
 * How many lines of a lane's earlier output a web terminal keeps to scroll back through: the browser's scrollback, and
 * the history hc paints before the screen when a lease attaches.
 */
export const LANE_TERMINAL_SCROLLBACK_LINES = 10_000;

/**
 * The request header an open app names itself in, so that it can tell its own changes in `TasksChanged` and
 * `WorkspacesChanged`.
 */
export const CLIENT_HEADER = "x-toodo-client";

/** The request header that carries a `LaneTerminalLease` ticket to `GET /api/lanes/:key/terminal`. */
export const LANE_TERMINAL_TICKET_HEADER = "x-toodo-terminal-ticket";

// What the core asks the supervisor for manual lanes and their web terminals, and what it answers (the host carries
// them to its Worker, host/src/protocol.ts). They never reach the web app.

/**
 * Open a manual lane (no goal, its agent waiting idle) for planned task `task`, preflighted by the core, or for the
 * owner to work in workspace `workspace` without a task, on `machine` alone when the owner picked one; or find the one
 * an earlier attempt with the same `requestId` opened.
 */
export type ManualLaneStage = { requestId: string } & ({ task: TaskId } | { workspace: WorkspaceId, machine?: string });

/** Say where a lane without a task opens in each of `workspaces`, and which machines can open one. */
export type LaneMachinesRequest = { workspaces: readonly Pick<Workspace, "id" | "machine" | "repository">[] };

export type LaneMachinesReply = { ok: true, workspaces: WorkspaceLaneMachines[] } | { ok: false, error: string };

/**
 * `staged`: lane `laneKey` runs idle, and is not linked to its task yet, which the core commits next; `held`: no
 * runner has room (nothing queued); `unconfirmed`: the launch or its cleanup could not be confirmed; `failed`: nothing
 * runs, `cause` saying which part of its folder's preparation failed, when one did. `detail` names no secret.
 */
export type ManualLaneStageReply =
	| { outcome: "staged", laneKey: string }
	| { outcome: "held", detail: string }
	| { outcome: "unconfirmed", laneKey: string, detail: string }
	| { outcome: "failed", detail: string, cause?: "worktree" | "install" };

/** Close the lane a `ManualLaneStage` with `requestId` staged, after the core lost the task to another start. */
export type ManualLaneDiscard = { laneKey: string, requestId: string };

export type ManualLaneDiscardReply = { outcome: "closed" } | { outcome: "unconfirmed", detail: string };

/** End lane `laneKey` for its owner, whatever opened it. */
export type LaneEnd = { readonly laneKey: string };
/** Why a lane ended: its owner ended it in the app, or the agent of a lane the owner drives exited. */
export type LaneEndCause = "owner" | "exited";
/** A lane that ended, and the task that ends with it: `null` when it has none, or when the task goes on without it. */
export type LaneEnded = { readonly laneKey: string; readonly task: number | null };
/** `ended`: the lane is closed, now or before; `unconfirmed`: it is still open or that is not known, so try again. */
export type LaneEndReply = { readonly outcome: "ended" } | { readonly outcome: "unconfirmed" | "failed"; readonly detail: string };

/** Pause or resume the open lanes that work on `task`, as its owner asked in the app. */
export type TaskLanesRequest = { readonly op: "pause" | "resume"; readonly task: number };
/**
 * `done`: they stopped, or go on. `none`: no lane is to stop or go on, so only the task's status changes. `finished`:
 * lane `laneKey` claimed done and waits for its merge, so there is nothing to stop. `failed`: lane `laneKey` could not
 * be reached, or did not confirm; the task's status stays.
 */
export type TaskLanesReply =
	| { readonly outcome: "done" | "none" }
	| { readonly outcome: "finished"; readonly laneKey: string }
	| { readonly outcome: "failed"; readonly cause: "unreachable" | "unconfirmed"; readonly laneKey: string | null; readonly detail: string };

/**
 * A web terminal operation on a manual lane. `check` attests lane `laneKey` (a web-manual lane, its runner and hc
 * terminal verified now) without attaching, and names its generation; `attach` makes lease `lease` the lane's one
 * writer at generation `gen`; `watch` opens a watch-only viewer of lane `laneKey`'s hc terminal as lease `lease`,
 * without a generation or runner attestation. After either opens, output comes as `LaneTerminalOutput`. A watch lease
 * takes `resize`, `scroll`, `credit` and `close` but never `input` (refused as `stale`); its `resize` fits an hc pane
 * to its room unless a writer holds the lane, and a watch through its runner's screen reads never resizes. `scroll`
 * turns the mouse wheel `lines` steps (see `LaneTerminalAction`) over the agent's screen, and only while it is on the
 * alternate screen; the supervisor writes the wheel reports itself, so a watcher never chooses a byte.
 */
export type LaneTerminalRequest =
	| { op: "check", laneKey: string }
	| { op: "attach", lease: string, laneKey: string, gen: number, cols: number, rows: number }
	| { op: "watch", lease: string, laneKey: string, cols: number, rows: number }
	| { op: "input", lease: string, seq: number, bytes: Uint8Array }
	| { op: "resize", lease: string, seq: number, cols: number, rows: number }
	| { op: "scroll", lease: string, lines: number }
	| { op: "credit", lease: string, through: number }
	| { op: "close", lease: string };

/**
 * Why a terminal operation was refused: `not-eligible` (no such lane, or, for a watch, no hc pane), `busy` (another
 * writer, a watch cap reached, or a scroll still under way), `stale` (the lane's generation or terminal changed, or the
 * lease is gone; watch leases also refuse `input` as stale, and writer leases `scroll`), `not-eligible` for a `scroll`
 * while the screen is not the alternate one or the watch has no hc terminal, `sequence` (a `seq` out of
 * order; the lease is closed), `unavailable` (the runner or hc cannot be reached or verified).
 */
export type LaneTerminalRefusal = "not-eligible" | "busy" | "stale" | "sequence" | "unavailable";

/** `gen` answers `check` only. */
export type LaneTerminalReply =
	| { ok: true, gen?: number }
	| { ok: false, code: LaneTerminalRefusal, detail: string };

/**
 * An attached lease's output, unasked: `size` when the lane terminal's size is known and on every core resize; `data`
 * at most LANE_TERMINAL_DATA_MAX_BYTES, `offset` counting from 0 per lease; `end` once, last (`closed`, `lane`, `lost`,
 * `overflow` or `ended`).
 */
export type LaneTerminalOutput =
	| { type: "size", lease: string, cols: number, rows: number }
	| { type: "data", lease: string, offset: number, bytes: Uint8Array }
	| { type: "end", lease: string, reason: LaneTerminalCloseReason };

/** The most output bytes one `LaneTerminalOutput` `data` carries. */
export const LANE_TERMINAL_DATA_MAX_BYTES = 16 * 1024;

/** The most open watch leases on one lane and across the supervisor, respectively. */
export const LANE_WATCH_MAX_PER_LANE = 4;
export const LANE_WATCH_MAX = 16;

/** The most wheel steps one watch `scroll` turns. */
export const LANE_WATCH_SCROLL_MAX_LINES = 50;

async function typedError<T, E>(result: Promise<T>): Promise<{ status: "ok"; data: T } | { status: "error"; error: E }> {
    try {
        return { status: "ok", data: await result };
    } catch (e) {
        if (e instanceof Error) throw e;
        return { status: "error", error: e as any };
    }
}
