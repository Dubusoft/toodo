/** The React Query keys shared across modules, collected here so each value has one definition. */

import type {
  ChatAttachmentId,
  ChatPlace,
  ChatThreadFilter,
  ReviewSnapshotId,
  TaskId,
  WorkspaceId,
} from "@/lib/bindings";

/** The query of the Dori config, shared with the Settings page that edits it. */
export const doriConfigKey = ["dori-config"];

/** The query the devices list is cached under. */
export const devicesKey = ["devices"];

export const updateCheckKey = ["update-check"];

export const appInfoKey = ["app-info"];

/** The version check of the server the app is signed in to (`checkServer`), which `ServerCompatBanner` shows. */
export const serverCheckKey = ["server-check"];

export const signInPasswordKey = ["sign-in-password"];

export const hostSupervisorKey = ["host-supervisor"];

export const machineAddressesKey = ["machines", "addresses"] as const;

export const queryKeys = {
  workspaces: ["workspaces"] as const,
  /**
   * The guidelines the tasks of a workspace follow, the global ones with its own; with null, the
   * global ones alone. Refetched on the workspace's guidelines-changed events, and with every
   * other list on those of a global guideline (see `invalidateGuidelines`).
   */
  guidelines: (workspaceId: WorkspaceId | null) => ["guidelines", workspaceId] as const,
  /** Every list of guidelines: the global one and each workspace's, which holds the global ones too. */
  allGuidelines: ["guidelines"] as const,
  /**
   * Tasks of every workspace, loaded in pages (see `useTasks`): dependencies cross workspaces,
   * so they are loaded together. Not `["task-list"]` alone, which held one plain list before.
   */
  tasks: ["task-list", "pages"] as const,
  /** Related links between tasks; under "tasks", so a tasks-changed event refetches them. */
  taskRelations: ["tasks", "relations"] as const,
  /** Deleted workspaces and tasks; under "tasks", so a tasks-changed event refetches them. */
  archive: ["tasks", "archive"] as const,
  /** The files attached to a task; under "tasks", so a tasks-changed event refetches them. */
  taskAttachments: (task: TaskId | null) => ["tasks", "attachments", task] as const,
  backups: ["backups"] as const,
  backupSettings: ["backup-settings"] as const,
  backupStatus: ["backup-status"] as const,
  mcpServerInfo: ["mcp-server-info"] as const,
  review: (from: string, to: string) => ["review", from, to] as const,
  /** Under "review", so changing it refetches every review. */
  reviewTimeZone: ["review", "time-zone"] as const,
  /** Not under "review": saved reviews never change with the tasks. */
  reviewSnapshots: ["review-snapshots"] as const,
  reviewSnapshot: (id: ReviewSnapshotId) => ["review-snapshots", id] as const,
  /** Everything of the chat with the agent: its channels, threads, and messages. */
  chat: ["chat"] as const,
  /** The messages of a channel or thread, loaded in pages back from the latest message. */
  chatMessages: (place: ChatPlace | null) => ["chat", "messages", place] as const,
  chatChannels: ["chat", "channels"] as const,
  chatThreads: (filter: ChatThreadFilter) => ["chat", "threads", filter] as const,
  /** Every cached thread list, whatever its filter. */
  chatThreadLists: ["chat", "threads"] as const,
  /** Messages matching a search; under "chat", so new messages refresh the results. */
  chatSearch: (query: string, place: ChatPlace | null) => ["chat", "search", query, place] as const,
  /** The bytes of an attachment as an object URL; not under "chat": a file never changes. */
  chatAttachment: (id: ChatAttachmentId) => ["chat-attachment", id] as const,
  /** The text of an attachment, such as a Markdown file the app shows. */
  chatAttachmentText: (id: ChatAttachmentId) => ["chat-attachment", id, "text"] as const,
  /** Every list of sticky notes, refetched on sticky-notes-changed events. */
  stickyNotes: ["sticky-notes"] as const,
  openStickyNotes: ["sticky-notes", "open"] as const,
  /** The closed notes, loaded in pages back from the latest. */
  closedStickyNotes: ["sticky-notes", "closed"] as const,
};
