import {
  Fragment,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type QueryState, useQuery, useQueryClient } from "@tanstack/react-query";
import { Brain, ChevronRight, LoaderCircle, SquareTerminal, type LucideIcon } from "lucide-react";
import {
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
  ChatMessageMetadata,
  ChatSystemMessage,
} from "@astryxdesign/core/Chat";
import { Spinner } from "@astryxdesign/core/Spinner";
import { TextArea } from "@astryxdesign/core/TextArea";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button } from "@/components/button";
import { earlierPrefetchMargin, LoadFailed, ShowTask, useLoadEarlier } from "@/components/chat/conversation";
import {
  decisionOf,
  DECISION_TEXT_MAX,
  ownWordsOf,
  OwnWordsNote,
  REQUEST_TAG,
  requestOf,
  useOwnWords,
} from "@/components/chat/decision-panel";
import { ConversationMessage } from "@/components/chat/messages";
import { Composer, type OpenLane } from "@/components/lane-conversation/composer";
import { isCopyOf, OpenLaneButton, type Sent, SentMessage, useLaneSends } from "@/components/lane-conversation/sends";
import { LaneTodos } from "@/components/lane-conversation/todos";
import { NEAR_END_PX, ToolCall, toolHeader, toolStatus } from "@/components/lane-conversation/tool-call";
import { LaneSessionStatusLine } from "@/components/lane-session-status";
import { Markdown } from "@/components/task-common";
import {
  type ChatMessage as ThreadMessage,
  type ChatPlace,
  type ChatThread,
  type TaskId,
} from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { AstryxI18n, useI18n, useMessages } from "@/lib/i18n";
import {
  LANE_CONVERSATION_IDLE_POLL_MS,
  LANE_CONVERSATION_WORKING_POLL_MS,
  LANE_CONTINUE_POLL_MS,
  type LaneConversation as ConversationWindow,
  type LaneConversationEntry,
  type LaneConversationReply,
  type LaneLinks,
} from "@/lib/lane-conversation";
import { laneTodos, type LaneTodoPhase } from "@/lib/lane-todos";
import { chatMessages, useChat } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { readLaneConversation } from "@/web/lane-conversation";

export { useLaneSends } from "@/components/lane-conversation/sends";
export { suggestedEntries } from "@/components/lane-conversation/mention";

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

const pageVisible = () => document.visibilityState === "visible";

/**
 * The to-do list a window shows: the one its runner read, or, from a runner that sends the outputs, the one in them.
 */
const windowTodos = (window: ConversationWindow) => window.todos ?? laneTodos(window.entries);

/**
 * An entry as the conversation shows it: `session` names the omo session of one the lane said in a stretch before the
 * one its newest window is of (`LaneConversation` `visit`), and is absent on every entry of that window's stretch.
 */
type ShownEntry = LaneConversationEntry & { readonly session?: string };

/** The version the runner gave the last window read, while that read succeeded: the reads stream from it. */
function streamVersion(state: QueryState<LaneConversationReply, Error>): number | undefined {
  return state.status === "success" && state.data?.ok === true ? state.data.conversation.version : undefined;
}

/**
 * `shown` with the entries of a newer window, `next`, merged in by id: an entry both hold takes its newer version in
 * place (a tool call whose output came), and one only `shown` holds stays, as the window moved past it. One only `next`
 * holds goes where the session has it: right after the nearest entry before it in `next` that is shown, so that a
 * message delivered between two entries already shown shows between them; one that starts `next`, with no shown entry
 * before it, goes before the first shown entry of `next`. When `next` shares no entry with `shown`, they are appended.
 * A page of the entries before those shown takes them the same way, as its `next`, so that they follow it.
 */
function mergeEntries(shown: readonly ShownEntry[], next: readonly ShownEntry[]): readonly ShownEntry[] {
  const known = new Set(shown.map((entry) => entry.id));
  const newer = new Map(next.map((entry) => [entry.id, entry]));
  const before = new Map<string, ShownEntry[]>();
  const after = new Map<string, ShownEntry[]>();
  let anchor: string | undefined;
  let leading: ShownEntry[] = [];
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
 * Whether the task's thread still waits on request `request` (`d17`): its awaiting question, which Dori writes as the
 * request's head and the question (decision-toodo.ts, `toodoWaitLine`), starts with that request's head.
 */
const awaitsRequest = (thread: ChatThread | undefined, request: string) =>
  thread?.awaitingQuestion?.startsWith(`[${REQUEST_TAG} ${request}]`) === true;

/** A decision or request card of the task's thread and the owner's answers to it, oldest first. */
type Interaction = { readonly card: ThreadMessage; readonly answers: readonly ThreadMessage[] };

/**
 * The decision and request cards across all loaded pages, oldest first, each with only the owner's answers to it: a
 * choice or an answer in their own words to a decision or request card (`ownWordsOf`), as a copy that holds those
 * words alone, without the id before them. The form's card shows its submitted answers itself. An answer in their own
 * words goes to the newest card of its decision or request. An answer to a card not loaded is left out.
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
    if (message.author !== "user" || message.formOf !== null) continue;
    const own = message.choiceOf === null ? ownWordsOf(message) : null;
    const card = message.choiceOf?.messageId ?? (own === null ? undefined : byDecision.get(own.decision));
    if (card !== undefined) answers.get(card)?.push(own === null ? message : { ...message, body: own.text });
  }
  return cards.map((card) => ({ card, answers: answers.get(card.id) ?? [] }));
}

/**
 * What the conversation lists: a session entry at `index`, or a card with the owner's answers to it, which stay
 * together right under the card whenever they came, so that a question and its answer read as a pair.
 */
type Item =
  | { readonly kind: "entry"; readonly entry: ShownEntry; readonly index: number }
  | { readonly kind: "message"; readonly interaction: Interaction };

/**
 * The lane's `entries` and the task's interactions, each oldest first, in one list in time order. An entry's
 * time is its `at`, else the nearest earlier entry's, and an interaction goes before the first entry whose time is later
 * than its card's (`at`, in seconds where an entry's is in milliseconds); the cards come in time order, so those
 * before an entry are the ones not listed yet that are older than it. A card no entry's time is later than comes
 * after the entries, as every card does while no entry has a time, from a runner that sends none.
 */
function interleave(entries: readonly ShownEntry[], interactions: readonly Interaction[]): Item[] {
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

/**
 * One message of the conversation: the owner's, in a bubble, or its agent's text, across the column without one. The
 * session calls the supervisor a user too, so what it types, marked `[LEAD]`, `[dori]`, or `[system]` (the
 * supervisor's own notices), tagged with `<hc>` from another agent's terminal, or the session's question-tool answer
 * frame carrying Dori's relay of the owner's answer, folds into a muted system line instead of an owner's bubble. It
 * is memoized, so a read that left the message as it was neither renders it nor parses its Markdown again.
 */
const Entry = memo(function Entry({
  entry,
}: {
  entry: Extract<LaneConversationEntry, { kind: "user" | "assistant" }>;
}) {
  const t = useMessages().details.lane.conversation;
  const cut = entry.truncated === true ? <ChatMessageMetadata footer={t.truncated} /> : undefined;
  const plain = <span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(entry.text)}</span>;
  if (entry.kind === "user" && isSupervisorInput(entry.text)) {
    return (
      <ChatMessage sender="assistant">
        <ChatMessageBubble variant="ghost" width="100%">
          <details className="-mx-2 px-2 py-1 text-xs text-muted-foreground">
            <summary className="cursor-pointer max-md:py-3">{t.systemMessage}</summary>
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
          <Markdown source={entry.text} variant="chat" className="text-inherit" />
        </Suspense>
      </ChatMessageBubble>
    </ChatMessage>
  );
});

/**
 * Whether a user entry came from Dori or another agent: `[LEAD]`, `[dori]`, `[system]` (the supervisor's own
 * notices), an hc tag such as `<hc from="t3">`, or the session's question-tool answer frame carrying Dori's relay of
 * the owner's answer.
 */
function isSupervisorInput(text: string): boolean {
  return text.startsWith("[LEAD]") || text.startsWith("[dori]") || text.startsWith("[system]") ||
    text.startsWith("[Answer to question ") || /^\s*<hc(?:\s[^>]*)?>/.test(text);
}

/** The assistant message the lane's agent is writing now, as far as it came; replaced by its entry once it ends. */
function LiveMessage({ text }: { text: string }) {
  const plain = <span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(text)}</span>;
  return (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%">
        <div aria-live="polite" aria-busy>
          <Suspense fallback={plain}>
            <Markdown source={text} variant="chat" className="text-inherit" />
          </Suspense>
        </div>
      </ChatMessageBubble>
    </ChatMessage>
  );
}

/**
 * A muted line of small text after `icon` that says something of the lane's agent and is no message or call of its
 * own. It is laid out as a tool call's row is, in a ghost bubble the message column wide, so that its icon lines up
 * with those of the calls. `role` is that of a line that says what happens now.
 */
function MutedLine({
  icon: Icon,
  iconClassName,
  role,
  children,
}: {
  icon: LucideIcon;
  iconClassName?: string;
  role?: "status" | "timer";
  children: ReactNode;
}) {
  return (
    <ChatMessage sender="assistant">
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

// The box of what the lane's agent thought, which starts under the line's words, past its icon, as a tool call's output
// does, in the line's small, muted print, headings and lists too: the Markdown sizes all its text by the body size and
// leading, which the box sets to those of `text-xs`, and its paragraphs, headings and bold text take the box's muted
// colour rather than their own.
const thoughtBox = cn(
  "ms-5 mt-0.5 rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground",
  "[--text-body-size:var(--text-xs)] [--text-body-leading:var(--text-xs--line-height)]",
  "[&_:is(p,h4,h5,h6,strong)]:text-inherit",
);

/**
 * A line that says how long the lane's agent thought or thinks (`children`, after `icon`, laid out as `MutedLine` lays
 * them out), and what it thought, `text`, as far as the runner sent that: folded under the line, which unfolds and
 * folds it as a tool call's row does its output (`ToolCall`), as `open` says and `onOpenChange` asks. Unfolded, the
 * text shows as Markdown (`thoughtBox`), marked when the runner cut it (`truncated`), and grows in the conversation's
 * own scroll rather than in a scroll of its own; it is no live region of its own as it grows, and `role` holds only
 * the line's words, so that a timer counts the time alone. Without a text, as from a model that gives none, it is the
 * muted line alone, with nothing to unfold.
 */
function ThoughtLine({
  icon: Icon,
  iconClassName,
  role,
  text,
  truncated = false,
  open,
  onOpenChange,
  children,
}: {
  icon: LucideIcon;
  iconClassName?: string;
  role?: "timer";
  text: string | undefined;
  truncated?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const t = useMessages().details.lane.conversation;
  if (text === undefined || text === "") {
    return (
      <MutedLine icon={Icon} iconClassName={iconClassName} role={role}>
        {children}
      </MutedLine>
    );
  }
  const plain = <span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(text)}</span>;
  // A ghost bubble the message column wide lines its icon up with those of the calls, as `MutedLine` does.
  return (
    <ChatMessage sender="assistant">
      <ChatMessageBubble variant="ghost" width="100%">
        <details
          open={open}
          // The browser unfolds a folded thought itself to show a match of find in page: the owner unfolded it.
          onToggle={(event) => {
            if (event.currentTarget.open !== open) onOpenChange(event.currentTarget.open);
          }}
          className="group min-w-0"
        >
          <summary
            className={cn(
              toolHeader,
              "cursor-pointer list-none hover:bg-muted max-md:min-h-11 [&::-webkit-details-marker]:hidden",
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
            )}
            // A click unfolds or folds it through `open` rather than by itself, so that the two never disagree.
            onClick={(event) => {
              event.preventDefault();
              onOpenChange(!open);
            }}
          >
            <Icon aria-hidden className={cn("size-3.5 shrink-0", iconClassName)} />
            <span role={role}>{children}</span>
            <ChevronRight
              aria-hidden
              className="size-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
            />
          </summary>
          <div className={thoughtBox}>
            <Suspense fallback={plain}>
              <Markdown source={text} variant="chat" />
            </Suspense>
          </div>
          {truncated && <p className="ms-5 px-2 py-1 text-xs text-muted-foreground">{t.truncated}</p>}
        </details>
      </ChatMessageBubble>
    </ChatMessage>
  );
}

/**
 * How long the lane's agent thought before a message of its, `ms`, as the terminal says it, as a muted line rather
 * than a message, with what it thought, `text`, folded under it (`ThoughtLine`): entry `id`'s thought, or with `id`
 * null the live one, which the agent thought before the message it writes now. The conversation keeps which thoughts
 * are unfolded (`onOpenChange`). It is memoized like `Entry`, so that a read that left the thought as it was neither
 * renders it nor parses its Markdown again.
 */
const Thought = memo(function Thought({
  id,
  ms,
  text,
  truncated,
  open,
  onOpenChange,
}: {
  id: string | null;
  ms: number;
  text: string | undefined;
  truncated?: boolean;
  open: boolean;
  onOpenChange: (id: string | null, open: boolean) => void;
}) {
  const t = useMessages().details.lane.conversation;
  return (
    <ThoughtLine
      icon={Brain}
      text={text}
      truncated={truncated}
      open={open}
      onOpenChange={(next) => onOpenChange(id, next)}
    >
      {t.thought(thinkingDuration(ms))}
    </ThoughtLine>
  );
});

/**
 * The line that says the lane's agent thinks now, in the working line's place, and how long it has thought so far:
 * `ms`, as long as it had thought when the read that said so answered at `since` (milliseconds since the epoch),
 * counted on here each second. A timer rather than a status, so that a screen reader does not read it out each second.
 * What it has thought so far, `text`, unfolds under it (`ThoughtLine`), and grows there as the reads bring more.
 */
function ThinkingLine({
  ms,
  since,
  text,
  open,
  onOpenChange,
}: {
  ms: number;
  since: number;
  text: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages().details.lane.conversation;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(tick);
  }, []);
  return (
    <ThoughtLine
      icon={Brain}
      iconClassName="motion-safe:animate-pulse"
      role="timer"
      text={text}
      open={open}
      onOpenChange={onOpenChange}
    >
      {t.thinking(thinkingDuration(ms + Math.max(0, now - since)))}
    </ThoughtLine>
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

/**
 * Lane `laneKey`'s conversation, and a composer to message the lane (`Composer`): the owner's messages as bubbles on
 * the right, its agent's text as Markdown across the column without a bubble, and each tool call its agent
 * made as one compact, muted row with the call's one line (`title`) when the runner sent one, as the terminal shows
 * it, saying whether the call runs, failed, or got no result (a call that is done says so only to a screen reader,
 * and a failed one is tinted), whose output unfolds under it. A call runs while its result has not come, the session
 * works, and its agent wrote no message after it (one the lane received meanwhile does not end it); it shows open with
 * what the call wrote so far, and folds once the call ends (`ToolCall`). What a finished call put out is not among the
 * entries: it is read as its row is unfolded. An older runner sends it in them, and says that a call failed only while
 * it watches the session live: read otherwise, it shows as done. How long its agent thought before a message shows as a
 * muted line before the message's text and calls, as the terminal shows it (`Thought`); while it thinks now, which only
 * a runner that watches the session live says (`thinking`), a line after the entries counts how long it has thought so
 * far (`ThinkingLine`). What it thought, as far as the runner sends that, unfolds under either line, folded until the
 * owner unfolds it (`ThoughtLine`); unfolded while it thinks, it stays so as the line becomes its thought and as that
 * thought's entry comes, and the next one starts folded. While the session works and nothing else on screen says so
 * (no call runs, no message is being written, its agent is not said to think, and no prompt waits on the owner), a
 * line after the entries says that it works, as the terminal does.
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
 * cannot be loaded here, and on an open lane offers its terminal instead, until a later window gives one while no page
 * was read: the offset it gives is taken then, and a newer window with none never erases a known one. A newer window
 * that shares no entry with those shown and gives an offset restarts them: it shows alone, and paging from its offset
 * reads the entries between it and what showed before, then the older ones, back in order.
 * A runner that cannot read conversations, or a read that failed, says so in place of the entries, or under the
 * entries already shown. The lane's to-do list, as its agent showed it in the newest read, stays pinned under them
 * (`LaneTodos`).
 * With nothing in it, an open lane's conversation says what the lane does, as far as its status is known: that it
 * opens while its status is not known yet (`opening`), that it works (`working`), or else that it has no messages yet.
 * A text the owner sent shows as theirs after the entries until the lane's copy of it shows among the entries that were
 * not shown as it was sent, wherever they sit (`isCopyOf`), and sending one reads the conversation again at once. The
 * composer's text, `draft`, is kept by the caller (`onDraftChange`), so that it outlives the tab; `asking`, `question`,
 * `takeover`, and `onShowTerminal` are the composer's (`Composer`).
 * Over the entries, buttons open the lane this one continues and the lane that continues it (`LaneLinksLine`).
 * A closed lane's conversation (`closed`) shows as the lane left it: it is read with no version to follow, and once a
 * read gave the conversation it is not read again, except every `LANE_CONTINUE_POLL_MS` while a new lane starts for it
 * or its result is still to come (`resultPending`).
 * A refused or failed read is said muted rather than as an alert, with Retry beside it, under a thread's cards too, and
 * it is read again when the conversation shows again. Nothing in it works any more (a call without a result got none,
 * and no line says that the session works or its agent thinks). A text sent from its composer goes to the one new lane
 * that continues it, never to the lane itself: it says here that this lane starts, then which lane took it, or why the
 * lane cannot be continued and what to do next (`SentMessage`), and stays here to be sent again. From the task's thread
 * it shows only decisions, requests and their answers in time order (`interleave`), in the lane's tone rather than the
 * chat's (`inLane`): a card's text runs across the column as its agent's does, under a line that names it a decision or
 * a request, with its choices quiet until one is chosen; a form shows its content inline, and Dori's decision card the
 * decision dialog's question (`DecisionPanel`); a choice shows as one muted line, as a tool call does, and another
 * answer in the muted bubble of the owner's messages. Cards take answers in place, a decision one in the owner's own
 * words too while it takes answers: while the lane is open or, in a closed lane, while its task's thread is still open
 * (a follow-up card Dori opens after the done claim waits there for the owner). A closed lane's decisions otherwise
 * show their options read only. While the lane is open, a request the thread waits on takes the owner's words under its
 * card (`RequestAnswer`). A task number in a card's text opens that task (`ShowTask`), as in the chat. What it shows,
 * with the offset of the entries before it, is kept in the query client, so that it survives leaving the tab: a read
 * the runner held may have answered a newer window with no such offset, which alone would not tell it.
 * The entries before those of the lane's session are the ones of the session it had open before, and so on: a line says
 * where another session starts (`otherSession`), also at the end while the newest one has no entry yet.
 * A lane the owner opened in a workspace without a task (`direct`) works only while its session is known to, as it
 * rests between their messages, and has no composer once it closed, since no lane continues it.
 */
export function LaneConversation(
  props: { laneKey: string; thread?: ChatThread } & (OpenLane | { closed: true; direct?: boolean }),
) {
  const { laneKey, thread, direct = false } = props;
  // The open lane whose conversation this is, with what its composer takes; `null` for a closed lane's.
  const lane = props.closed === true ? null : props;
  const closed = lane === null;
  const working = lane !== null && lane.working;
  const opening = lane !== null && lane.opening === true;
  const asking = lane !== null && lane.asking;
  const { m } = useI18n();
  const t = m.details.lane.conversation;
  const visible = useSyncExternalStore(subscribeVisibility, pageVisible);
  const queryClient = useQueryClient();
  const showTask = useContext(ShowTask);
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
    // A closed lane's no longer changes: once a read gave it, it stays fresh. A refusal is no conversation.
    // While the lane that continues it starts, or its own result is still to come, its reads follow that (`links`).
    staleTime: (query) =>
      closed && query.state.data?.ok === true && !settling(query.state.data) ? Infinity : 0,
    // A streaming read is asked again as soon as it answers (below); a failed one waits like a poll.
    refetchInterval: (query) =>
      closed
        ? settling(query.state.data) && LANE_CONTINUE_POLL_MS
        : streamVersion(query.state) !== undefined
        ? false
        : working
          ? LANE_CONVERSATION_WORKING_POLL_MS
          : LANE_CONVERSATION_IDLE_POLL_MS,
    refetchIntervalInBackground: false,
    // The next read comes within seconds anyway, or on Retry; retrying would only hold back why this one failed.
    retry: false,
  });
  const latest = read.data?.ok === true ? read.data.conversation : null;
  // The lanes this one continues and is continued by, which a refused read gives too.
  const links = read.data?.links;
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
  // What it has thought so far before the message it works on, which the line of either unfolds.
  const thinkingText = latest?.thinkingText;
  // The session's status line as the newest read gave it, on the same terms.
  const status = closed || read.isError ? undefined : latest?.status;
  // The entries shown: every window read merged in, and every page of the entries before them. `more` and `older` say
  // what the session holds before them (`LaneConversation`), as the first window read said, or a later one that gave
  // an offset when none was known and no page was read, or one that restarted the entries; then as each page did;
  // `pages` counts the pages put in.
  // Kept in the query client (`LaneConversation`) under a key of its own, which the reads' refetches never match.
  const shownKey = closed ? ["lane-conversation-shown", laneKey, "closed"] : ["lane-conversation-shown", laneKey];
  type Shown = {
    from: ConversationWindow | null;
    /** The session the entries are of, as the newest read that named one said. */
    session?: string;
    /** The stretch of the lane's session list the newest window is of (`LaneConversation` `visit`). */
    visit?: number;
    entries: readonly ShownEntry[];
    // The to-do list the newest read that showed one gave, `null` while none did; left out of a `Shown` the query
    // client kept before it was, where the list is read from `entries`.
    todos?: readonly LaneTodoPhase[] | null;
    more: boolean;
    older: number | undefined;
    olderVisit?: number;
    pages: number;
  };
  const [shown, setShown] = useState<Shown>(
    () =>
      queryClient.getQueryData<Shown>(shownKey) ?? {
        from: null,
        entries: [],
        todos: null,
        more: false,
        older: undefined,
        pages: 0,
      },
  );
  // `shownKey` follows `closed` and `laneKey`, which a mounted tab never changes.
  useEffect(() => {
    queryClient.setQueryData(shownKey, shown);
  }, [queryClient, shown]);
  // The thoughts the owner unfolded (`Thought`): by their entry's id, and `null` for the live one, which its agent
  // thinks now or thought before the message it writes now (`thinking`, `liveThought`). Unfolded, the live one stays so
  // as its entry comes and takes it over (below), and the next live one starts folded.
  const [unfolded, setUnfolded] = useState<ReadonlySet<string | null>>(new Set());
  const unfold = useCallback((id: string | null, open: boolean) => {
    setUnfolded((current) => {
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  if (latest !== null && latest !== shown.from) {
    const overlaps = latest.entries.some((entry) => shown.entries.some((kept) => kept.id === entry.id));
    // A window that shares no entry with those shown, and gives an offset, may lie past entries never shown: it
    // restarts them, and paging from its offset reads what lies between. The first entries of a session, when only
    // those of the ones before it show, lie right after them.
    const first = latest.olderVisit !== latest.visit && shown.entries.every((entry) => entry.session !== undefined);
    const lost = shown.entries.length > 0 && !overlaps && latest.older !== undefined && !first;
    // The lane's terminal switched to another session: the entries start over with it, and its pages lead back to those
    // of the one before, up to the last thing said there.
    const switched =
      (latest.session !== undefined && shown.session !== undefined && latest.session !== shown.session) ||
      (latest.visit !== undefined && shown.visit !== undefined && latest.visit !== shown.visit);
    const restart = switched || lost;
    // A newer window with no offset never erases a known one, and an offset that ended paging after pages were read
    // stays ended.
    const takesOffset =
      shown.from === null ||
      restart ||
      (shown.older === undefined && shown.pages === 0 && latest.older !== undefined);
    setShown({
      ...shown,
      from: latest,
      ...(latest.session === undefined ? {} : { session: latest.session }),
      ...(latest.visit === undefined ? {} : { visit: latest.visit }),
      entries: restart ? latest.entries : mergeEntries(shown.entries, latest.entries),
      // The merged entries can hold an older list after a newer one (`LaneTodos`), so the list is the window's own.
      todos: windowTodos(latest) ?? (switched ? null : shown.todos),
      // A newer window holds entries after those shown, never before them, unless it restarts them.
      ...(takesOffset ? { more: latest.more, older: latest.older, olderVisit: latest.olderVisit } : {}),
      ...(switched ? { pages: 0 } : {}),
    });
    // The live thought's entry takes it over: the first thinking entry of the window that was not shown before. A page
    // of the entries before those shown (`readEarlier`) takes none.
    const came = unfolded.has(null)
      ? latest.entries.find((entry) => entry.kind === "thinking" && !shown.entries.some((kept) => kept.id === entry.id))
      : undefined;
    if (came !== undefined) setUnfolded(new Set([...unfolded].filter((id) => id !== null)).add(came.id));
  }
  const { entries } = shown;
  const todos = shown.todos === undefined ? laneTodos(entries) : shown.todos;
  // Whether the session holds entries before those shown: as a window or page says, or by the offset of them it gives.
  const hasEarlier = shown.more || shown.older !== undefined;
  // The texts sent from here: kept by whoever keeps the draft, or here when no one does.
  const ownSends = useLaneSends(laneKey);
  const sends = lane?.sends ?? ownSends;
  // The texts sent from a closed lane wait for the lane that continues it, until a read says that it started or not.
  const { continued } = sends;
  const next = closed ? links?.continuedIn : undefined;
  useEffect(() => {
    if (next !== undefined) continued(next);
  });
  const [closedDraft, setClosedDraft] = useState("");
  // Each copy the lane shows replaces one sent text, the earliest it can be a copy of, so that two sends of the same
  // text wait for a copy each. A text replaced no longer shows, and leaves the texts sent once this has rendered.
  const copies = new Map<number, string>();
  for (const message of sends.sent) {
    const taken = [...copies.values()];
    const copy = entries.find(
      (entry) => !message.seen.has(entry.id) && !taken.includes(entry.id) && isCopyOf(entry, message.text),
    );
    if (copy !== undefined) copies.set(message.key, copy.id);
  }
  const sent = sends.sent.filter((message) => !copies.has(message.key));
  const { replace } = sends;
  useEffect(() => {
    if (copies.size > 0) replace(copies);
  });
  // A send the lane refused for a question prompt the status does not list asks for the answer in the terminal in the
  // composer's place (`Composer`) until the text is sent again, or until a prompt the lane listed is listed no more:
  // answered, it may let a send through.
  const [answered, setAnswered] = useState<ReadonlySet<number>>(new Set());
  const refusedForAsking = (message: Sent) =>
    typeof message.delivery === "object" && message.delivery.code === "asking" && !answered.has(message.key);
  const refusedAsking = sent.some(refusedForAsking);
  const [listedAsking, setListedAsking] = useState(asking);
  if (listedAsking !== asking) {
    setListedAsking(asking);
    if (!asking) setAnswered(new Set([...answered, ...sent.filter(refusedForAsking).map((message) => message.key)]));
  }
  // The session works as the runner last read it, or, when the runner did not say, as the lane does; a closed lane's
  // works no more, whatever omo last recorded of it.
  const works = !closed && (latest === null || latest.state === null ? working && !direct : latest.state === "running");
  // The newest message of the agent's own: its text, or the thinking that starts one. A user's message is none: a
  // working lane receives it while its call runs, and its agent reads it only once the call ends.
  const lastAgentMessage = entries.reduce(
    (last, entry, index) => (entry.kind === "tool" || entry.kind === "user" ? last : index),
    -1,
  );
  // Whether the session still works on the call at `index`, should it have no result (`toolStatus`): one of an earlier
  // session ended with it.
  const awaited = (index: number) => works && index > lastAgentMessage && entries[index].session === undefined;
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
  const slow = !read.isError && refusal?.code === "slow";
  const problem = read.isError
    ? t.failed(errorMessage(read.error, m))
    : refusal === null
      ? null
      : unsupported
        ? t.unsupported
        : slow
          ? t.slow
          : t.failed(refusal.error);
  // What a conversation with nothing in it says: a closed lane's gets no more; an open lane's says what the lane does,
  // as far as its status is known.
  const empty = closed ? t.emptyClosed : direct ? t.emptyDirect : opening ? t.emptyOpening : working ? t.emptyWorking : t.empty;

  // Only the full thread marks reports read and suppresses notifications for them. The place stays the same while the
  // thread does, which the cards' memo compares.
  const threadId = thread?.id;
  const place = useMemo<ChatPlace | null>(() => (threadId === undefined ? null : { thread: threadId }), [threadId]);
  const chat = useChat(place);
  // A card takes the owner's answer while the lane is open or its task's thread still takes messages.
  const answerable = !closed || thread?.status === "open";
  const messages = useMemo(() => (chat.data === undefined ? [] : interactions(chatMessages(chat.data))), [chat.data]);
  const items = useMemo(() => interleave(entries, messages), [entries, messages]);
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
    const { older: before, olderVisit: visit } = shown;
    if (before === undefined || readingEarlier.current) return;
    readingEarlier.current = true;
    setEarlier({ error: null });
    try {
      const reply = await readLaneConversation(laneKey, { before, visit });
      if (!reply.ok) {
        setEarlier({ error: new Error(reply.error) });
        return;
      }
      const page = reply.conversation;
      const element = scroller.current;
      if (element !== null) earlierFromEnd.current = element.scrollHeight - element.scrollTop;
      setShown((current) => {
        // A window restarted the entries while the page was read: it no longer adjoins what shows.
        if (current.older !== before || current.olderVisit !== visit) return current;
        const earlierVisit = page.visit !== undefined && page.visit !== current.visit;
        // The lane's terminal switched sessions meanwhile: the page is of a session the next window shows.
        const switched = page.session !== undefined && current.session !== undefined && page.session !== current.session;
        if (switched && !earlierVisit) return current;
        const pageEntries = earlierVisit ? page.entries.map((entry) => ({ ...entry, session: page.session })) : page.entries;
        const entries = mergeEntries(pageEntries, current.entries);
        const further =
          page.older !== undefined &&
          (page.olderVisit === undefined || visit === undefined || page.olderVisit === visit
            ? page.older < before
            : page.olderVisit < visit);
        return {
          ...current,
          entries,
          // A page can hold the first list the lane showed, when no window did. One of an earlier session is over.
          todos: current.todos ?? (earlierVisit ? null : page.todos ?? laneTodos(entries)),
          more: page.more,
          // An offset that leads no further back ends the paging, so that no page is read over and over.
          older: further ? page.older : undefined,
          olderVisit: further ? page.olderVisit : undefined,
          pages: current.pages + 1,
        };
      });
      // Older than any text sent from here, the page holds no copy of one (`isCopyOf`).
      const ids = page.entries.map((entry) => entry.id);
      sends.see(ids);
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
  // A text the owner sent shows as theirs at once, and the view follows to it, as the chat's does.
  const send = (text: string) => {
    atEnd.current = true;
    sends.send(
      text,
      entries.map((entry) => entry.id),
    );
  };

  // A closed lane's conversation only looks back: that it could not be read is no alarm.
  const alarming = !closed && problem !== null && !unsupported && !slow;
  // Beside why the conversation could not be read: nothing else reads a closed lane's again while it shows, and an open
  // lane's slow read is worth asking for before its next poll.
  const retry = (closed || slow) && problem !== null && (
    <Button
      size="sm"
      variant="secondary"
      className="max-md:min-h-11"
      label={m.common.retry}
      isLoading={read.isFetching}
      onClick={() => void refetch()}
    />
  );
  // One row of the list: a thread's card with the owner's answers to it, drawn in the lane's tone (`inLane`), an entry
  // of the lane's session.
  const sessionOf = (entry: ShownEntry) => entry.session ?? shown.session;
  const renderRow = (row: Item) => {
    if (row.kind === "message") {
      const { card, answers } = row.interaction;
      const request = requestOf(card);
      // A request card takes words while the lane is open and the thread waits on that request; a decision card takes
      // its answers itself (`DecisionPanel`), while the lane is open or, in a closed lane, its task's thread still is.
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
              place={place}
              open={answerable}
              onShowTask={showTask ?? undefined}
            />
          ))}
          {waiting !== null && place !== null && <RequestAnswer request={waiting} place={place} />}
        </Fragment>
      );
    }
    const { entry, index } = row;
    return (
      <Fragment key={entry.id}>
        {index > 0 && sessionOf(entry) !== sessionOf(entries[index - 1]) && (
          <ChatSystemMessage variant="divider">{t.otherSession}</ChatSystemMessage>
        )}
        {renderEntry(entry, index)}
      </Fragment>
    );
  };
  const renderEntry = (entry: ShownEntry, index: number) => {
    if (entry.kind === "thinking") {
      return (
        <Thought
          id={entry.id}
          ms={entry.ms}
          text={entry.text}
          truncated={entry.truncated === true}
          open={unfolded.has(entry.id)}
          onOpenChange={unfold}
        />
      );
    }
    return entry.kind === "tool" ? (
      <ToolCall
        laneKey={laneKey}
        id={entry.id}
        session={entry.session}
        line={entry.line}
        result={entry.result}
        name={entry.name}
        title={entry.title}
        output={entry.output}
        progress={entry.progress}
        truncated={entry.truncated === true}
        status={toolStatus(entry, awaited(index))}
      />
    ) : (
      <Entry entry={entry} />
    );
  };
  return (
    <div className="flex min-h-40 min-w-0 flex-1 basis-0 flex-col overflow-hidden rounded-md border">
      {status !== undefined && <LaneSessionStatusLine status={status} />}
      {links !== undefined && <LaneLinksLine links={links} task={thread?.taskId ?? null} />}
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
        {listed || sent.length > 0 ? (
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
                      {breakAtHyphens(t.loadEarlierFailed(errorMessage(earlier.error, m)))}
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
            <AstryxI18n overrides={m.chat.astryx}>
              <ChatMessageList density="compact">
                {items.map(renderRow)}
                {entries.length > 0 && sessionOf(entries[entries.length - 1]) !== shown.session && (
                  <ChatSystemMessage variant="divider">{t.otherSession}</ChatSystemMessage>
                )}
                {sent.map((message) => (
                  <SentMessage
                    key={message.key}
                    text={message.text}
                    delivery={message.delivery}
                    laneKey={message.laneKey}
                    command={message.command}
                    onRetry={() => sends.retry(message.key)}
                  />
                ))}
                {/* Its thinking shows where its thought will, before the message it writes, from its start on. */}
                {thinking !== undefined ? (
                  <ThinkingLine
                    ms={thinking}
                    since={dataUpdatedAt}
                    text={thinkingText}
                    open={unfolded.has(null)}
                    onOpenChange={(open) => unfold(null, open)}
                  />
                ) : (
                  liveThought !== undefined && (
                    <Thought
                      id={null}
                      ms={liveThought}
                      text={thinkingText}
                      open={unfolded.has(null)}
                      onOpenChange={unfold}
                    />
                  )
                )}
                {live !== undefined && <LiveMessage text={live} />}
                {quiet && <WorkingLine />}
              </ChatMessageList>
            </AstryxI18n>
          </div>
        ) : (
          <div className="m-auto flex max-w-64 flex-col items-center gap-2">
            <p
              role={alarming ? "alert" : "status"}
              className={cn("text-center text-sm break-words-keep", alarming ? "text-destructive" : "text-muted-foreground")}
            >
              {breakAtHyphens(problem ?? (latest === null || (place !== null && chat.isPending) ? t.loading : empty))}
            </p>
            {retry}
          </div>
        )}
      </div>
      <LaneTodos phases={todos} />
      {listed && problem !== null && (
        <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-t px-3 py-1.5">
          <p
            role={alarming ? "alert" : "status"}
            className={cn(
              "text-center text-xs break-words-keep",
              alarming ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {breakAtHyphens(problem)}
          </p>
          {retry}
        </div>
      )}
      {chat.isError && (
        <LoadFailed
          className="shrink-0 border-t px-3 py-2"
          message={(chat.isFetchNextPageError ? m.chat.loadEarlierFailed : m.chat.loadFailed)(errorMessage(chat.error, m))}
          onRetry={() => void (chat.isFetchNextPageError ? loadEarlier() : chat.refetch())}
        />
      )}
      {lane !== null ? (
        <Composer laneKey={laneKey} lane={lane} refusedAsking={refusedAsking} onSend={send} />
      ) : direct ? null : (
        <Composer
          laneKey={laneKey}
          lane={{
            asking: false,
            takeover: false,
            draft: closedDraft,
            onDraftChange: setClosedDraft,
            onShowTerminal: () => {},
          }}
          closed
          refusedAsking={false}
          onSend={send}
        />
      )}
    </div>
  );
}

/** Whether the closed lane's conversation in `reply` still changes: a lane that continues it starts, or its result comes. */
const settling = (reply: LaneConversationReply | undefined): boolean =>
  reply?.links?.continuedIn?.state === "starting" || reply?.links?.resultPending === true;

/** Over a conversation: the lane this one continues and the lane that continues it, each a button that opens it. */
function LaneLinksLine({ links, task }: { links: LaneLinks; task: TaskId | null }) {
  const t = useMessages().details.lane.conversation;
  const { continues, continuedIn } = links;
  const started = continuedIn?.state === "started" ? continuedIn.laneKey : undefined;
  if (continues === undefined && started === undefined && continuedIn?.state !== "starting") return null;
  const lanes = [
    { label: t.continues, key: continues },
    { label: t.continuedIn, key: started },
  ];
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 border-b px-3 py-1 text-xs text-muted-foreground">
      {lanes.map(
        ({ label, key }) =>
          key !== undefined && (
            <span key={label} className="flex min-w-0 flex-wrap items-center gap-1">
              {label}
              <OpenLaneButton laneKey={key} task={task} />
            </span>
          ),
      )}
      {continuedIn?.state === "starting" && <span role="status">{t.startingNewLane}</span>}
    </div>
  );
}
