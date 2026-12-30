// A lane's conversation, read only: the lane's omo session as the web app's lane panel shows it in its Conversation
// tab. The web app calls the core (`GET /api/supervisor/lanes/<key>/conversation`) only while that tab shows, the core
// hands the request to the host, the host to the supervisor Worker, and the Worker asks the lane's runner
// (`q.lane.conversation`), which reads the newest window of the session with `omo thread read` on its own host and
// answers with these entries. Nothing is read while no tab shows, and nothing is kept. A runner that watches the
// session (`version`, `live`) drops its subscription after a minute without readers.
//
// The runner sanitizes on its own host, so nothing else ever crosses the wire: the entries hold the user and
// assistant text and, for each tool call, the tool's name, a one-line title the runner picks from the call's
// descriptive arguments (the line a terminal shows for it, such as a step's summary, a file's path, or a command), and
// its output, and how long the assistant thought and what it thought as far as its model gives that; never the rest of
// a tool call's arguments, such as code or file contents.
// `omo thread read` numbers items within the window it returns, so an entry's `id` is a hash of its content instead,
// and the app merges overlapping windows by it.
// Types and constants only: the server, the host, the web app, and the supervisor in `dori/` all import this file.

// A session too long for omo's live read window is read from its JSONL file on the runner's host instead, and the
// entries older than a window are read page by page from that file: a window says where in the file its oldest
// message starts (`older`), and a read with that offset as `before` answers the entries before it, with the `older`
// of the next page.
//
// What a finished tool call put out stays out of the answer to a reader that asks for it on demand (`outputs=ask`, the
// web app): such an entry says only whether there is an output (`result`), and the app reads one call's output as its
// row is unfolded, with `GET /api/supervisor/lanes/<key>/tool-output` (`q.lane.tool-output`).

import type { LaneTodoPhase } from "./lane-todos.ts";

/**
 * The route of lane `key`'s conversation: the newest window, or with `after` the one after that version, or with
 * `before` the page of entries before that byte offset of the session's file (LaneConversation `older`), in the lane's
 * stretch `visit` (`olderVisit`) when the answer that gave the offset named one. It asks for tool outputs on demand and
 * for all the lane's sessions (`LaneConversationRequest` `outputOnDemand`, `allSessions`).
 */
export const laneConversationPath = (key: string, after?: number, before?: number, visit?: number): string =>
  `/api/supervisor/lanes/${encodeURIComponent(key)}/conversation?${
    before !== undefined ? `before=${before}&${visit === undefined ? "" : `visit=${visit}&`}`
      : after === undefined ? "" : `after=${after}&`}outputs=ask&sessions=all`;

/** How long the runner waits for a change when the reader already has the current version. */
export const LANE_CONVERSATION_WAIT_MS = 20_000;

/** How often the app reads the conversation while the tab shows a working lane (the runner screen's poll). */
export const LANE_CONVERSATION_WORKING_POLL_MS = 1_000;
/** How often the app reads it while the tab shows a lane that does not work. */
export const LANE_CONVERSATION_IDLE_POLL_MS = 7_000;
/** How often the app reads a closed lane's conversation while the lane that continues it starts. */
export const LANE_CONTINUE_POLL_MS = 2_000;

/** The longest text one entry carries, in characters; a longer one is cut and marked `truncated`. */
export const LANE_CONVERSATION_TEXT_MAX = 8_000;
/** The longest title one tool entry carries, in characters; a longer one is cut. */
export const LANE_CONVERSATION_TITLE_MAX = 200;
/** The longest tool output one entry carries, in characters; a longer one is cut and marked `truncated`. */
export const LANE_CONVERSATION_OUTPUT_MAX = 4_000;
/** The most entries one answer carries: the newest. */
export const LANE_CONVERSATION_MAX_ENTRIES = 200;

/**
 * One entry of the conversation, oldest first. `id` is stable for the same content at the same place in the session
 * (a hash of the role, the content, and how many identical items came before it in the window).
 * - `user`: a message the lane received (the lead's and the owner's messages; its launch prompt is not an entry).
 * - `assistant`: the text blocks of one assistant message, joined; a message with only thinking or tool calls has none.
 * - `tool`: one tool call, by its name, with the output of the tool result that answered it (`null` until it came).
 *   `title` is the call's one line, up to LANE_CONVERSATION_TITLE_MAX characters, which only a runner that announced
 *   titles sends, and only to a supervisor that asked (`toolTitle`); a call without one shows by its name alone.
 *   `failed` marks a result the tool reported as an error. Only a runner that watched the session live when the call
 *   ended knows it, and it sends it only to a supervisor that asked (`toolStatus`), so a call without it may still have
 *   failed.
 *   `progress` is the output a call without a result has written so far, its newest LANE_CONVERSATION_OUTPUT_MAX
 *   characters, as the tool streams it (a command's output as it runs). Only a runner that watches the session live
 *   while the call runs sees it, and it sends it only to a supervisor that asked (`toolProgress`); it is gone once the
 *   call's `output` came.
 *   `result` is set instead of `output`, which is then `null`, on a call that ended when the reader asked for outputs
 *   on demand: `text` when there is an output to ask for (laneToolOutputPath), `empty` when it put out nothing. `line`
 *   is where in the session's file the call's message starts, which finds the output of a call of any age; a call the
 *   file does not hold yet has none, and its runner finds it in the session.
 * - `thinking`: how long one assistant message thought (`ms`, the summed `endedAt - startedAt` of its thinking
 *   blocks), shown before that message's text and tool calls. Only a runner that announced thinking times sends it, and
 *   only to a supervisor that asked (`thinkingTime`). `text` is what it thought, the text of its thinking blocks
 *   joined, up to LANE_CONVERSATION_TEXT_MAX characters: in full, as a summary or as a heading, whichever the model
 *   gives. Only a runner that announced thinking texts sends it, and only to a supervisor that asked (`thinkingText`);
 *   a thought whose model gives no text has none.
 * `at` is when the session recorded the entry's message, in milliseconds since the epoch, read from the session's file
 * (a tool or thinking entry takes its assistant message's). Only a runner that announced entry times sends it, and only to a
 * supervisor that asked (`entryTime`); an entry the runner could not place in the file has none. The app orders the
 * task's decision and request cards and their answers among the entries by it.
 */
export type LaneConversationEntry =
  | { readonly kind: "user"; readonly id: string; readonly text: string; readonly truncated?: true; readonly at?: number }
  | { readonly kind: "assistant"; readonly id: string; readonly text: string; readonly truncated?: true; readonly at?: number }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly at?: number;
      readonly name: string;
      readonly title?: string;
      readonly output: string | null;
      readonly result?: "text" | "empty";
      readonly line?: number;
      readonly progress?: string;
      readonly truncated?: true;
      readonly failed?: true;
    }
  | {
      readonly kind: "thinking";
      readonly id: string;
      readonly at?: number;
      readonly ms: number;
      readonly text?: string;
      readonly truncated?: true;
    };

/** The newest window of a lane's conversation, as its runner read it. */
export type LaneConversation = {
  /** The session's change counter, only while the runner has a live subscription. */
  readonly version?: number;
  /** The current assistant message's text deltas only, up to LANE_CONVERSATION_TEXT_MAX. */
  readonly live?: string;
  /**
   * How long the assistant has been thinking when the runner answered, in milliseconds, while it thinks now; only from
   * a runner that watches the session live and was asked for `thinkingTime`. The app counts on from it locally.
   */
  readonly thinking?: number;
  /**
   * How long the assistant thought before the message it writes now, in milliseconds, once it no longer thinks: from
   * the end of its thinking until its entries come with the window, so that its thought shows in place before `live`
   * all along. Only from a runner that watches the session live and was asked for `liveThought`.
   */
  readonly liveThought?: number;
  /**
   * What the assistant has thought so far before the message it works on, up to LANE_CONVERSATION_TEXT_MAX characters:
   * the text of the thought whose time `thinking` or `liveThought` gives, as its thinking deltas come. Only from a
   * runner that watches the session live and was asked for `thinkingText`; absent while the model gave no text.
   */
  readonly thinkingText?: string;
  /**
   * The omo session's status line as its control endpoint last answered `get_state`; only from a runner that watches
   * the session live and was asked for `sessionStatus`.
   */
  readonly status?: LaneSessionStatus;
  readonly entries: readonly LaneConversationEntry[];
  /** Whether older entries exist than the window holds. */
  readonly more: boolean;
  /**
   * The byte offset in the session's JSONL file where the window's oldest message starts, while older entries exist
   * there: a read with it as `before` answers the page of entries before it. Only a runner that announced older pages
   * sends it, and only to a supervisor that asked (`olderPages`); a window with `more` and no `older` cannot be paged.
   */
  readonly older?: number;
  /**
   * Which of the stretches of time the lane had a session open these entries are of, counted from 0 (the lane's own
   * list of them, dori's lane-sessions.ts); an answer never holds entries of two. Only for a reader that asked for all
   * sessions (`allSessions`), from a runner that announced it, of a lane with a list.
   */
  readonly visit?: number;
  /**
   * The stretch `older` lies in, with `visit` alone: the one before once these entries reach the start of theirs. The
   * next page is read with both; it may be empty when the lane said nothing before.
   */
  readonly olderVisit?: number;
  /**
   * The to-do list the lane's agent last showed among these entries (lane-todos.ts), only when the reader asked for
   * outputs on demand: the list stands in an output, which the entries then leave out. Absent when they show none.
   */
  readonly todos?: readonly LaneTodoPhase[];
  /**
   * The omo session these entries are of. It changes when the lane's terminal switches to another session, whose
   * entries then replace those shown. Only from a runner that announced it.
   */
  readonly session?: string;
  /**
   * The closed session a new lane can fork on the runner's machine, and the `tokens` of context it ended with, where
   * its file says so. Only the supervisor asks for it, before it continues a closed lane; absent when omo cannot fork
   * it, and never in an answer to the app.
   */
  readonly fork?: { readonly session: string; readonly tokens?: number };
  /** The omo session's state when it was read (`running`, `idle`, ...); `null` when omo did not say. */
  readonly state: string | null;
};

/** The most names a LaneSessionJobs carries; `count` still counts every job. */
export const LANE_STATUS_NAMES_MAX = 32;
/** The longest text one LaneSessionStatus field or job name carries, in characters; a longer one is cut. */
export const LANE_STATUS_TEXT_MAX = 300;

/** Jobs of one kind an omo session keeps running: how many, and the names omo gave of them (at most LANE_STATUS_NAMES_MAX). */
export type LaneSessionJobs = { readonly count: number; readonly names: readonly string[] };

/**
 * A lane's omo session at a glance, as the runner read it with a read-only `get_state` from the session's control
 * endpoint on its own host, never from its screen. `cwd` is the session's working folder, with the runner user's home
 * as `~`; `model` the model's name and `thinking` its thinking level; `context` how much of the model's context window
 * the session fills (`percent` of `window` tokens, `tokens` used); `cost` what the session has cost so far, in US
 * dollars as omo counts it. `monitors` are its terminal monitors; `background` its other background work (background
 * terminals, subagents and the rest). `goal` is set while omo says a goal holds the session: `active` while the goal
 * waits to continue, `blocked` or `paused` when omo stopped it for the owner, `done` once the goal completed the run;
 * a session that runs a turn for its goal says nothing about it, so a running turn shows no goal.
 */
export type LaneSessionStatus = {
  readonly cwd?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly context?: { readonly percent: number; readonly tokens: number; readonly window: number };
  readonly cost?: number;
  readonly monitors: LaneSessionJobs;
  readonly background: LaneSessionJobs;
  readonly goal?: "active" | "blocked" | "paused" | "done";
};

/**
 * A read of lane `laneKey`'s conversation; `after` and `before` (see laneConversationPath) are never both set. With
 * `outputOnDemand` the entries leave out what the finished tool calls put out, where the lane's runner can answer them
 * one by one; an older app does not ask, and gets them in the entries. With `allSessions` the older pages lead on
 * through every session the lane had open (`LaneConversation` `visit`), and `visit` goes with `before`; an older app
 * does not ask, and gets the newest session alone.
 */
export type LaneConversationRequest = {
  readonly laneKey: string; readonly after?: number; readonly before?: number; readonly outputOnDemand?: true;
  readonly allSessions?: true; readonly visit?: number;
};

/**
 * The route of the output of one tool call of lane `key`'s conversation: the call of entry `entry`, whose message
 * starts at byte offset `line` of the session's file, as its entry said; `session` names that session when it is not
 * the lane's newest.
 */
export const laneToolOutputPath = (key: string, entry: string, line?: number, session?: string): string =>
  `/api/supervisor/lanes/${encodeURIComponent(key)}/tool-output?entry=${encodeURIComponent(entry)}${
    line === undefined ? "" : `&line=${line}`}${session === undefined ? "" : `&session=${encodeURIComponent(session)}`}`;

export type LaneToolOutputRequest = {
  readonly laneKey: string; readonly entry: string; readonly line?: number; readonly session?: string;
};

/** Whether `session` reads as an omo session's id. */
export const isLaneSessionId = (session: string): boolean => /^[0-9a-f-]{1,64}$/.test(session);

/**
 * Whether `entry` reads as an entry's id: the hex digits a runner makes them of. The core and the runner both check it.
 */
export const isLaneEntryId = (entry: string): boolean => /^[0-9a-f]{16}$/.test(entry);

/**
 * What one tool call put out, up to LANE_CONVERSATION_OUTPUT_MAX characters, `truncated` when it was cut there; `null`
 * while the call has no result.
 */
export type LaneToolOutput = { readonly output: string | null; readonly truncated?: true };

/**
 * The Worker's answer. `not-found`: no lane has the key, or its session holds no such call. `unsupported`: the lane's
 * runner is not connected or cannot answer one call's output (an older runner). `unavailable`: the read failed;
 * `error` says why.
 */
export type LaneToolOutputReply =
  | ({ readonly ok: true } & LaneToolOutput)
  | { readonly ok: false; readonly code: "not-found" | "unsupported" | "unavailable"; readonly error: string };

/** How many failed tool call ids a runner keeps per watched session, the newest. */
export const LANE_CONVERSATION_FAILED_CALLS_MAX = 500;

/**
 * The Worker's answer. `not-found`: no open lane has the key. `unsupported`: the lane's runner is not connected or
 * cannot read conversations (an older runner). `slow`: the lane's runner could not read the session in time (a read
 * that timed out); trying again may succeed. `unavailable`: the read failed (no omo session in the lane's pane, an
 * omo error); `error` says why. `links` names the lanes this one continues and is continued by, when there are any;
 * absent from an older supervisor.
 */
export type LaneConversationReply =
  | { readonly ok: true; readonly conversation: LaneConversation; readonly links?: LaneLinks }
  | {
      readonly ok: false; readonly code: "not-found" | "unsupported" | "slow" | "unavailable"; readonly error: string;
      readonly links?: LaneLinks;
    };

/**
 * Why a closed lane could not be continued. `no-session`: it left no session or conversation to go on from. `manual`:
 * the owner opened it by hand. `runner-away`: its machine's runner is not connected. `runner-outdated`: that runner is
 * too old. `no-slot`: that machine has no room for another lane now. `start-failed`: the new lane did not start.
 */
export type LaneContinueRefusal = "no-session" | "manual" | "runner-away" | "runner-outdated" | "no-slot" | "start-failed";

/** The lane that continues a closed one, from when it starts; `failed` with why when it did not start. */
export type LaneContinuation = {
  readonly laneKey: string;
  readonly state: "starting" | "started" | "failed";
  readonly code?: LaneContinueRefusal;
  readonly error?: string;
};

/**
 * The closed lane a lane continues (`continues`), and the newest of the lanes that continue it (`continuedIn`).
 * `resultPending`: the lane just closed on its pull request, and its result is about to show in its conversation.
 * `closesAt`: the lane answered and stays open for the owner's next message until about then, in epoch seconds.
 */
export type LaneLinks = {
  readonly continues?: string; readonly continuedIn?: LaneContinuation; readonly resultPending?: true; readonly closesAt?: number;
};

// The owner's message to a lane: `POST /api/supervisor/lanes/<key>/messages` with the JSON body `{ text, clientId }`.
// The core hands it to the host, the host to the supervisor Worker, which delivers it as `dori lane send` does
// (`sendToLane`): typed once through the lane's runner, marked as the owner's, refused while the owner
// holds the lane's web terminal or the lane shows a question prompt. A text the lane refuses is dropped, never typed
// later unless it is sent again.
// A text to a closed lane starts one new lane that continues it with the text as its first instruction (`starting`),
// and texts sent meanwhile join it; once it is open they go to it. The answers name that lane (`laneKey`).
// `clientId` names the text: sent again under it, after a lost answer or a restart, the text is never typed twice.

/** The route of the owner's messages to lane `key`. */
export const laneMessagesPath = (key: string): string => `/api/supervisor/lanes/${encodeURIComponent(key)}/messages`;

/** The longest text the owner may send a lane, in characters (UTF-16 code units), after trimming its ends. */
export const LANE_SEND_TEXT_MAX = 8_000;

/** `clientId` is the app's own id of the text, the same on every retry; an older app sends none. */
export type LaneSendRequest = { readonly laneKey: string; readonly text: string; readonly clientId?: string };

/**
 * The Worker's answer. `delivered`: the lane took the text; `unconfirmed`: it was typed, but the pane did not confirm,
 * or an attempt that a restart interrupted has no result yet and is finished by the supervisor.
 * `asking`: the lane shows a question or approval prompt, so nothing was typed. `takeover`: the owner holds the lane's
 * web terminal. `not-found`: no open lane has the key. `unavailable`: the delivery failed (the runner is away, the pane did
 * not take the text) or the supervisor cannot answer. `invalid`: the request was not a text to send. For a closed lane,
 * `starting`: the text is kept and the lane that continues it starts; or why it cannot be continued
 * (`LaneContinueRefusal`), with nothing kept.
 */
export type LaneSendReply =
  | {
      readonly ok: true;
      readonly delivery: "delivered" | "unconfirmed" | "starting";
      readonly laneKey?: string;
      /** The text ran as one of the lane's commands: what became of it. Absent for a text the lane got as a message. */
      readonly command?: LaneCommandRun;
    }
  | {
      readonly ok: false;
      readonly code: "asking" | "takeover" | "not-found" | "unavailable" | "invalid" | LaneContinueRefusal;
      readonly error: string;
    };

// A file the owner attaches in the conversation of a lane opened in a workspace without a task:
// `POST /api/supervisor/lanes/<key>/files?name=<file name>` with its bytes. The Worker puts it on the lane's machine
// through the lane's runner and answers with the path it has there, which the composer writes into the message.

/** The route that takes file `name` for lane `key`. */
export const laneFilesPath = (key: string, name: string): string =>
  `/api/supervisor/lanes/${encodeURIComponent(key)}/files?${new URLSearchParams({ name })}`;

/** The largest file a lane takes in its conversation, in bytes: what a runner takes as one attachment. */
export const LANE_FILE_MAX_BYTES = 262_144;

export type LaneFileRequest = { readonly laneKey: string; readonly name: string; readonly base64: string };

/**
 * The Worker's answer. `not-found`: no open lane has the key. `unsupported`: the lane takes no files here (it has a
 * task, or its runner is too old). `unavailable`: the runner is away or could not write it. `invalid`: empty, too
 * large, or without a name.
 */
export type LaneFileReply =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: "not-found" | "unsupported" | "unavailable" | "invalid"; readonly error: string };

// One folder of a lane's working folder (its worktree), for the composer's `@` mention of a file or folder:
// `GET /api/supervisor/lanes/<key>/dir?path=<path>`. The core hands it to the host, the host to the supervisor Worker,
// and the Worker asks the lane's runner (`q.lane.dir`, sent only to a runner that announced `lane-dir-v1`), which lists
// that one folder on its own host. The runner lists neither hidden entries (a name that starts with `.`) nor what git
// ignores there, and refuses a path that leaves the working folder, symbolic links included. Nothing is kept.

/** The route of folder `path` (relative to lane `key`'s working folder; "" is the folder itself). */
export const laneDirPath = (key: string, path: string): string =>
  `/api/supervisor/lanes/${encodeURIComponent(key)}/dir?path=${encodeURIComponent(path)}`;

/** The longest folder path a listing may name, in characters. */
const LANE_DIR_PATH_MAX = 1_000;
/** The most entries one listing carries; a folder with more sets `more`. */
export const LANE_DIR_MAX_ENTRIES = 500;

/**
 * Whether `path` is a folder path a listing may name: "" or `/`-separated names relative to the working folder, with no
 * empty, `.`, `..` or hidden segment, no backslash or NUL, and at most LANE_DIR_PATH_MAX characters. The core and the
 * runner both check it.
 */
export const isLaneDirPath = (path: string): boolean =>
  path === ""
  || (path.length <= LANE_DIR_PATH_MAX && !/[\\\0]/.test(path) && path.split("/").every((name) => name !== "" && !name.startsWith(".")));

/** One entry of a folder: its name, and `dir` for a folder (a symbolic link to a folder inside the working folder too). */
export type LaneDirEntry = { readonly name: string; readonly dir?: true };

/** A folder's entries, folders first, then by name; `more` when the folder held more than LANE_DIR_MAX_ENTRIES. */
export type LaneDir = { readonly entries: readonly LaneDirEntry[]; readonly more: boolean };

export type LaneDirRequest = { readonly laneKey: string; readonly path: string };

/**
 * The Worker's answer. `not-found`: no lane has the key, or the path is no folder of its working folder. `unsupported`:
 * the lane's runner is not connected or cannot list folders (an older runner). `unavailable`: the listing failed (no
 * working folder, a timeout); `error` says why. `invalid`: the path is no folder path (`isLaneDirPath`).
 */
export type LaneDirReply =
  | { readonly ok: true; readonly dir: LaneDir }
  | { readonly ok: false; readonly code: "not-found" | "unsupported" | "unavailable" | "invalid"; readonly error: string };

// The commands the agent of an open lane takes, for the composer's `/` menu:
// `GET /api/supervisor/lanes/<key>/commands`. The Worker asks the lane's runner (`q.lane.commands`, sent only to a runner that announced `lane-commands-v1`), which
// asks the bridge extension in the lane's own omo process, so the list is what that omo offers now. A text the owner
// sends that starts with one of them runs as the command there (`LaneSendReply.command`), not as a message. The bridge
// itself runs those of omo's own commands that need no terminal, such as `/compact` and `/model`.

/** The route of lane `key`'s commands. */
export const laneCommandsPath = (key: string): string => `/api/supervisor/lanes/${encodeURIComponent(key)}/commands`;

/** The most commands one list carries. */
export const LANE_COMMANDS_MAX = 500;
/** The longest name of a command, in characters. */
export const LANE_COMMAND_NAME_MAX = 100;
/** The longest description of a command, in characters; a longer one is cut. */
export const LANE_COMMAND_DESCRIPTION_MAX = 300;
/** The longest output of a command, in characters; a longer one is cut. */
export const LANE_COMMAND_OUTPUT_MAX = 4_000;

/**
 * One command: its name without the leading `/`, and what its agent says it does. A name with a space in it is a
 * command with one of the arguments it takes, such as `model openai/gpt-6`: a choice to offer after the command.
 */
export type LaneCommand = { readonly name: string; readonly description?: string };

/**
 * What became of a command. `started`: the agent works on it. `ran`: it ran without the agent, and `output` is what it
 * said, if anything. `terminal`: it needs the lane's terminal (it opens a menu there, or only the terminal has it), so
 * it did nothing. `busy`: it would end the work the agent is at, so it did nothing. `running`: it still runs without
 * the agent, and the same text sent again under its `clientId` answers what became of it.
 */
export type LaneCommandRun = { readonly outcome: "started" | "ran" | "terminal" | "busy" | "running"; readonly output?: string };

/** Whether `text` has the shape of a command: a first word that starts with `/` and is no path. */
export const isLaneCommandText = (text: string): boolean => /^\/[^\s/]+(?:\s|$)/.test(text);

export type LaneCommandsRequest = { readonly laneKey: string };

/**
 * The Worker's answer. `not-found`: no open lane has the key. `unsupported`: the lane's runner is not connected or
 * cannot list commands (an older runner). `no-bridge`: the lane's agent cannot list them (it started before its machine
 * could, or is not omo). `unavailable`: the agent did not answer; `error` says why.
 */
export type LaneCommandsReply =
  | { readonly ok: true; readonly commands: readonly LaneCommand[] }
  | { readonly ok: false; readonly code: "not-found" | "unsupported" | "no-bridge" | "unavailable"; readonly error: string };

// The owner's answer to the question or approval prompt a lane's screen shows (`SupervisorLane.question`):
// `POST /api/supervisor/lanes/<key>/answer` with the JSON body `{ question, option }` or `{ question, text }`. The core
// hands it to the host, the host to the supervisor Worker, which answers it as `dori lane answer` does: the lane's runner
// reads the lane's screen again, and only while it still shows the prompt `question` names does it pick the option (or
// type the text as the prompt's own answer) with the prompt's keys. omo offers no structured answer for these prompts: its
// terminal control endpoint lists no select or confirm dialog and refuses answers to a blocking question.

/** The route of the owner's answers to lane `key`'s on-screen prompt. */
export const laneAnswerPath = (key: string): string => `/api/supervisor/lanes/${encodeURIComponent(key)}/answer`;

/**
 * `question` is the prompt's `SupervisorLaneQuestion.key`. Exactly one of `option` (a 0-based index into its `options`)
 * and `text` (an answer of the owner's own words, only where the prompt takes one: `ownAnswer`), at most
 * LANE_SEND_TEXT_MAX characters after trimming its ends.
 */
export type LaneAnswerRequest =
  | { readonly laneKey: string; readonly question: string; readonly option: number }
  | { readonly laneKey: string; readonly question: string; readonly text: string };

/**
 * The Worker's answer. `answered`: the keys were pressed and the prompt left the screen. `stale`: the lane no longer
 * shows that prompt (it was answered, or another one shows), so nothing was pressed. `takeover`: the owner holds the
 * lane's web terminal. `not-found`: no open lane has the key. `unsupported`: the lane's runner cannot answer prompts (an
 * older runner). `unavailable`: the keys could not be pressed, or the prompt still shows after them. `invalid`: the request
 * was no answer to send (an option the prompt does not list, a text it does not take).
 */
export type LaneAnswerReply =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "stale" | "takeover" | "not-found" | "unsupported" | "unavailable" | "invalid"; readonly error: string };
