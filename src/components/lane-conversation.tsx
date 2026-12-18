import {
  Fragment,
  memo,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type QueryState, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Brain,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  FileIcon,
  Folder,
  ListTodo,
  LoaderCircle,
  Lock,
  MessageCircleQuestion,
  SendHorizontal,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import {
  ChatComposerInput,
  type ChatComposerTrigger,
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
  ChatMessageMetadata,
} from "@astryxdesign/core/Chat";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { Spinner } from "@astryxdesign/core/Spinner";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { type SearchableItem, TypeaheadItem } from "@astryxdesign/core/Typeahead";
import { Button, IconButton } from "@/components/button";
import { hasTouchKeyboard, useTriggerMenuAboveComposer } from "@/components/chat/composer";
import { earlierPrefetchMargin, LoadFailed, useLoadEarlier } from "@/components/chat/conversation";
import { ItemPanel } from "@/components/chat/form-dialog";
import { ConversationMessage } from "@/components/chat/messages";
import { Collapse, CollapseChevron } from "@/components/collapse";
import { LaneSessionStatusLine } from "@/components/lane-session-status";
import { Markdown } from "@/components/task-common";
import {
  commands,
  type ChatFormAnswer,
  type ChatFormItem,
  type ChatMessage as ThreadMessage,
  type ChatPlace,
  type ChatThread,
} from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { useI18n, useMessages } from "@/lib/i18n";
import {
  isLaneDirPath,
  LANE_CONVERSATION_IDLE_POLL_MS,
  LANE_CONVERSATION_WORKING_POLL_MS,
  LANE_SEND_TEXT_MAX,
  type LaneConversation as ConversationWindow,
  type LaneConversationEntry,
  type LaneConversationReply,
  type LaneDirEntry,
} from "@/lib/lane-conversation";
import { laneTodos, type LaneTodo, type LaneTodoPhase, type LaneTodoStatus } from "@/lib/lane-todos";
import { useNarrow } from "@/lib/narrow";
import { chatMessages, queryKeys, unwrap, useChat, useChooseChatAction } from "@/lib/queries";
import { randomId } from "@/lib/random-id";
import { toneText } from "@/lib/status-styles";
import type { SupervisorLaneQuestion } from "@/lib/supervisor-status";
import { cn } from "@/lib/utils";
import type { Messages } from "@/locales/en";
import { reachability, subscribeReachability } from "@/web/connection";
import { answerLaneQuestion, readLaneConversation, readLaneDir, sendLaneMessage } from "@/web/lane-conversation";
import { ApiFailure } from "@/web/session";

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

const pageVisible = () => document.visibilityState === "visible";

/** The version the runner gave the last window read, while that read succeeded: the reads stream from it. */
function streamVersion(state: QueryState<LaneConversationReply, Error>): number | undefined {
  return state.status === "success" && state.data?.ok === true ? state.data.conversation.version : undefined;
}

/** How near its end, in pixels, the conversation counts as scrolled to its end, as the chat counts it. */
const NEAR_END_PX = 40;

/**
 * `shown` with the entries of a newer window, `next`, merged in by id: an entry both hold takes its newer version in
 * place (a tool call whose output came), and one only `shown` holds stays, as the window moved past it. One only `next`
 * holds goes where the session has it: right after the nearest entry before it in `next` that is shown, so that a
 * message delivered between two entries already shown shows between them; one that starts `next`, with no shown entry
 * before it, goes before the first shown entry of `next`. When `next` shares no entry with `shown`, they are appended.
 * A page of the entries before those shown takes them the same way, as its `next`, so that they follow it.
 */
function mergeEntries(
  shown: readonly LaneConversationEntry[],
  next: readonly LaneConversationEntry[],
): readonly LaneConversationEntry[] {
  const known = new Set(shown.map((entry) => entry.id));
  const newer = new Map(next.map((entry) => [entry.id, entry]));
  const before = new Map<string, LaneConversationEntry[]>();
  const after = new Map<string, LaneConversationEntry[]>();
  let anchor: string | undefined;
  let leading: LaneConversationEntry[] = [];
  for (const entry of next) {
    if (known.has(entry.id)) {
      if (anchor === undefined && leading.length > 0) {
        before.set(entry.id, leading);
        leading = [];
      }
      anchor = entry.id;
    } else if (anchor === undefined) {
      leading.push(entry);
    } else {
      const placed = after.get(anchor);
      if (placed === undefined) after.set(anchor, [entry]);
      else placed.push(entry);
    }
  }
  // `leading` is what is left when no entry of `next` is shown: it comes after everything shown.
  return [
    ...shown.flatMap((entry) => [
      ...(before.get(entry.id) ?? []),
      newer.get(entry.id) ?? entry,
      ...(after.get(entry.id) ?? []),
    ]),
    ...leading,
  ];
}

/**
 * The longest answer in the owner's own words a lane's decision takes, in UTF-16 code units: Dori's DECISION_TEXT_MAX
 * (decision-store.ts), which holds such an answer to it.
 */
export const DECISION_TEXT_MAX = 2000;

/** A lane decision card's button key, as Dori writes it (TOODO_CHOICE_KEY): `d17:2`, for option 2 of decision d17. */
const DECISION_KEY = /^d(\d{1,9}):[1-9]$/;

/** An answer in the owner's own words to a lane's decision, as Dori reads it (parseAnswerForm): `d17: <text>`. */
const OWN_WORDS = /^d(\d{1,9}):\s*(\S[\s\S]*)$/i;

/** The id of decision `digits` as Dori names it, by their number: `017` is `d17`. */
const decisionId = (digits: string) => `d${Number(digits)}`;

/** The decision a lane's decision card `message` asks, such as `d17`, named by its buttons' keys; else `null`. */
function decisionOf(message: ThreadMessage): string | null {
  for (const action of message.actions) {
    const key = DECISION_KEY.exec(action.key);
    if (key !== null) return decisionId(key[1]);
  }
  return null;
}

/**
 * The option a lane decision card's button offers, as the decision dialog lists it: Dori puts the option's number
 * before it (toodoCardActions, `N. <option>`), and the dialog numbers its options itself, so `2. Redis` is `Redis`.
 */
const optionOf = (label: string, option: number) =>
  label.startsWith(`${option}. `) ? label.slice(`${option}. `.length) : label;

/** Dori's marker after the recommended option in a decision card's text (toodoCardText): ` \u2190 <recommended>`. */
const RECOMMENDED_MARK = /\s*\u2190 \uCD94\uCC9C$/;

const collapseSpace = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The text `body` of a decision card without the paragraph that is the card's own options list: Dori writes the options
 * into the text as a numbered list, one line per option (`N. <option>`, the recommended one marked), and the panel
 * shows the options from the card's buttons `actions`, whose labels are those lines with spaces collapsed and cut to
 * a length ending with an ellipsis. Only a paragraph whose lines match the labels one for one goes; a text with no
 * such list stays whole.
 */
function withoutOptionsList(body: string, actions: ThreadMessage["actions"]): string {
  const labels = actions.map((action) => action.label);
  const isList = (paragraph: string) => {
    const lines = paragraph.split("\n");
    return (
      lines.length === labels.length &&
      lines.every((line, index) => {
        const text = collapseSpace(line.replace(RECOMMENDED_MARK, ""));
        const label = labels[index];
        return label.endsWith("\u2026") ? text.startsWith(label.slice(0, -1)) : text === label;
      })
    );
  };
  const paragraphs = body.split(/\n\s*\n/);
  const found = paragraphs.findIndex(isList);
  return found === -1 || labels.length === 0 ? body : paragraphs.filter((_, index) => index !== found).join("\n\n");
}

/**
 * Dori's head of a request card, as it writes it (decision-toodo.ts, `tag` and `toodoCardText`): `[<tag> d17]`, where
 * the tag is the Korean word for request (\uC694\uCCAD), with the request's id as for a decision.
 */
const REQUEST_TAG = "\uC694\uCCAD";
const REQUEST_HEAD = new RegExp(`^\\[${REQUEST_TAG} d(\\d{1,9})\\]`);

/**
 * The request a Dori request card `message` makes, such as `d17`: an agent message with no buttons and no form (a
 * request takes only words, so Dori gives its card none) whose first line starts with the request's head; else `null`.
 */
function requestOf(message: ThreadMessage): string | null {
  if (message.author !== "agent" || message.actions.length > 0 || message.form !== null) return null;
  const head = REQUEST_HEAD.exec(message.body.split("\n", 1)[0]);
  return head === null ? null : decisionId(head[1]);
}

/**
 * Whether the task's thread still waits on request `request` (`d17`): its awaiting question, which Dori writes as the
 * request's head and the question (decision-toodo.ts, `toodoWaitLine`), starts with that request's head.
 */
const awaitsRequest = (thread: ChatThread | undefined, request: string) =>
  thread?.awaitingQuestion?.startsWith(`[${REQUEST_TAG} ${request}]`) === true;

/**
 * The decision the owner's chat `message` answers in their own words, and those words, as Dori reads them
 * (parseAnswerForm): a message with no attachments whose whole trimmed body is `d17: <text>`, the text trimmed and at
 * most DECISION_TEXT_MAX characters; `null` for another.
 */
function ownWordsOf(message: ThreadMessage): { readonly decision: string; readonly text: string } | null {
  const match = message.attachments.length === 0 ? OWN_WORDS.exec(message.body.trim()) : null;
  if (match === null) return null;
  const text = match[2].trim();
  return text.length <= DECISION_TEXT_MAX ? { decision: decisionId(match[1]), text } : null;
}

/** A decision or request card of the task's thread and the owner's answers to it, oldest first. */
type Interaction = { readonly card: ThreadMessage; readonly answers: readonly ThreadMessage[] };

/**
 * The decision and request cards across all loaded pages, oldest first, each with only the owner's answers to it: a
 * choice, a form's answers, or an answer in their own words to a decision or request card (`ownWordsOf`), as a copy
 * that holds those words alone, without the id before them. An answer in their own words goes to the newest card of
 * its decision or request. An answer to a card not loaded is left out.
 */
function interactions(messages: readonly ThreadMessage[]): Interaction[] {
  const cards = messages.filter(
    (m) => m.author === "agent" && (m.actions.length > 0 || m.form !== null || requestOf(m) !== null),
  );
  const answers = new Map<number, ThreadMessage[]>(cards.map((card) => [card.id, []]));
  const byDecision = new Map(cards.flatMap((card) => {
    const decision = decisionOf(card) ?? requestOf(card);
    return decision === null ? [] : [[decision, card.id] as const];
  }));
  for (const message of messages) {
    if (message.author !== "user") continue;
    const own = message.choiceOf === null && message.formOf === null ? ownWordsOf(message) : null;
    const card = message.choiceOf?.messageId ?? message.formOf?.messageId ?? (own === null ? undefined : byDecision.get(own.decision));
    if (card !== undefined) answers.get(card)?.push(own === null ? message : { ...message, body: own.text });
  }
  return cards.map((card) => ({ card, answers: answers.get(card.id) ?? [] }));
}

/**
 * What the conversation lists: a session entry at `index`, or a card with the owner's answers to it, which stay
 * together right under the card whenever they came, so that a question and its answer read as a pair.
 */
type Item =
  | { readonly kind: "entry"; readonly entry: LaneConversationEntry; readonly index: number }
  | { readonly kind: "message"; readonly interaction: Interaction };

/**
 * The lane's `entries` and the task's interactions, each oldest first, in one list in time order. An entry's
 * time is its `at`, else the nearest earlier entry's, and an interaction goes before the first entry whose time is later
 * than its card's (`at`, in seconds where an entry's is in milliseconds); the cards come in time order, so those
 * before an entry are the ones not listed yet that are older than it. A card no entry's time is later than comes
 * after the entries, as every card does while no entry has a time, from a runner that sends none.
 */
function interleave(entries: readonly LaneConversationEntry[], interactions: readonly Interaction[]): Item[] {
  const items: Item[] = [];
  let next = 0;
  let time: number | undefined;
  for (const [index, entry] of entries.entries()) {
    time = entry.at ?? time;
    while (time !== undefined && next < interactions.length && interactions[next].card.at * 1000 < time) {
      items.push({ kind: "message", interaction: interactions[next] });
      next += 1;
    }
    items.push({ kind: "entry", entry, index });
  }
  for (const interaction of interactions.slice(next)) items.push({ kind: "message", interaction });
  return items;
}

type ToolEntry = Extract<LaneConversationEntry, { kind: "tool" }>;

/**
 * A member of a run of calls of one tool (`groupCalls`), at `index` among the entries: a call, or how long the agent
 * thought between two of them.
 */
type GroupMember = {
  readonly entry: ToolEntry | Extract<LaneConversationEntry, { kind: "thinking" }>;
  readonly index: number;
};

/** What the conversation lists once consecutive calls of one tool are grouped: an item, or such a run (`ToolGroup`). */
type Row = Item | { readonly kind: "group"; readonly members: readonly GroupMember[] };

/**
 * `items` with each run of consecutive calls of one tool as one row (`ToolGroup`): a run starts and ends with a call
 * and holds at least two calls, all of the same tool, and nothing else than them and how long the agent thought
 * between two of them. Any other item, such as a message or a call of another tool, ends it, and a call of no such run
 * stays an item of its own.
 */
function groupCalls(items: readonly Item[]): Row[] {
  const rows: Row[] = [];
  // The run being gathered: the calls of `tool` so far, with how long the agent thought between them; and how long it
  // thought after the last of them, which joins the run only once another call of the tool follows.
  let tool: string | undefined;
  let run: GroupMember[] = [];
  let after: GroupMember[] = [];
  // Ends the run: two calls or more make a group, and a lone call stays an item of its own, as does what follows it.
  const end = () => {
    if (run.length > 1) rows.push({ kind: "group", members: run });
    else rows.push(...run.map((member) => ({ kind: "entry" as const, ...member })));
    rows.push(...after.map((member) => ({ kind: "entry" as const, ...member })));
    tool = undefined;
    run = [];
    after = [];
  };
  for (const item of items) {
    if (item.kind === "entry" && item.entry.kind === "tool" && item.entry.name === tool) {
      run.push(...after, { entry: item.entry, index: item.index });
      after = [];
    } else if (item.kind === "entry" && item.entry.kind === "thinking" && tool !== undefined) {
      after.push({ entry: item.entry, index: item.index });
    } else {
      end();
      if (item.kind === "entry" && item.entry.kind === "tool") {
        tool = item.entry.name;
        run = [{ entry: item.entry, index: item.index }];
      } else {
        rows.push(item);
      }
    }
  }
  end();
  return rows;
}

/**
 * What became of a tool call: its result came (`done`), or came as an error (`failed`); or it has none, and the session
 * still works on it (`running`) or has left it (`no-result`, as when the session was interrupted).
 */
type ToolStatus = "running" | "done" | "failed" | "no-result";

/**
 * The status of tool call `entry`. `awaited` says whether the session still works on a call without a result: it works,
 * and no message came after the call (calls after it may run beside it).
 */
function toolStatus(entry: ToolEntry, awaited: boolean): ToolStatus {
  if (entry.failed === true) return "failed";
  if (entry.output !== null) return "done";
  return awaited ? "running" : "no-result";
}

/**
 * The icon of each status and the colour it and the status's name take. Each icon has its own shape, so the statuses
 * differ without their colour too. A call that ended well stays quiet, as most do, so that a failed one stands out.
 */
const toolLooks: Record<ToolStatus, { readonly icon: LucideIcon; readonly tone: string }> = {
  running: { icon: LoaderCircle, tone: toneText.info },
  done: { icon: CircleCheck, tone: toneText.neutral },
  failed: { icon: CircleX, tone: "text-destructive" },
  "no-result": { icon: CircleDashed, tone: toneText.neutral },
};

// The row of a tool call on the message column, which heads the call's output. As in the terminal, a call is one
// compact line of muted small text with no box or rule of its own, so that the agent's words read as the conversation
// and its calls as the quiet work between them. The row reaches past the column's edges by its own padding, so that
// its icon lines up with the start of the agent's text while a tint on the row runs wider.
const toolHeader = "-mx-2 flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground";

/**
 * One tool call of the lane's agent as one compact row, as the terminal lists the calls: its status's icon, the
 * tool's name, the call's one line (`title`) when the runner sent one, and the status's name, with the call's output
 * folded under the row in monospace, marked when it was cut. As in the terminal, a title is the row's main text, cut
 * to one line, and the name a monospace label before it; the two share the room the row leaves them, so that a long
 * name leaves a long title at least half of it, on a phone too. Without a title, the name is the main text. A call
 * that is done says so only to a screen reader, as most are; the others say how they ended at the row's end, and a
 * failed one's row and output take the destructive tint, so that it shows at a glance. Until its result comes, a call
 * shows what it wrote so far (`progress`) in place of its output. A call without output, or with empty output, is the
 * row alone, as is a running one that wrote nothing yet. A running call shows open, and folds by itself once the call
 * ends; a call the owner opened or closed stays as they left it. While the call runs, its output shows in a box of
 * fixed height, the same on a phone, with a scroll of its own that keeps the newest line in view as it comes; scrolled
 * up by the owner, the box stays where they put it until they scroll back to its end. Once the call ended, an opened
 * call's output runs at its full length, wrapped, in the conversation's own scroll; the runner caps a long one and
 * marks it cut. It is memoized like `Entry`, and the conversation decides its status. A call of a group of calls
 * (`ToolGroup`) shows indented under the group's name (`nested`), as its output shows under its own name.
 */
const ToolCall = memo(function ToolCall({
  name,
  title,
  output,
  progress,
  truncated,
  status,
  nested,
}: {
  name: string;
  title: string | undefined;
  output: string | null;
  progress: string | undefined;
  truncated: boolean;
  status: ToolStatus;
  nested?: boolean;
}) {
  const t = useMessages().details.lane.conversation;
  // The owner's choice once they opened (`true`) or closed the call; until then it is open while the call runs.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const running = status === "running";
  const open = userOpen ?? running;
  const { icon: Icon, tone } = toolLooks[status];
  const statusName = {
    running: t.toolRunning,
    done: t.toolDone,
    failed: t.toolFailed,
    "no-result": t.toolNoResult,
  }[status];
  const body = output ?? progress;
  const foldable = body !== undefined && body !== "";
  // The box of a running call's output follows its newest line while the owner keeps it scrolled to its end.
  const box = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null && running && following.current) element.scrollTop = element.scrollHeight;
  }, [body, running, open]);
  const label = (
    <span title={name} className="min-w-0 truncate font-mono">
      {name}
    </span>
  );
  // A flex row draws no space between its parts; the spaces keep the words apart where the header is read as one text,
  // as a screen reader reads it: the tool's name, its title, then its status.
  const header = (
    <>
      <Icon aria-hidden className={cn("size-3.5 shrink-0", tone, status === "running" && "motion-safe:animate-spin")} />
      <span className="sr-only">{t.tool} </span>
      {title ? (
        // Columns of `minmax(0, max-content)` share the room: each part gets all it needs while the other leaves it
        // enough, and else an equal share.
        <span className="grid min-w-0 grid-cols-[minmax(0,max-content)_minmax(0,max-content)] items-center gap-1.5">
          {label}{" "}
          <span title={title} className="min-w-0 truncate">
            {title}
          </span>
        </span>
      ) : (
        label
      )}
      {foldable && (
        <ChevronRight aria-hidden className="size-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
      )}
      {output === "" && (
        <>
          {" "}
          <span className="shrink-0 text-muted-foreground">{t.emptyOutput}</span>
        </>
      )}
      {" "}
      {/* A call that is done stays quiet, as most do: only a screen reader says so. */}
      <span className={status === "done" ? "sr-only" : cn("ms-auto shrink-0", tone)}>{statusName}</span>
    </>
  );
  // A failed call's row and output take the destructive tint, so that it stands out among the quiet calls.
  const failed = status === "failed";
  // Ghost bubbles the message column wide line the agent's text and its tool calls up with the column's text; a call of
  // a group starts under the group's name, past its icon.
  return (
    <ChatMessage sender="assistant" className={nested ? "ms-5" : undefined}>
      <ChatMessageBubble variant="ghost" width="100%">
        {foldable ? (
          <details
            open={open}
            // The browser opens a folded call itself to show a match of find in page: the owner opened it.
            onToggle={(event) => {
              if (event.currentTarget.open !== open) setUserOpen(event.currentTarget.open);
            }}
            className="group min-w-0"
          >
            <summary
              className={cn(
                toolHeader,
                "cursor-pointer list-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden",
                failed ? "bg-destructive/10 hover:bg-destructive/15" : "hover:bg-muted",
              )}
              // A click opens or closes the call through `open` rather than by itself, so that the two never disagree.
              onClick={(event) => {
                event.preventDefault();
                // Opened again, a running call's box shows its newest line, wherever it was left.
                if (!open) following.current = true;
                setUserOpen(!open);
              }}
            >
              {header}
            </summary>
            <pre
              ref={box}
              onScroll={(event) => {
                const element = event.currentTarget;
                following.current = element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_END_PX;
              }}
              className={cn(
                // The box starts under the tool's name, past the icon.
                "ms-5 mt-0.5 rounded-md px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere",
                failed ? "bg-destructive/10" : "bg-muted",
                // A running call's output scrolls in its own box rather than growing the conversation.
                running && "max-h-48 overflow-y-auto",
              )}
            >
              {body}
            </pre>
            {truncated && <p className="ms-5 px-2 py-1 text-xs text-muted-foreground">{t.outputTruncated}</p>}
          </details>
        ) : (
          <p className={cn(toolHeader, failed && "bg-destructive/10")}>{header}</p>
        )}
      </ChatMessageBubble>
    </ChatMessage>
  );
});

/**
 * A run of consecutive calls of one tool (`groupCalls`) as one row that folds them, laid out as a call's row
 * (`ToolCall`): an icon, the tool's name, how many calls it made, and the newest call's title as the row's main text,
 * cut to one line. Its icon says that a call runs, else that one failed, else that the calls are done, or that none
 * got a result; at its end it counts the calls that failed, else says that a call runs or that none got a result,
 * and a group whose calls are done says so only to a screen reader, as a call does. A group with a failed call takes
 * the destructive tint. It is folded at first, and still shows the calls that failed or run, so that a failure and a
 * running call's output show at a glance; unfolded, it shows every call, and how long the agent thought between
 * them, in order. Each shows as it does on its own, indented under the group's name, as a message of its own beside
 * the group's row rather than inside it. `awaited` says whether the session still works on the call at an index,
 * should it have no result (`toolStatus`). Keyed by its first call, a group stays folded or unfolded as further calls
 * join it.
 */
function ToolGroup({ members, awaited }: { members: readonly GroupMember[]; awaited: (index: number) => boolean }) {
  const t = useMessages().details.lane.conversation;
  const [open, setOpen] = useState(false);
  const membersId = useId();
  const calls = members.flatMap(({ entry, index }) =>
    entry.kind === "tool" ? [{ entry, status: toolStatus(entry, awaited(index)) }] : [],
  );
  // The calls are all of one tool, and the newest ends the run (`groupCalls`): its title is the row's.
  const { name, title } = calls[calls.length - 1].entry;
  const failed = calls.filter((call) => call.status === "failed").length;
  const status: ToolStatus = calls.some((call) => call.status === "running")
    ? "running"
    : failed > 0
      ? "failed"
      : calls.every((call) => call.status === "no-result")
        ? "no-result"
        : "done";
  const { icon: Icon, tone } = toolLooks[status];
  // How many calls failed, while any did, else what became of the calls, as a call's row says it.
  const outcome =
    failed > 0
      ? t.toolCallsFailed(failed)
      : { running: t.toolRunning, done: t.toolDone, failed: t.toolFailed, "no-result": t.toolNoResult }[status];
  return (
    <>
      <ChatMessage sender="assistant">
        <ChatMessageBubble variant="ghost" width="100%">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={membersId}
            onClick={() => setOpen(!open)}
            className={cn(
              toolHeader,
              // A button is only as wide as its content: as wide as the column, with its padding outside that width,
              // it reaches past the column's edges as a call's row does.
              "box-content w-full cursor-pointer text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              failed > 0 ? "bg-destructive/10 hover:bg-destructive/15" : "hover:bg-muted",
            )}
          >
            <Icon aria-hidden className={cn("size-3.5 shrink-0", tone, status === "running" && "motion-safe:animate-spin")} />
            <span className="sr-only">{t.tool} </span>
            {/* The name and the title share the room as a call's do (`ToolCall`), with the count between them. */}
            <span
              className={cn(
                "grid min-w-0 items-center gap-1.5",
                title
                  ? "grid-cols-[minmax(0,max-content)_max-content_minmax(0,max-content)]"
                  : "grid-cols-[minmax(0,max-content)_max-content]",
              )}
            >
              <span title={name} className="min-w-0 truncate font-mono">
                {name}
              </span>{" "}
              <span className="tabular-nums">{t.toolCalls(calls.length)}</span>
              {title && (
                <>
                  {" "}
                  <span title={title} className="min-w-0 truncate">
                    {title}
                  </span>
                </>
              )}
            </span>
            <ChevronRight
              aria-hidden
              className={cn("size-3 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
            />{" "}
            {/* A group whose calls are done stays quiet, as such a call does: only a screen reader says so. */}
            <span
              className={status === "done" ? "sr-only" : cn("ms-auto shrink-0", failed > 0 ? "text-destructive" : tone)}
            >
              {outcome}
            </span>
          </button>
        </ChatMessageBubble>
      </ChatMessage>
      {/* The calls show as messages of their own, laid out in the list beside the group's row rather than in a box. */}
      <div id={membersId} className="contents">
        {members.map(({ entry, index }) => {
          if (entry.kind === "thinking") return open && <Thought key={entry.id} ms={entry.ms} nested />;
          const callStatus = toolStatus(entry, awaited(index));
          // Folded, the group still shows a call that failed or runs.
          return (
            (open || callStatus === "failed" || callStatus === "running") && (
              <ToolCall
                key={entry.id}
                name={entry.name}
                title={entry.title}
                output={entry.output}
                progress={entry.progress}
                truncated={entry.truncated === true}
                status={callStatus}
                nested
              />
            )
          );
        })}
      </div>
    </>
  );
}

/**
 * One message of the conversation: the owner's, in a bubble, or its agent's text, across the column without one. The
 * session calls the supervisor a user too, so what it types, marked `[LEAD]` or `[dori]`, folds into a muted system
 * line instead of an owner's bubble. It is memoized, so a read that left the message as it was neither renders it nor
 * parses its Markdown again.
 */
const Entry = memo(function Entry({
  entry,
}: {
  entry: Extract<LaneConversationEntry, { kind: "user" | "assistant" }>;
}) {
  const t = useMessages().details.lane.conversation;
  const cut = entry.truncated === true ? <ChatMessageMetadata footer={t.truncated} /> : undefined;
  const plain = <span className="whitespace-pre-wrap break-words-keep">{entry.text}</span>;
  if (entry.kind === "user" && (entry.text.startsWith("[LEAD]") || entry.text.startsWith("[dori]"))) {
    return (
      <ChatMessage sender="assistant">
        <ChatMessageBubble variant="ghost" width="100%">
          <details className="-mx-2 px-2 py-1 text-xs text-muted-foreground">
            <summary className="cursor-pointer">{t.systemMessage}</summary>
            {plain}
            {cut}
          </details>
        </ChatMessageBubble>
      </ChatMessage>
    );
  }
  return entry.kind === "user" ? (
    <ChatMessage sender="user">
      {/* Muted rather than the chat's own tint: a lane gets its messages through Dori, the owner's too, which
          `SentMessage` shows in the same muted bubble while on their way, so it does not change as the copy comes. */}
      <ChatMessageBubble className="bg-muted" metadata={cut}>
        {plain}
      </ChatMessageBubble>
    </ChatMessage>
  ) : (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%" metadata={cut}>
        <Suspense fallback={plain}>
          <Markdown source={entry.text} className="text-inherit" />
        </Suspense>
      </ChatMessageBubble>
    </ChatMessage>
  );
});

/** The assistant message the lane's agent is writing now, as far as it came; replaced by its entry once it ends. */
function LiveMessage({ text }: { text: string }) {
  const plain = <span className="whitespace-pre-wrap break-words-keep">{text}</span>;
  return (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%">
        <div aria-live="polite" aria-busy>
          <Suspense fallback={plain}>
            <Markdown source={text} className="text-inherit" />
          </Suspense>
        </div>
      </ChatMessageBubble>
    </ChatMessage>
  );
}

/**
 * A muted line of small text after `icon` that says something of the lane's agent and is no message or call of its
 * own. It is laid out as a tool call's row is, in a ghost bubble the message column wide, so that its icon lines up
 * with those of the calls. `role` is that of a line that says what happens now. In a group of calls (`ToolGroup`),
 * it shows indented under the group's name as the group's calls do (`nested`).
 */
function MutedLine({
  icon: Icon,
  iconClassName,
  role,
  nested,
  children,
}: {
  icon: LucideIcon;
  iconClassName?: string;
  role?: "status" | "timer";
  nested?: boolean;
  children: ReactNode;
}) {
  return (
    <ChatMessage sender="assistant" className={nested ? "ms-5" : undefined}>
      <ChatMessageBubble variant="ghost" width="100%">
        <p role={role} className={toolHeader}>
          <Icon aria-hidden className={cn("size-3.5 shrink-0", iconClassName)} />
          {children}
        </p>
      </ChatMessageBubble>
    </ChatMessage>
  );
}

/** The line that says the lane's session works while nothing else on screen does, as the terminal says it. */
function WorkingLine() {
  const t = useMessages().details.lane.conversation;
  return (
    <MutedLine icon={LoaderCircle} iconClassName="motion-safe:animate-spin" role="status">
      {t.working}
    </MutedLine>
  );
}

/**
 * `ms` milliseconds as omo's terminal writes how long its agent thought (`Thought: 20ms`): in milliseconds under a
 * second, in seconds to a tenth under a minute, and past that in the two largest units of days, hours, minutes, and
 * seconds, each whole.
 */
export function thinkingDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1_000)}s`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
  return `${Math.floor(ms / 86_400_000)}d ${Math.floor((ms % 86_400_000) / 3_600_000)}h`;
}

/**
 * How long the lane's agent thought before a message of its, `ms`, as the terminal says it: a muted line rather than a
 * message, as it holds nothing of what the agent thought, which the runner never sends. Between two calls of a group
 * (`ToolGroup`), it shows indented as they do (`nested`).
 */
function Thought({ ms, nested }: { ms: number; nested?: boolean }) {
  const t = useMessages().details.lane.conversation;
  return (
    <MutedLine icon={Brain} nested={nested}>
      {t.thought(thinkingDuration(ms))}
    </MutedLine>
  );
}

/**
 * The line that says the lane's agent thinks now, in the working line's place, and how long it has thought so far:
 * `ms`, as long as it had thought when the read that said so answered at `since` (milliseconds since the epoch),
 * counted on here each second. A timer rather than a status, so that a screen reader does not read it out each second.
 */
function ThinkingLine({ ms, since }: { ms: number; since: number }) {
  const t = useMessages().details.lane.conversation;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(tick);
  }, []);
  return (
    <MutedLine icon={Brain} iconClassName="motion-safe:animate-pulse" role="timer">
      {t.thinking(thinkingDuration(ms + Math.max(0, now - since)))}
    </MutedLine>
  );
}

/**
 * How each to-do status shows: its icon, the icon's colour, and the to-do's text. Each icon has its own shape, so the
 * statuses differ without their colour too, as the tool calls' do. The to-do under way stands out, and those done or
 * dropped step back, struck through. It takes a still mark rather than a spinner: a to-do stays under way while the
 * session idles or waits on the owner.
 */
const todoLooks: Record<LaneTodoStatus, { readonly icon: LucideIcon; readonly tone: string; readonly text: string }> = {
  completed: { icon: CircleCheck, tone: toneText.neutral, text: "text-muted-foreground line-through" },
  in_progress: { icon: CircleDot, tone: toneText.info, text: "font-medium" },
  pending: { icon: Circle, tone: toneText.neutral, text: "" },
  dropped: { icon: CircleSlash, tone: toneText.neutral, text: "text-muted-foreground line-through" },
};

/** A to-do's status before its text: the status's icon, and its name, which only a screen reader reads. */
function TodoMark({ status, className }: { status: LaneTodoStatus; className?: string }) {
  const t = useMessages().details.lane.conversation;
  const { icon: Icon, tone } = todoLooks[status];
  const name = {
    completed: t.todoCompleted,
    in_progress: t.todoInProgress,
    pending: t.todoPending,
    dropped: t.todoDropped,
  }[status];
  return (
    <>
      <Icon aria-hidden className={cn("size-3.5 shrink-0", tone, className)} />
      <span className="sr-only">{name} </span>
    </>
  );
}

/**
 * Fits `box`, the scrolling box of the pinned to-do list (`TodoList`), to whole rows, so that none shows cut at its top
 * or bottom edge. Each phase's name and each to-do is a row, and a phase's name stays with its first to-do: the box
 * neither starts on that to-do without the name above it nor ends on the name without it. A list that fits under the
 * box's cap, its `max-height`, shows whole. A longer one starts at the row above `current`, the to-do under way (else
 * the next one), so that a row of context shows above it, or at `current` itself when the cap leaves no room for both;
 * with no such to-do, at the row now at its top. The box then takes the height of the whole rows from there that fit
 * under the cap, and at the list's end the rows above them fill what is left. The rows are measured against the box,
 * which positions them (`relative`) and has no vertical padding, so that its edges fall on theirs.
 */
function placeTodos(box: HTMLElement, current: HTMLElement | null) {
  // Read first: letting go of the box's height may clamp its scroll.
  const scrolled = box.scrollTop;
  box.style.height = "";
  const cap = box.clientHeight;
  if (box.scrollHeight <= cap) return;
  const rows = [...box.querySelectorAll<HTMLElement>("p, li")];
  const top = (row: number) => rows[row].offsetTop;
  const bottom = (row: number) => rows[row].offsetTop + rows[row].offsetHeight;
  // The row a box showing `row` at its top starts on: the name above it, when it is its phase's first to-do.
  const start = (row: number) => (row > 0 && rows[row - 1].tagName === "P" ? row - 1 : row);
  const at = current === null ? -1 : rows.indexOf(current);
  let first = 0;
  if (at === -1) {
    while (first + 1 < rows.length && top(first + 1) <= scrolled) first += 1;
    first = start(first);
  } else {
    first = at > 0 ? start(at - 1) : 0;
    if (bottom(at) - top(first) > cap) first = start(at);
  }
  let last = first;
  while (last + 1 < rows.length && bottom(last + 1) - top(first) <= cap) last += 1;
  if (last === rows.length - 1) {
    while (first > 0 && bottom(last) - top(start(first - 1)) <= cap) first = start(first - 1);
  } else if (last > first && rows[last].tagName === "P") {
    last -= 1;
  }
  box.style.height = `${bottom(last) - top(first)}px`;
  box.scrollTop = top(first);
}

/**
 * The rows of the pinned to-do list (`LaneTodos`): each to-do of `phases` with its status, under its phase's name when
 * there is more than one phase. They show whole while they fit under a cap: 12rem, 15rem from `md` up, where the list
 * always shows and the conversation has more room, and 10rem in a window too short to spare more (`short`, such as a
 * phone held sideways, which is `md` wide). A longer list scrolls in a box of its own whose edges fall between rows
 * (`placeTodos`): as the list shows, and whenever `current`, the to-do under way (else the next one), changes, the box
 * scrolls to the row above that to-do and takes the height of the whole rows from there. It is placed so again when
 * to-dos or phases come or go, and when the window resizes, which can rewrap the rows or change the cap: the height it
 * took before would then cut rows. A list scrolled by hand stays where it was put until it is placed again, its scroll
 * snapping to the top of a row (to a phase's name rather than to its first to-do). As it shows, it is placed in a
 * layout effect of its own, which runs before that of the `Collapse` it unfolds in, so that the slide ends at the
 * height the list keeps.
 */
function TodoList({ phases, current }: { phases: readonly LaneTodoPhase[]; current: LaneTodo | undefined }) {
  const box = useRef<HTMLDivElement>(null);
  const currentRow = useRef<HTMLLIElement>(null);
  const todos = phases.flatMap((phase) => phase.tasks);
  const place = current === undefined ? -1 : todos.indexOf(current);
  useLayoutEffect(() => {
    // Only as the list shows, when that to-do changes, and when to-dos or phases come or go, rather than on every read,
    // which parses the list again, so that a list scrolled by hand stays where it was put; in the list's own scroll,
    // which leaves the page where it is.
    if (box.current !== null) placeTodos(box.current, currentRow.current);
  }, [place, current?.content, todos.length, phases.length]);
  useEffect(() => {
    // A resize can rewrap the rows or change the cap, so the height the box took may cut rows; placing it again also
    // takes back a scroll by hand.
    const resized = () => {
      if (box.current !== null) placeTodos(box.current, currentRow.current);
    };
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, []);
  const named = phases.length > 1;
  return (
    <div
      ref={box}
      className="relative max-h-48 snap-y snap-mandatory space-y-1.5 overflow-y-auto px-3 text-xs short:max-h-40 md:max-h-60"
    >
      {phases.map((phase, number) => (
        <div key={number}>
          {named && (
            <p className="snap-start pb-0.5 text-xs font-medium break-words-keep text-muted-foreground">{phase.name}</p>
          )}
          <ul className="flex flex-col gap-1">
            {phase.tasks.map((todo, index) => (
              <li
                key={index}
                ref={todo === current ? currentRow : undefined}
                // A phase's first to-do snaps with its name, above it.
                className={cn("flex min-w-0 items-start gap-1.5", (!named || index > 0) && "snap-start")}
              >
                <TodoMark status={todo.status} className="mt-px" />
                <span className={cn("min-w-0 break-words-keep", todoLooks[todo.status].text)}>
                  {todo.content}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/**
 * The lane's to-do list, as its agent's omo `todo` tool last showed it among `entries` (`laneTodos`), pinned between
 * the conversation and its composer so that it shows however far the conversation scrolls, as the terminal pins its
 * todo panel. Its header counts the to-dos done, the dropped ones with them as omo counts them. Under it each to-do
 * shows with its status, under its phase's name when the list has more than one phase (`TodoList`): a list that fits
 * under its cap shows whole, and a longer one scrolls in a box of its own rather than taking the conversation's room,
 * showing only whole rows, from the row above the to-do under way (else the next one) as that to-do comes. On a phone
 * the header folds and unfolds the list, folded at first, and names that to-do while it is folded; from `md` up the
 * list always shows, without a toggle. Nothing shows while the list holds no to-do.
 */
function LaneTodos({ entries }: { entries: readonly LaneConversationEntry[] }) {
  const t = useMessages().details.lane.conversation;
  const phases = useMemo(() => (laneTodos(entries) ?? []).filter((phase) => phase.tasks.length > 0), [entries]);
  const narrow = useNarrow();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const todos = phases.flatMap((phase) => phase.tasks);
  const current =
    todos.find((todo) => todo.status === "in_progress") ?? todos.find((todo) => todo.status === "pending");
  const folded = narrow && !expanded;
  if (todos.length === 0) return null;
  const done = todos.filter((todo) => todo.status === "completed" || todo.status === "dropped").length;
  const header = "flex w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-xs";
  // The spaces keep the words apart where the header is read as one text, as the tool calls' headers do.
  const summary = (
    <>
      <ListTodo aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 font-medium">{t.todos}</span>{" "}
      <span className="shrink-0 text-muted-foreground tabular-nums">{t.todosCount(done, todos.length)}</span>
      {folded && current !== undefined && (
        <>
          {" "}
          <span className="flex min-w-0 items-center gap-1.5">
            <TodoMark status={current.status} />
            <span className="min-w-0 truncate">{current.content}</span>
          </span>
        </>
      )}
    </>
  );
  return (
    <div role="region" aria-label={t.todosLabel} className="shrink-0 border-t bg-muted/40">
      {narrow ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          title={expanded ? t.todoHide : t.todoShow}
          className={cn(
            header,
            "min-h-11 text-start hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          )}
          onClick={() => setExpanded(!expanded)}
        >
          {summary}
          <CollapseChevron open={expanded} className="ms-auto size-3.5 text-muted-foreground" />
        </button>
      ) : (
        <div className={header}>{summary}</div>
      )}
      <div id={listId}>
        {/* The space under the rows is the fold's rather than their box's, so that it shows however they scroll. */}
        <Collapse open={!folded} className="pb-2">
          <TodoList phases={phases} current={current} />
        </Collapse>
      </div>
    </div>
  );
}

/** A text the owner sent the lane, shown as theirs until the lane's copy of it shows. */
type Sent = {
  readonly key: number;
  readonly text: string;
  /** The ids of the entries that showed as it was sent: the lane's copy of it is none of them, wherever it shows. */
  readonly seen: ReadonlySet<string>;
  /** The lane did not confirm that it took the text. */
  readonly unconfirmed: boolean;
};

/** How much of a sent text's start finds where a copy of it that was cut short starts. */
const COPY_START = 80;

/**
 * Whether `entry` is the lane's copy of `text`, a text the owner sent it: a message the lane received that holds the
 * text under the line Dori puts above it, or, cut short (`truncated`), holds the text from its start up to the cut.
 */
function isCopyOf(entry: LaneConversationEntry, text: string): boolean {
  if (entry.kind !== "user") return false;
  if (entry.text.includes(text)) return true;
  const start = entry.truncated === true ? entry.text.indexOf(text.slice(0, COPY_START)) : -1;
  return start !== -1 && text.startsWith(entry.text.slice(start));
}

/**
 * A text the owner sent, in the same muted bubble as the lane's copy of it that replaces it, so that it does not change
 * colour then. It says it is sending until the copy comes, and that it is not confirmed when the lane did not confirm
 * that it took it.
 */
function SentMessage({ text, unconfirmed }: { text: string; unconfirmed: boolean }) {
  const t = useMessages().details.lane.conversation;
  return (
    <ChatMessage sender="user">
      <ChatMessageBubble
        className="bg-muted"
        metadata={<ChatMessageMetadata footer={unconfirmed ? t.notConfirmed : t.sending} />}
      >
        <span className="whitespace-pre-wrap break-words-keep">{text}</span>
      </ChatMessageBubble>
    </ChatMessage>
  );
}

/**
 * What became of the owner's answer to the prompt a lane shows: under way, or taken by the lane, with the option it
 * picked (`null` for an answer in the owner's own words); too late, as the lane no longer showed the prompt (`stale`);
 * refused, as the owner holds the lane's terminal (`takeover`) or its runner cannot answer prompts (`unsupported`); or
 * failed, with why.
 */
type Answering =
  | { readonly state: "sending" | "answered"; readonly option: number | null }
  | { readonly state: "stale" | "takeover" | "unsupported" }
  | { readonly state: "failed"; readonly reason: string };

/**
 * The question or approval prompt lane `laneKey` waits on (`question`), as a card in its composer's place that the
 * owner answers as they would in the lane's terminal (`answerLaneQuestion`): a line with the prompt's header, else that
 * the lane waits for an answer, and how many questions it holds when it asks several in turn; the question; a button
 * for each of its options; and, when the prompt takes one, a field for an answer in the owner's own words, trimmed and
 * at most LANE_SEND_TEXT_MAX characters. An answer names the prompt by its key, so the lane's runner presses nothing
 * once its screen shows another. While an answer is under way the card takes no other. Once the lane took it, or no
 * longer showed the prompt (`stale`), the card says so and takes none until the lane shows another prompt or none:
 * callers key the card by the prompt's key, so the next prompt starts a new one. A refusal or a failure says why, and
 * the card takes an answer again. The terminal, which shows the prompt as it is, opens from the card at any time
 * (`onShowTerminal`).
 */
function QuestionCard({
  laneKey,
  question,
  onShowTerminal,
}: {
  laneKey: string;
  question: SupervisorLaneQuestion;
  onShowTerminal: () => void;
}) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const questionId = useId();
  const [own, setOwn] = useState("");
  const [answering, setAnswering] = useState<Answering | null>(null);
  const sending = answering?.state === "sending";
  // An answer under way, taken, or too late leaves nothing to answer here until the lane shows another prompt.
  const settled = sending || answering?.state === "answered" || answering?.state === "stale";
  const chosen = answering?.state === "sending" || answering?.state === "answered" ? answering.option : undefined;
  const text = own.trim();
  const tooLong = text.length > LANE_SEND_TEXT_MAX;
  const answer = async (choice: { readonly option: number } | { readonly text: string }) => {
    if (settled) return;
    const option = "option" in choice ? choice.option : null;
    setAnswering({ state: "sending", option });
    let outcome: Answering;
    try {
      const reply = await answerLaneQuestion(laneKey, { question: question.key, ...choice });
      outcome = reply.ok
        ? { state: "answered", option }
        : reply.code === "stale" || reply.code === "takeover" || reply.code === "unsupported"
          ? { state: reply.code }
          : { state: "failed", reason: reply.error };
    } catch (error) {
      outcome = { state: "failed", reason: errorMessage(error instanceof Error ? error : new Error(String(error)), m) };
    }
    setAnswering(outcome);
  };
  const problem =
    answering?.state === "takeover"
      ? t.answerTakeover
      : answering?.state === "unsupported"
        ? t.answerUnsupported
        : answering?.state === "failed"
          ? t.answerFailed(answering.reason)
          : null;
  return (
    <div role="region" aria-label={t.questionLabel} className="flex shrink-0 flex-col gap-2 border-t px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {/* The space keeps the header and the count apart where the line is read as one text. */}
        <p className={cn("flex min-w-0 flex-1 basis-48 flex-wrap items-center gap-x-1.5 text-xs", toneText.attention)}>
          <MessageCircleQuestion aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 font-medium break-words-keep">{question.header ?? t.questionTitle}</span>
          {question.pending > 1 && (
            <>
              {" "}
              <span className="text-muted-foreground tabular-nums">{t.questionCount(question.pending)}</span>
            </>
          )}
        </p>
        <Button
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          label={t.openTerminal}
          icon={<SquareTerminal />}
          onClick={onShowTerminal}
        />
      </div>
      {/* A long question scrolls in a box of its own, leaving the conversation its room. */}
      <p id={questionId} className="max-h-32 overflow-y-auto text-sm whitespace-pre-wrap break-words-keep">
        {question.text}
      </p>
      {question.options.length > 0 && (
        <div role="group" aria-labelledby={questionId} className="flex flex-wrap gap-2">
          {question.options.map((option, index) => (
            <Button
              key={index}
              changesData
              size="sm"
              // The option picked stands out while it goes and once the lane took it.
              variant={chosen === index ? "primary" : "secondary"}
              className="max-w-full max-md:min-h-11"
              label={option}
              isLoading={sending && chosen === index}
              isDisabled={settled && !(sending && chosen === index)}
              onClick={() => void answer({ option: index })}
            />
          ))}
        </div>
      )}
      {question.ownAnswer && (
        <form
          className="flex items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (text !== "" && !tooLong) void answer({ text });
          }}
        >
          <TextInput
            size="sm"
            label={t.ownAnswer}
            isLabelHidden
            placeholder={t.ownAnswerPlaceholder}
            containerClassName="min-w-0 flex-1"
            controlClassName="max-md:min-h-11"
            value={own}
            onChange={setOwn}
            isDisabled={settled}
          />
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="shrink-0 max-md:min-h-11"
            label={t.answer}
            isLoading={sending && chosen === null}
            isDisabled={text === "" || tooLong || (settled && !(sending && chosen === null))}
          />
        </form>
      )}
      {tooLong && (
        <p role="status" className="text-xs break-words-keep text-destructive">
          {t.tooLong(text.length, LANE_SEND_TEXT_MAX)}
        </p>
      )}
      {question.options.length === 0 && !question.ownAnswer && (
        <p className="text-xs break-words-keep text-muted-foreground">{t.askingHint}</p>
      )}
      {answering?.state === "answered" && (
        <p role="status" className={cn("text-xs break-words-keep", toneText.success)}>
          {t.answered}
        </p>
      )}
      {answering?.state === "stale" && (
        <p role="status" className="text-xs break-words-keep text-muted-foreground">
          {t.answerStale}
        </p>
      )}
      {problem !== null && (
        <p role="alert" className="text-xs break-words-keep text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}

/** How many entries of a folder the composer's `@` menu lists at most. */
const suggestedEntryCount = 50;

/**
 * The entries of a folder that the composer's `@` menu suggests for `filter`, the text typed after the folder's path,
 * ignoring case: those whose name starts with it, then those whose name holds it further on, with folders before files
 * in each. A bare folder path lists the folder as its runner does, folders first.
 */
export function suggestedEntries(entries: readonly LaneDirEntry[], filter: string): LaneDirEntry[] {
  const text = filter.toLocaleLowerCase();
  const named = entries.map((entry) => ({ entry, name: entry.name.toLocaleLowerCase() }));
  const foldersFirst = (matching: typeof named) => [
    ...matching.filter(({ entry }) => entry.dir),
    ...matching.filter(({ entry }) => !entry.dir),
  ];
  return [
    ...foldersFirst(named.filter(({ name }) => name.startsWith(text))),
    ...foldersFirst(named.filter(({ name }) => !name.startsWith(text) && name.includes(text))),
  ]
    .slice(0, suggestedEntryCount)
    .map(({ entry }) => entry);
}

/**
 * What picking `path` in the composer's `@` menu writes: `@` and the path, quoted after the `@` when it holds
 * whitespace, as omo writes a mention. A folder's path ends with `/` and nothing follows it, so that the menu goes on
 * into the folder; a file's is followed by a space, which ends the mention.
 */
function mention(path: string, dir: boolean): string {
  const written = dir ? `${path}/` : path;
  return `@${/\s/.test(written) ? `"${written}"` : written}${dir ? "" : " "}`;
}

/** A folder of a lane's working folder as the composer's `@` menu knows it: its entries, or why they are not listed. */
type Listing =
  | { readonly entries: readonly LaneDirEntry[] }
  // `failure` is the text the menu shows. `again` when the core did not answer, such as with no connection, so the
  // folder is read again when next typed.
  | { readonly failure: string; readonly again: boolean };

/**
 * The composer's `@` menu, which completes the path of a file or folder in lane `laneKey`'s working folder one folder
 * at a time: the text after the `@` up to its last `/` names the folder (none, the working folder itself), and what
 * follows picks among its entries (`suggestedEntries`). Each folder is read once (`readLaneDir`) while the menu lasts,
 * so typing only filters what was read. A folder path the core refuses (`isLaneDirPath`) is not read and lists nothing,
 * as a folder that could not be read does, whose menu says why. Picking an entry writes its mention (`mention`).
 * Astryx closes its menu on a pick and opens one only on input, so picking a folder sends an input event to the
 * editable in `composer`, the input box, once the folder's path is in it, which opens the menu on that folder.
 */
function laneDirTrigger(laneKey: string, m: Messages, composer: RefObject<HTMLElement | null>): ChatComposerTrigger {
  const t = m.details.lane.conversation;
  // Each folder's listing by its path, or the read under way, which every query of the folder shares.
  const listings = new Map<string, Listing | Promise<Listing>>();
  // The folder the menu last asked for, whose failure its empty text says.
  let asked = "";
  const listing = (folder: string): Listing | Promise<Listing> => {
    const known = listings.get(folder);
    if (known !== undefined && !("again" in known && known.again)) return known;
    const read = readLaneDir(laneKey, folder)
      .then(
        (reply): Listing => {
          if (reply.ok) return { entries: reply.dir.entries };
          // A path that names no folder holds nothing to list.
          if (reply.code === "not-found" || reply.code === "invalid") return { entries: [] };
          // A runner older than the listing, or not connected, cannot list anything either.
          if (reply.code === "unsupported") return { failure: t.filesRunnerOutdated, again: false };
          return { failure: t.filesFailed(reply.error), again: false };
        },
        (error: unknown): Listing => {
          // A core that answers with a bare 404 predates the route: asking again would not change its answer.
          if (error instanceof ApiFailure && error.status === 404) return { failure: t.filesServerOutdated, again: false };
          const reason = errorMessage(error instanceof Error ? error : new Error(String(error)), m);
          return { failure: t.filesFailed(reason), again: true };
        },
      )
      .then((settled) => {
        listings.set(folder, settled);
        return settled;
      });
    listings.set(folder, read);
    return read;
  };
  const search = (query: string): SearchableItem[] | Promise<SearchableItem[]> => {
    const slash = query.lastIndexOf("/");
    const folder = slash < 0 ? "" : query.slice(0, slash);
    asked = folder;
    if (!isLaneDirPath(folder)) return [];
    const items = (known: Listing): SearchableItem[] =>
      "failure" in known
        ? []
        : suggestedEntries(known.entries, query.slice(slash + 1)).map((entry) => ({
            id: folder === "" ? entry.name : `${folder}/${entry.name}`,
            label: entry.dir ? `${entry.name}/` : entry.name,
          }));
    const known = listing(folder);
    return known instanceof Promise ? known.then(items) : items(known);
  };
  return {
    character: "@",
    menuLabel: t.filesMenu,
    loadingText: t.filesLoading,
    // Astryx reads it each time it draws the menu, so it says why the folder last asked for could not be read.
    get emptySearchText() {
      const known = listings.get(asked);
      return known !== undefined && "failure" in known ? known.failure : t.noMatchingFiles;
    },
    searchSource: { bootstrap: () => search(""), search },
    // A row is the entry's name, a folder's ending in `/`, over its path in the working folder, which is its ID.
    renderItem: (item) => {
      const Icon = item.label.endsWith("/") ? Folder : FileIcon;
      return (
        <TypeaheadItem
          // Astryx sizes the item to its text: a long path would widen the menu rather than end in an ellipsis.
          className="min-w-0 flex-1"
          item={item}
          icon={<Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
          description={item.id}
        />
      );
    },
    onSelect: (item) => {
      const dir = item.label.endsWith("/");
      if (dir) {
        setTimeout(() =>
          composer.current?.querySelector("[contenteditable]")?.dispatchEvent(new Event("input", { bubbles: true })),
        );
      }
      return mention(item.id, dir);
    },
  };
}

/**
 * Posts the owner's answer in their own words to a lane's decision or request `decision` (`d17`) to the task's thread
 * (`place`), as the message Dori takes for that answer: `d17: <text>` (`ownWordsOf`). `post` takes the text trimmed,
 * and calls `onPosted` once the thread was read again, as the chat reads it after a send, so that the answer shows as
 * the card's pair by then. Posted again unchanged, an answer goes under the same client id, so the thread stores it
 * once should the first try have reached the server.
 */
function useOwnWords(decision: string, place: ChatPlace) {
  const queryClient = useQueryClient();
  // The body last sent and its client id, which sending that body again reuses.
  const sent = useRef<{ readonly body: string; readonly clientId: string } | null>(null);
  const answer = useMutation({
    mutationFn: (body: string) => {
      const clientId = sent.current?.body === body ? sent.current.clientId : randomId();
      sent.current = { body, clientId };
      return unwrap(commands.sendChatMessage(place, body, clientId, []));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.chat }),
  });
  const post = (text: string, onPosted: () => void) =>
    answer.mutate(`${decision}: ${text}`, {
      onSuccess: () => {
        sent.current = null;
        onPosted();
      },
    });
  return { post, sending: answer.isPending, error: answer.error };
}

/**
 * Under a field for the owner's own words, `text` as it would be posted: that it is longer than DECISION_TEXT_MAX
 * characters, which holds it back, else why the last post failed (`error`).
 */
function OwnWordsNote({ text, error }: { text: string; error: Error | null }) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  if (text.length > DECISION_TEXT_MAX) {
    return (
      <p role="status" className="text-xs break-words-keep text-destructive">
        {t.tooLong(text.length, DECISION_TEXT_MAX)}
      </p>
    );
  }
  return error === null ? null : (
    <p role="alert" className="text-xs break-words-keep text-destructive">
      {t.answerFailed(errorMessage(error, m))}
    </p>
  );
}

/**
 * Lane decision card `card`, which asks decision `decision` (`d17`), as the decision dialog asks one question
 * (`ItemPanel`): the card's text as Markdown in the question's place, left without its own list of the options since
 * they show below (`withoutOptionsList`), the labels of its buttons as the options with the one Dori recommends
 * marked, and, while the decision takes answers in the open lane (`open`), a field for the owner's own words and one
 * button that answers with the option chosen, as the card's buttons do, or with the words, posted to the task's
 * thread (`place`, `useOwnWords`). The option chosen on the card shows chosen at first. Once the
 * decision is closed, or in a closed lane, the options show read only with the one chosen on the card, and a closed
 * decision says that its choice was applied.
 */
function DecisionPanel({
  card,
  decision,
  place,
  open,
}: {
  card: ThreadMessage;
  decision: string;
  place: ChatPlace;
  open: boolean;
}) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const choose = useChooseChatAction();
  const words = useOwnWords(decision, place);
  // The option chosen on the card, by its number among the options; 0 while none is.
  const chosen = card.actions.findIndex((action) => action.key === card.chosen?.key) + 1;
  const recorded: ChatFormAnswer | undefined =
    chosen === 0 ? undefined : { item: decision, choice: chosen, text: null };
  const [given, setGiven] = useState(recorded);
  // A closed decision takes no answer, nor does a card that takes no other choice once one is chosen.
  const readOnly = !open || card.actionsClosed !== null || (chosen !== 0 && !card.changeable);
  const answer = readOnly ? recorded : given;
  const recommended = card.actions.findIndex((action) => action.style === "primary") + 1;
  const question = withoutOptionsList(card.body, card.actions);
  const item: ChatFormItem = {
    id: decision,
    // It names the options for a screen reader, as the chat names a card's buttons; the card's text shows in its place.
    question: m.chat.choices,
    details: [],
    options: card.actions.map((action, index) => optionOf(action.label, index + 1)),
    recommend: recommended === 0 ? null : recommended,
    allowText: !readOnly,
  };
  const choice = answer?.choice ?? null;
  const text = answer === undefined || choice !== null ? "" : (answer.text ?? "").trim();
  const sending = choose.isPending || words.sending;
  // An option other than the one chosen on the card, or words short enough to post.
  const ready = choice === null ? text !== "" && text.length <= DECISION_TEXT_MAX : choice !== chosen;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || sending) return;
        if (choice !== null) {
          choose.mutate({ messageId: card.id, key: card.actions[choice - 1].key, clientId: randomId() });
        } else {
          // The field empties once the words went, unless the owner changed the answer meanwhile.
          words.post(text, () => setGiven((current) => (current === answer ? undefined : current)));
        }
      }}
    >
      <ItemPanel
        item={item}
        answer={answer}
        readOnly={readOnly}
        question={
          <Suspense fallback={<span className="whitespace-pre-wrap break-words-keep">{question}</span>}>
            <Markdown source={question} className="text-inherit" />
          </Suspense>
        }
        onAnswer={(value) => setGiven(value ?? undefined)}
      />
      {!readOnly && (
        <div className="flex justify-end">
          <Button type="submit" variant="primary" label={t.answer} isLoading={sending} isDisabled={!ready} />
        </div>
      )}
      <OwnWordsNote text={text} error={words.error} />
      {choose.isError && (
        <p role="alert" className="text-xs break-words-keep text-destructive">
          {m.chat.chooseFailed(choose.error.message)}
        </p>
      )}
      {card.actionsClosed !== null && (
        <p className="flex items-center gap-1 text-xs text-muted-foreground">
          <Lock aria-hidden className="size-3 shrink-0" />
          {m.chat.choiceApplied}
        </p>
      )}
    </form>
  );
}

/**
 * Under a lane's request card the thread still waits on, a field for the owner's answer to request `request` (`d17`)
 * in their own words, and a button that posts it to the task's thread (`place`, `useOwnWords`). Nothing is posted while
 * the text is empty or too long, which it says, or while a post is under way. The field empties once the answer is
 * posted, which the thread then lists as the card's pair; an answer that did not go stays in it, with why under it.
 */
function RequestAnswer({ request, place }: { request: string; place: ChatPlace }) {
  const t = useMessages().details.lane.conversation;
  const [own, setOwn] = useState("");
  const answer = useOwnWords(request, place);
  const text = own.trim();
  const tooLong = text.length > DECISION_TEXT_MAX;
  // A ghost bubble the message column wide lines the field up with the card above it, as the tool calls are.
  return (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%">
        <form
          className="flex flex-col gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (text === "" || tooLong || answer.sending) return;
            answer.post(text, () => setOwn(""));
          }}
        >
          <div className="flex items-end gap-2">
            <TextArea
              size="sm"
              label={t.decisionAnswer(request)}
              isLabelHidden
              placeholder={t.ownAnswerPlaceholder}
              rows={2}
              containerClassName="min-w-0 flex-1"
              controlClassName="max-md:min-h-11"
              value={own}
              onChange={setOwn}
              isDisabled={answer.sending}
            />
            <Button
              type="submit"
              size="sm"
              variant="primary"
              className="shrink-0 max-md:min-h-11"
              label={t.answer}
              isLoading={answer.sending}
              isDisabled={text === "" || tooLong}
            />
          </div>
          <OwnWordsNote text={text} error={answer.error} />
        </form>
      </ChatMessageBubble>
    </ChatMessage>
  );
}

/** Why the last send did not go: the lane shows a question prompt, the owner holds its terminal, or what failed. */
type Refusal = { readonly code: "asking" | "takeover" } | { readonly code: "failed"; readonly reason: string };

/**
 * The composer under lane `laneKey`'s conversation sends only to the open lane (`sendLaneMessage`).
 * Enter or Send sends it and Shift+Enter starts a new line, though on a touch keyboard, as in the chat, Enter starts a
 * new line and only Send sends. Its text is `draft`, which its caller keeps. Nothing is sent while the text is empty,
 * while it is longer than a lane takes (LANE_SEND_TEXT_MAX, which it says), while a send is under way,
 * or while the server is unreachable. A text the lane took leaves the input for the conversation (`onSent`); one
 * refused or that did not go stays in the input, with why under it.
 * An `@` opens a menu just above the input box that completes the path of a file or folder in the lane's working
 * folder (`laneDirTrigger`); while it lists any, Enter or Tab picks the one highlighted.
 * While the lane waits on a question or approval prompt that the status lists (`question`), a card that answers it
 * takes the composer's place (`QuestionCard`). While it waits on one the status does not list (`asking` from an older
 * supervisor, or a send refused for one until the lane lists the prompt answered), a hint to answer it in the Terminal
 * tab, with a button that opens the tab (`onShowTerminal`), takes that place instead. While the owner holds the lane's
 * terminal (`takeover`), a note says the lane takes no messages.
 */
function Composer({
  laneKey,
  lane,
  onSent,
}: {
  laneKey: string;
  lane: OpenLane;
  onSent: (sent: Pick<Sent, "text" | "unconfirmed">) => void;
}) {
  const m = useMessages();
  const t = m.details.lane.conversation;
  const reach = useSyncExternalStore(subscribeReachability, reachability);
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  // The `@` menu opens above the input box, as the chat's `#` menu does, and keeps the folders it read while it lasts.
  const box = useRef<HTMLDivElement>(null);
  useTriggerMenuAboveComposer(box);
  const triggers = useMemo(() => [laneDirTrigger(laneKey, m, box)], [laneKey, m]);
  const { asking, question, draft, onDraftChange } = lane;
  // A prompt the lane listed and lists no more was answered: a send refused for one may go through now.
  const [listedAsking, setListedAsking] = useState(asking);
  if (listedAsking !== asking) {
    setListedAsking(asking);
    if (!asking && refusal?.code === "asking") setRefusal(null);
  }
  const text = draft.trim();
  const tooLong = text.length > LANE_SEND_TEXT_MAX;
  const ready = text !== "" && !tooLong && !sending && reach !== "unreachable" && reach !== "retrying";
  const send = async () => {
    if (!ready) return;
    setSending(true);
    setRefusal(null);
    let refused: Refusal | null = null;
    try {
      const reply = await sendLaneMessage(laneKey, text);
      if (reply.ok) onSent({ text, unconfirmed: reply.delivery === "unconfirmed" });
      else
        refused =
          reply.code === "asking" || reply.code === "takeover" ? { code: reply.code } : { code: "failed", reason: reply.error };
    } catch (error) {
      refused = { code: "failed", reason: errorMessage(error instanceof Error ? error : new Error(String(error)), m) };
    }
    setSending(false);
    setRefusal(refused);
    // Enter empties the input as it sends: a text that did not go goes back in it.
    onDraftChange(refused === null ? "" : text);
  };

  if (question !== undefined) {
    // Keyed by the prompt, so that what became of an answer to one prompt says nothing of the next.
    return (
      <QuestionCard key={question.key} laneKey={laneKey} question={question} onShowTerminal={lane.onShowTerminal} />
    );
  }
  if (asking || refusal?.code === "asking") {
    return (
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t px-3 py-2">
        <p role="status" className={cn("min-w-0 flex-1 basis-48 text-xs break-words-keep", toneText.attention)}>
          {t.askingHint}
        </p>
        <Button
          size="sm"
          variant="secondary"
          className="max-md:min-h-11"
          label={t.openTerminal}
          icon={<SquareTerminal />}
          onClick={lane.onShowTerminal}
        />
      </div>
    );
  }
  const problem = refusal === null ? null : refusal.code === "failed" ? t.sendFailed(refusal.reason) : t.sendTakeover;
  return (
    <div className="shrink-0 border-t p-2">
      <div
        ref={box}
        className="relative flex items-end gap-1 rounded-2xl border border-input bg-background p-1 focus-within:border-ring"
      >
        <ChatComposerInput
          label={t.message(laneKey)}
          placeholder={t.placeholder}
          triggers={triggers}
          // On a phone the input is a touch target of at least 44px: its lines are padded, and its placeholder moved
          // down as far, so that one line sits at the button's middle whatever the phone's font size makes it. Hangul
          // keeps whole words, as in the chat.
          className="min-w-0 flex-1 self-center max-md:[&>[contenteditable]]:py-3 max-md:[&>[aria-hidden]]:top-3 break-words-keep [&>[contenteditable]]:[word-break:keep-all] [&>[contenteditable]]:[overflow-wrap:anywhere]"
          maxRows={6}
          // The lane gets the text as typed: a long paste stays text rather than becoming a token.
          pasteAsToken={false}
          isDisabled={sending}
          value={draft}
          onChange={onDraftChange}
          onSubmit={() => void send()}
          enterKeyHint={hasTouchKeyboard() ? "enter" : "send"}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            if (hasTouchKeyboard()) {
              event.preventDefault();
              // The input's own Enter sends, so the line break is inserted here instead, as in the chat.
              document.execCommand("insertLineBreak");
            } else if (!event.shiftKey && !ready) {
              // The input empties itself as Enter sends: a text that cannot go now stays in it.
              event.preventDefault();
            }
          }}
        />
        <IconButton
          variant="primary"
          size="sm"
          className="shrink-0 max-md:min-h-11 max-md:min-w-11"
          label={t.send}
          icon={<SendHorizontal />}
          changesData
          isLoading={sending}
          isDisabled={text === "" || tooLong}
          onClick={() => void send()}
        />
      </div>
      {tooLong ? (
        <p role="status" className="px-1 pt-1 text-xs break-words-keep text-destructive">
          {t.tooLong(text.length, LANE_SEND_TEXT_MAX)}
        </p>
      ) : problem !== null ? (
        <p role="alert" className="px-1 pt-1 text-xs break-words-keep text-destructive">
          {problem}
        </p>
      ) : (
        lane.takeover && (
          <p role="status" className="px-1 pt-1 text-xs break-words-keep text-muted-foreground">
            {t.takeoverNote}
          </p>
        )
      )}
    </div>
  );
}

/**
 * What the conversation of an open lane takes besides its key: whether the lane works, or that its status is not known
 * yet (`opening`), and what its composer takes (`Composer`).
 */
type OpenLane = {
  closed?: false;
  working: boolean;
  /** Whether the lane's status is not known yet, as while its view awaits the first status (`LaneView`). */
  opening?: boolean;
  asking: boolean;
  /** The prompt the lane waits on, which the status lists with `asking`; absent from an older supervisor. */
  question?: SupervisorLaneQuestion;
  takeover: boolean;
  draft: string;
  onDraftChange: (draft: string) => void;
  onShowTerminal: () => void;
};

/**
 * Lane `laneKey`'s conversation, and a composer to message the lane (`Composer`): the owner's messages as bubbles on
 * the right, its agent's text as Markdown across the column without a bubble, and each tool call its agent
 * made as one compact, muted row with the call's one line (`title`) when the runner sent one, as the terminal shows
 * it, saying whether the call runs, failed, or got no result (a call that is done says so only to a screen reader,
 * and a failed one is tinted), whose output unfolds under it. A call runs while its result has not come, the session
 * works, and no message came after it; it shows open with what the call wrote so far, and folds once the call ends
 * (`ToolCall`). Only a runner that watches the session live says that a call failed: read otherwise, it shows as
 * done. How long its agent thought before a message shows as a muted line before the message's text and calls, as the
 * terminal shows it (`Thought`); while it thinks now, which only a runner that watches the session live says
 * (`thinking`), a line after the entries counts how long it has thought so far (`ThinkingLine`). While the session
 * works and nothing else on screen says so (no call runs, no message is being written, its agent is not said to think,
 * and no prompt waits on the owner), a line after the entries says that it works, as the terminal does.
 * Consecutive calls of one tool show as one row that names the tool and counts the calls, folded at first; unfolded,
 * it shows each call and how long its agent thought between them, and folded, still the calls that failed or run
 * (`ToolGroup`).
 * Over the entries, the status line of the lane's session shows its working folder, model, context, cost, monitors,
 * background work and goal as a runner that watches the session live reads them from omo (`LaneSessionStatusLine`),
 * renewed with every read, never on a closed lane's conversation.
 * Mounted only while its tab shows, it reads the conversation while the page shows (`document.visibilityState`). While
 * the runner watches the session, a window carries its `version`, and the next read asks for what comes after it at
 * once: the runner holds that read until the conversation changes, and the message being written (`live`) shows after
 * the entries as it grows. Without a version, or after a failed read, it reads every
 * `LANE_CONVERSATION_WORKING_POLL_MS` while the lane works (`working`), else every `LANE_CONVERSATION_IDLE_POLL_MS`.
 * Leaving the tab aborts a held read.
 * Each window read is merged into what it showed (`mergeEntries`): the entries the window moved past stay, and a new
 * entry shows at its place in the session, even between entries already shown. While it is scrolled to its end it
 * stays there whatever changes its height or its view's: new entries, that line, a running call's output as it grows,
 * a call that folds, or a view that shrinks. Scrolled up, it stays where it is: running calls are the last entries, so
 * a call that folds sits below what shows, unless the view is so near the end that it ends where the entries now do.
 * The entries before the first window read load a page at a time once the owner scrolls near their start, and at once
 * while they do not fill the view, which cannot be scrolled then: a window or page says where in the session's file
 * the entries before it end (`older`), the page read with that offset shows before them, and what shows stays in
 * place. A window that holds more than it shows but gives no such offset says over its entries why the earlier ones
 * cannot be loaded here, and on an open lane offers its terminal instead.
 * A runner that cannot read conversations, or a read that failed, says so in place of the entries, or under the
 * entries already shown. The lane's to-do list, as its agent last showed it, stays pinned under them (`LaneTodos`).
 * With nothing in it, an open lane's conversation says what the lane does, as far as its status is known: that it
 * opens while its status is not known yet (`opening`), that it works (`working`), or else that it has no messages yet.
 * A text the owner sent shows as theirs after the entries until the lane's copy of it shows among the entries that were
 * not shown as it was sent, wherever they sit (`isCopyOf`), and sending one reads the conversation again at once. The
 * composer's text, `draft`, is kept by the caller (`onDraftChange`), so that it outlives the tab; `asking`, `question`,
 * `takeover`, and `onShowTerminal` are the composer's (`Composer`).
 * A closed lane's conversation (`closed`) is read only, as the lane left it: it is read once, with no version to
 * follow, and again only on Retry, which shows under why a read failed, said muted rather than as an alert. Nothing in
 * it works any more (a call without a result got none, and no line says that the session works or its agent thinks),
 * and it has no composer. From the task's thread it shows only decisions, requests and their answers in time order
 * (`interleave`), in the lane's tone rather than the chat's (`inLane`): a card's text runs across the column as its
 * agent's does, under a line that names it a decision or a request, with its choices quiet until one is chosen; a
 * form shows its content inline, and Dori's decision card the decision dialog's question (`DecisionPanel`); a choice
 * shows as one muted line, as a tool call does, and another answer in the muted bubble of the owner's messages.
 * Cards take answers in place, a decision one in the owner's own words too while it takes answers in the open lane;
 * a closed lane's decisions show their options read only. While the lane is open, a request the thread waits on takes
 * the owner's words under its card (`RequestAnswer`). Reports, follow-ups and links to messages open in `TaskThread`
 * instead.
 */
export function LaneConversation(props: { laneKey: string; thread?: ChatThread } & (OpenLane | { closed: true })) {
  const { laneKey, thread } = props;
  // The open lane whose conversation this is, with what its composer takes; `null` for a closed lane's.
  const lane = props.closed === true ? null : props;
  const closed = lane === null;
  const working = lane !== null && lane.working;
  const opening = lane !== null && lane.opening === true;
  const asking = lane !== null && lane.asking;
  const { locale, m } = useI18n();
  const t = m.details.lane.conversation;
  const visible = useSyncExternalStore(subscribeVisibility, pageVisible);
  const queryClient = useQueryClient();
  const read = useQuery({
    // Apart from the open lane's, whose reads follow its version.
    queryKey: closed ? ["lane-conversation", laneKey, "closed"] : ["lane-conversation", laneKey],
    queryFn: ({ queryKey, signal }) => {
      // A closed lane's is read as it is, with no version to follow.
      if (closed) return readLaneConversation(laneKey, { signal });
      const prior = queryClient.getQueryState<LaneConversationReply, Error>(queryKey);
      // `0` asks a runner that can stream for its first version; the supervisor drops it for one that cannot.
      const after = prior?.data?.ok === true ? prior.data.conversation.version ?? 0 : 0;
      return readLaneConversation(laneKey, { after, signal });
    },
    enabled: visible,
    // A closed lane's no longer changes: once read, it is read again only on Retry.
    staleTime: closed ? Infinity : 0,
    // A streaming read is asked again as soon as it answers (below); a failed one waits like a poll.
    refetchInterval: (query) =>
      closed || streamVersion(query.state) !== undefined
        ? false
        : working
          ? LANE_CONVERSATION_WORKING_POLL_MS
          : LANE_CONVERSATION_IDLE_POLL_MS,
    refetchIntervalInBackground: false,
    // The next read comes within seconds anyway, or on Retry; retrying would only hold back why this one failed.
    retry: false,
  });
  const latest = read.data?.ok === true ? read.data.conversation : null;
  const streaming = !closed && visible && !read.isError && latest?.version !== undefined;
  const { refetch, dataUpdatedAt } = read;
  useEffect(() => {
    // Each window that came with a version starts the next read, which the runner holds until something changes.
    if (streaming) void refetch({ cancelRefetch: false });
  }, [streaming, dataUpdatedAt, refetch]);
  // A closed lane's session writes nothing more.
  const live = closed || read.isError ? undefined : latest?.live || undefined;
  // How long its agent had thought when the newest read answered, while it thinks now; as with `live`, never on a
  // closed lane's session or while the newest read failed.
  const thinking = closed || read.isError ? undefined : latest?.thinking;
  // How long it thought before the message it writes now, once it no longer thinks, on the same terms.
  const liveThought = closed || read.isError || thinking !== undefined ? undefined : latest?.liveThought;
  // The session's status line as the newest read gave it, on the same terms.
  const status = closed || read.isError ? undefined : latest?.status;
  // The entries shown: every window read merged in, and every page of the entries before them. `more` and `older` say
  // what the session holds before them (`LaneConversation`), as the first window read said, then as each page did;
  // `pages` counts the pages put in.
  const [shown, setShown] = useState<{
    from: ConversationWindow | null;
    entries: readonly LaneConversationEntry[];
    more: boolean;
    older: number | undefined;
    pages: number;
  }>({ from: null, entries: [], more: false, older: undefined, pages: 0 });
  if (latest !== null && latest !== shown.from) {
    setShown({
      ...shown,
      from: latest,
      entries: mergeEntries(shown.entries, latest.entries),
      // A newer window holds entries after those shown, never before them.
      ...(shown.from === null ? { more: latest.more, older: latest.older } : {}),
    });
  }
  const { entries } = shown;
  // Whether the session holds entries before those shown: as a window or page says, or by the offset of them it gives.
  const hasEarlier = shown.more || shown.older !== undefined;
  const [sent, setSent] = useState<readonly Sent[]>([]);
  const arrived = (message: Sent) =>
    entries.some((entry) => !message.seen.has(entry.id) && isCopyOf(entry, message.text));
  if (sent.some(arrived)) setSent(sent.filter((message) => !arrived(message)));
  const sentKeys = useRef(0);
  // The session works as the runner last read it, or, when the runner did not say, as the lane does; a closed lane's
  // works no more, whatever omo last recorded of it.
  const works = !closed && (latest === null || latest.state === null ? working : latest.state === "running");
  // The newest entry that is no call: a message, or the thinking that starts one.
  const lastMessage = entries.reduce((last, entry, index) => (entry.kind === "tool" ? last : index), -1);
  // Whether the session still works on the call at `index`, should it have no result (`toolStatus`).
  const awaited = (index: number) => works && index > lastMessage;
  // The session works and nothing on screen says so, as while its agent thinks between calls and the runner does not
  // say so (`thinking`): no call runs, no message is being written, the agent is not said to think, and no prompt
  // waits on the owner. A line after the entries says so then, as the terminal does.
  const quiet =
    works &&
    !asking &&
    live === undefined &&
    thinking === undefined &&
    liveThought === undefined &&
    !entries.some((entry, index) => entry.kind === "tool" && toolStatus(entry, awaited(index)) === "running");
  const refusal = read.data?.ok === false ? read.data : null;
  // The newest read decides: a failure after a refusal, or a refusal after a failure, replaces it.
  const unsupported = !read.isError && refusal?.code === "unsupported";
  const problem = read.isError
    ? t.failed(errorMessage(read.error, m))
    : refusal === null
      ? null
      : unsupported
        ? t.unsupported
        : t.failed(refusal.error);
  // What a conversation with nothing in it says: a closed lane's gets no more; an open lane's says what the lane does,
  // as far as its status is known.
  const empty = closed ? t.emptyClosed : opening ? t.emptyOpening : working ? t.emptyWorking : t.empty;

  // Only the full thread marks reports read and suppresses notifications for them. The place stays the same while the
  // thread does, and with it the decision cards' content (`decisionContent`), which the cards' memo compares.
  const threadId = thread?.id;
  const place = useMemo<ChatPlace | null>(() => (threadId === undefined ? null : { thread: threadId }), [threadId]);
  const chat = useChat(place);
  // A decision card shows as the decision dialog's question, which takes the owner's answer while the lane is open.
  const decisionContent = useCallback(
    (card: ThreadMessage) => {
      const decision = decisionOf(card);
      return decision === null || place === null ? null : (
        <DecisionPanel card={card} decision={decision} place={place} open={!closed} />
      );
    },
    [place, closed],
  );
  const messages = useMemo(() => (chat.data === undefined ? [] : interactions(chatMessages(chat.data))), [chat.data]);
  const items = useMemo(() => interleave(entries, messages), [entries, messages]);
  const rows = useMemo(() => groupCalls(items), [items]);
  // A new object each render would renew the i18n context, and every message under it would render again.
  const i18nOverrides = useMemo(() => ({ [locale]: m.chat.astryx }), [locale, m]);

  // A window with no entries of its own but earlier ones shows them loading, or why they cannot load here.
  const listed =
    hasEarlier || items.length > 0 || sent.length > 0 || live !== undefined || thinking !== undefined ||
    liveThought !== undefined;
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  // Where the conversation was scrolled to as last seen: by its own scroll to its end, or by the last scroll event.
  const lastTop = useRef(0);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    // Scrolled to its end, it stays there as the entries change height (an entry comes, a running call's output grows
    // or folds, the message being written grows) or the view shrinks (the to-do list under it unfolds or
    // grows, or the composer takes more lines). Observed before the first paint, it opens at its end.
    const observer = new ResizeObserver(() => {
      if (!atEnd.current) return;
      element.scrollTop = element.scrollHeight;
      lastTop.current = element.scrollTop;
    });
    observer.observe(element);
    if (content.current !== null) observer.observe(content.current);
    return () => observer.disconnect();
  }, [listed]);
  const loadEarlier = useLoadEarlier(scroller, chat);
  const oldest = messages[0]?.card.id;
  const watching = chat.hasNextPage && !chat.isFetchingNextPage && !chat.isFetchNextPageError;
  // The thread's earlier messages load once its oldest card comes within `earlierPrefetchMargin` of the top of the
  // view, before the reader reaches it: older than it, they show above it, wherever it sits among the entries. It is
  // watched again after each page, so that one still within reach loads the page before it too. A page that failed to
  // load is asked for again only from its retry.
  useEffect(() => {
    if (!watching) return;
    // A page of reports alone has no row to observe. Look back until a card gives us one.
    if (oldest === undefined) {
      loadEarlier();
      return;
    }
    const element = scroller.current;
    const oldestRow = element?.querySelector(`[data-message-id="${oldest}"]`);
    if (!element || !oldestRow) return;
    const observer = new IntersectionObserver(
      (seen) => {
        if (seen.some((entry) => entry.isIntersecting)) loadEarlier();
      },
      { root: element, rootMargin: earlierPrefetchMargin },
    );
    observer.observe(oldestRow);
    return () => observer.disconnect();
  }, [watching, oldest]);
  // The read of the page of entries before those shown: `null` while none runs, else under way (`error` null) or
  // failed and why, which waits for its retry.
  const [earlier, setEarlier] = useState<{ error: Error | null } | null>(null);
  // The start of the entries can come into view again before a read's state shows: one read at a time.
  const readingEarlier = useRef(false);
  // How far the end of the entries was below the top of the view as a page came: once the page shows, the view is put
  // back as far from the end, as for the thread's earlier messages (`useLoadEarlier`), so that what showed stays put.
  const earlierFromEnd = useRef<number | null>(null);
  const readEarlier = async () => {
    const before = shown.older;
    if (before === undefined || readingEarlier.current) return;
    readingEarlier.current = true;
    setEarlier({ error: null });
    try {
      const reply = await readLaneConversation(laneKey, { before });
      if (!reply.ok) {
        setEarlier({ error: new Error(reply.error) });
        return;
      }
      const page = reply.conversation;
      const element = scroller.current;
      if (element !== null) earlierFromEnd.current = element.scrollHeight - element.scrollTop;
      setShown((current) => ({
        ...current,
        entries: mergeEntries(page.entries, current.entries),
        more: page.more,
        // An offset that leads no further back ends the paging, so that no page is read over and over.
        older: page.older !== undefined && page.older < before ? page.older : undefined,
        pages: current.pages + 1,
      }));
      // Older than any text sent from here, the page holds no copy of one (`isCopyOf`).
      const ids = page.entries.map((entry) => entry.id);
      setSent((current) => current.map((message) => ({ ...message, seen: new Set([...message.seen, ...ids]) })));
      setEarlier(null);
    } catch (error) {
      setEarlier({ error: error instanceof Error ? error : new Error(String(error)) });
    } finally {
      readingEarlier.current = false;
    }
  };
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null || earlierFromEnd.current === null) return;
    element.scrollTop = element.scrollHeight - earlierFromEnd.current;
    earlierFromEnd.current = null;
  }, [shown.pages]);
  const earlierStart = useRef<HTMLDivElement>(null);
  // Whether the start of the entries is watched: while the session holds earlier entries a page of which can be read,
  // and no read of one runs or waits for its retry.
  const pageable = shown.older !== undefined && earlier === null;
  // While the entries do not fill the view, which cannot be scrolled up to their start then, the page before them loads
  // at once, and the next one after it, until they fill it or nothing earlier is left; a view with no height, such as
  // a hidden one, loads none. Else the page loads once their start comes within `earlierPrefetchMargin` of the top of
  // the view, before the reader reaches it, as the thread's earlier messages do. Either way the entries are looked at
  // again after each page, so that a start still within reach loads the page before it too.
  useEffect(() => {
    const view = scroller.current;
    if (!pageable || view === null) return;
    if (view.clientHeight > 0 && view.scrollHeight <= view.clientHeight) {
      void readEarlier();
      return;
    }
    const start = earlierStart.current;
    if (start === null) return;
    const observer = new IntersectionObserver(
      (seen) => {
        if (seen.some((entry) => entry.isIntersecting)) void readEarlier();
      },
      { root: view, rootMargin: earlierPrefetchMargin },
    );
    observer.observe(start);
    return () => observer.disconnect();
  }, [pageable, shown.older, listed]);
  const showSent = (message: Pick<Sent, "text" | "unconfirmed">) => {
    // It follows to the text the owner sent, as the chat does, and reads the lane's copy of it at once.
    atEnd.current = true;
    const key = ++sentKeys.current;
    setSent((current) => [...current, { ...message, key, seen: new Set(entries.map((entry) => entry.id)) }]);
    void refetch();
  };

  // A closed lane's conversation only looks back: that it could not be read is no alarm.
  const alarming = !closed && problem !== null && !unsupported;
  // One row of the list: a thread's card with the owner's answers to it, drawn in the lane's tone (`inLane`), an entry
  // of the lane's session, or a run of calls of one tool, keyed by its first call so that it stays folded or unfolded
  // as further calls join it.
  const renderRow = (row: Row) => {
    if (row.kind === "group") {
      return <ToolGroup key={row.members[0].entry.id} members={row.members} awaited={awaited} />;
    }
    if (row.kind === "message") {
      const { card, answers } = row.interaction;
      const request = requestOf(card);
      // A request card takes words while the lane is open and the thread waits on that request; a decision card takes
      // its answers itself (`decisionContent`).
      const waiting = lane !== null && request !== null && awaitsRequest(thread, request) ? request : null;
      // The field follows the card's answers, so that it never comes between a question and its answer.
      return (
        <Fragment key={`message:${card.id}`}>
          {[card, ...answers].map((message) => (
            <ConversationMessage
              key={message.id}
              message={message}
              agent={null}
              highlighted={false}
              inLane
              cardContent={decisionContent}
            />
          ))}
          {waiting !== null && place !== null && <RequestAnswer request={waiting} place={place} />}
        </Fragment>
      );
    }
    const { entry, index } = row;
    if (entry.kind === "thinking") return <Thought key={entry.id} ms={entry.ms} />;
    return entry.kind === "tool" ? (
      <ToolCall
        key={entry.id}
        name={entry.name}
        title={entry.title}
        output={entry.output}
        progress={entry.progress}
        truncated={entry.truncated === true}
        status={toolStatus(entry, awaited(index))}
      />
    ) : (
      <Entry key={entry.id} entry={entry} />
    );
  };
  return (
    <div className="flex min-h-40 min-w-0 flex-1 basis-0 flex-col overflow-hidden rounded-md border">
      {status !== undefined && <LaneSessionStatusLine status={status} />}
      <div
        ref={scroller}
        role="region"
        aria-label={t.label(laneKey)}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2"
        onScroll={(event) => {
          const element = event.currentTarget;
          // Following its end, only a scroll up leaves it. The lane's entries and the thread's messages are read apart,
          // so the other can come between the conversation's own scroll to its end and that scroll's event, which then
          // finds it short of the end, or scrolled down as the browser holds what shows in place; the next resize
          // takes it to the end.
          const down = element.scrollTop >= lastTop.current;
          lastTop.current = element.scrollTop;
          if (atEnd.current && down) return;
          atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_END_PX;
        }}
      >
        {listed ? (
          // The entries start at the bottom, as in a chat, until they fill the view.
          <div ref={content} className="mt-auto">
            {hasEarlier && (
              // As tall as the loading line, so the line comes and goes without moving the entries below it.
              <div className="flex min-h-6 flex-col items-center justify-center pb-2">
                {pageable && <div ref={earlierStart} aria-hidden className="h-px self-stretch" />}
                {earlier === null ? (
                  shown.older === undefined && (
                    <div className="flex max-w-sm flex-col items-center gap-2">
                      <p className="text-center text-xs text-muted-foreground break-words-keep">
                        {t.earlierUnavailable}
                        {lane !== null && ` ${t.earlierInTerminal}`}
                      </p>
                      {lane !== null && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="max-md:min-h-11"
                          label={t.openTerminal}
                          icon={<SquareTerminal />}
                          onClick={lane.onShowTerminal}
                        />
                      )}
                    </div>
                  )
                ) : earlier.error === null ? (
                  <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Spinner size="sm" aria-hidden className="shrink-0" />
                    {t.loadingEarlier}
                  </p>
                ) : (
                  // A closed lane's conversation only looks back: that a page of it could not be read is no alarm.
                  <div role={closed ? "status" : "alert"} className="flex flex-wrap items-center justify-center gap-2">
                    <p className={cn("text-center text-xs break-words-keep", closed ? "text-muted-foreground" : "text-destructive")}>
                      {t.loadEarlierFailed(errorMessage(earlier.error, m))}
                    </p>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="max-md:min-h-11"
                      label={m.common.retry}
                      onClick={() => void readEarlier()}
                    />
                  </div>
                )}
              </div>
            )}
            {/* The thread's messages take the chat's words for the parts Astryx draws, as in the chat. */}
            <InternationalizationProvider locale={locale} overrides={i18nOverrides}>
              <ChatMessageList density="compact">
                {rows.map(renderRow)}
                {sent.map((message) => (
                  <SentMessage key={message.key} text={message.text} unconfirmed={message.unconfirmed} />
                ))}
                {/* Its thinking shows where its thought will, before the message it writes, from its start on. */}
                {thinking !== undefined ? (
                  <ThinkingLine ms={thinking} since={dataUpdatedAt} />
                ) : (
                  liveThought !== undefined && <Thought ms={liveThought} />
                )}
                {live !== undefined && <LiveMessage text={live} />}
                {quiet && <WorkingLine />}
              </ChatMessageList>
            </InternationalizationProvider>
          </div>
        ) : (
          <div className="m-auto flex max-w-64 flex-col items-center gap-2">
            <p
              role={alarming ? "alert" : "status"}
              className={cn("text-center text-sm break-words-keep", alarming ? "text-destructive" : "text-muted-foreground")}
            >
              {problem ?? (latest === null || (place !== null && chat.isPending) ? t.loading : empty)}
            </p>
            {closed && problem !== null && (
              <Button
                size="sm"
                variant="secondary"
                label={m.common.retry}
                isLoading={read.isFetching}
                onClick={() => void refetch()}
              />
            )}
          </div>
        )}
      </div>
      <LaneTodos entries={entries} />
      {listed && problem !== null && (
        <p
          role={alarming ? "alert" : "status"}
          className={cn("shrink-0 border-t px-3 py-1.5 text-xs break-words-keep", alarming ? "text-destructive" : "text-muted-foreground")}
        >
          {problem}
        </p>
      )}
      {chat.isError && (
        <LoadFailed
          className="shrink-0 border-t px-3 py-2"
          message={(chat.isFetchNextPageError ? m.chat.loadEarlierFailed : m.chat.loadFailed)(errorMessage(chat.error, m))}
          onRetry={() => void (chat.isFetchNextPageError ? loadEarlier() : chat.refetch())}
        />
      )}
      {lane !== null && <Composer laneKey={laneKey} lane={lane} onSent={showSent} />}
    </div>
  );
}
