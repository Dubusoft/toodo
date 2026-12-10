import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, MessageCircle, Search, X } from "lucide-react";
import { AgentAccountGate } from "@/components/agent-account-gate";
import { IconButton } from "@/components/button";
import { detailsSheet } from "@/components/details-sheet";
import {
  firstChannel,
  storeDraft,
  storedDraft,
  storedSelection,
  storeSelection,
  type Selection,
} from "@/components/chat/storage";
import { totalUnread } from "@/components/chat/unread";
import { decisionFill, DecisionFlag, pastThreads, PlaceList } from "@/components/chat/place-list";
import { PlaceHeader } from "@/components/chat/place-header";
import { ChatSearch } from "@/components/chat/chat-search";
import { taskName } from "@/components/chat/composer";
import { Conversation, LoadFailed, type MessageJump } from "@/components/chat/conversation";
import { settingsShown } from "@/components/settings-shown";
import { ResizeHandle } from "@/components/resize-handle";
import { loadMarkdown } from "@/components/task-common";
import doriAvatar from "@/web/dori-avatar.png";
import {
  type ChatChannelId,
  type ChatMessageId,
  type ChatPlace,
  type ChatThread,
  type ChatThreadId,
  type Task,
  type TaskId,
} from "@/lib/bindings";
import {
  useChatChannels,
  useChatThreads,
  useCreateChatThread,
  useTasks,
} from "@/lib/queries";
import { awaitsAnswer, taskChats, waitingThreads, type TaskChat } from "@/lib/task-chats";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useCloseOnBack } from "@/lib/close-on-back";
import { belowLg, useNarrow } from "@/lib/narrow";
import { bringToFront } from "@/lib/front-panel";
import { showChat } from "@/web/activity";

/**
 * Where the chat opens from outside: a channel or thread, at the message `message` names there; a channel with a
 * finished task mentioned; the list of conversations; or the conversation shown, with a note that a message a
 * reference named could not be found.
 */
export type ChatOpening =
  | (Selection & { message?: ChatMessageId | null })
  | { mention: TaskId; channel: ChatChannelId }
  | { list: true }
  | { missingMessage: ChatMessageId };

function placeOf(selection: Selection): ChatPlace {
  return selection.thread === null ? { channel: selection.channel } : { thread: selection.thread };
}

/**
 * How the chat names a thread: a task's thread by its task, whatever title the agent gave it
 * (which may carry the agent's own names, such as a lane key), and any other by its title.
 */
export function threadName(thread: Pick<ChatThread, "title" | "taskId">, tasks: readonly Task[]): string {
  const task = thread.taskId === null ? undefined : tasks.find((candidate) => candidate.id === thread.taskId);
  return task === undefined ? thread.title : taskName(task);
}

/**
 * Whether a key press comes from a modal open over the chat, such as the photo viewer. Its Escape
 * closes that modal alone, which Astryx handles on the document after the chat's handlers.
 */
function inModal(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("dialog[open]") !== null;
}

/**
 * The chat window. It stays drawn while it closes (`open` false) until its closing animation
 * ends, then reports `onClosed`; with no animation (reduced motion) it reports that at once.
 *
 * From `md` up it is a popup above the floating button, and it stays open with a task's details,
 * floating over them like a sticky note with its own size and place (see `src/index.css`): it opens
 * on top, a pointer press or the focus inside the details brings them to the front, and one inside
 * the popup brings it back. From `lg` up, once a task's lane view covers the popup with the details
 * in front, `Chat` closes it instead. On a phone it fills the screen. Narrower than `@2xl` it shows either the
 * channels or one conversation.
 */
function ChatPanel({
  open,
  onClose,
  onClosed,
  onShowTask,
  target,
  onTargetShown,
}: {
  open: boolean;
  onClose: () => void;
  onClosed: () => void;
  onShowTask: (id: TaskId) => void;
  target: ChatOpening | null;
  onTargetShown: () => void;
}) {
  const m = useMessages();
  const channels = useChatChannels();
  const [selection, setSelection] = useState<Selection>(() =>
    target === null || "mention" in target || "list" in target || "missingMessage" in target
      ? storedSelection()
      : { channel: target.channel, thread: target.thread },
  );
  // The message a link or a search result asked the conversation shown to show.
  const [jump, setJump] = useState<MessageJump | null>(null);
  const [searching, setSearching] = useState(false);
  useLayoutEffect(() => {
    if (open) bringToFront("chat");
  }, [open]);
  // Whether the conversation shown next focuses its composer, as after a mention of a finished task.
  const [composerFocused, setComposerFocused] = useState(false);
  // Each mention draws the default room's conversation anew, so it takes the draft even when already shown.
  const [mentions, setMentions] = useState(0);
  const allThreads = useChatThreads({});
  // The tasks of every thread are loaded, finished ones too, so past chats are named by their task.
  const tasks = useTasks((allThreads.data ?? []).map((candidate) => candidate.taskId));
  const createThread = useCreateChatThread();
  const listed = taskChats(tasks.data ?? [], allThreads.data ?? [], Date.now() / 1000);
  const past = pastThreads(allThreads.data ?? [], listed);
  const waiting = waitingThreads(allThreads.data ?? []);
  const listedWaiting = new Set(listed.needsAnswer.map((chat) => chat.thread?.id));
  const waitingAlone = waiting.filter((candidate) => !listedWaiting.has(candidate.id));
  // A narrow panel shows either the channels or one conversation.
  const [listShown, setListShown] = useState(target !== null && "list" in target);
  // On a phone back steps out as in a messenger: from a conversation to the list, then out of the chat.
  const narrow = useNarrow();
  useCloseOnBack(open && narrow, onClose);
  useCloseOnBack(open && narrow && !listShown, () => setListShown(true));
  // Back at the list, a narrow panel hides the conversation's column. A hidden conversation is not
  // being read, so it is left out until shown again and new messages there count as unread. Whether
  // the column shows follows the panel's own width, measured, since its container query decides it.
  const column = useRef<HTMLDivElement>(null);
  const [columnShown, setColumnShown] = useState(true);
  useLayoutEffect(() => {
    const element = column.current;
    if (element === null) return;
    const measure = () => setColumnShown(element.getClientRects().length > 0);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [listShown]);
  const channelList = channels.data ?? [];
  const channel = channelList.find((candidate) => candidate.id === selection.channel);
  const thread =
    selection.thread === null ? undefined : allThreads.data?.find((candidate) => candidate.id === selection.thread);

  // The conversation on screen is told to the server, which sends this device no notification of
  // its messages while the owner reads them here; a closed panel, the search, or the list alone shows none.
  const conversationShown = open && !searching && (!listShown || columnShown);
  useEffect(() => {
    showChat(conversationShown ? { channel: selection.channel, thread: selection.thread } : null);
  }, [conversationShown, selection.channel, selection.thread]);
  useEffect(() => () => showChat(null), []);

  // A channel or thread that is gone falls back to the first channel.
  useEffect(() => {
    const channelGone = channels.data !== undefined && channel === undefined;
    const threadGone = selection.thread !== null && allThreads.data !== undefined && thread === undefined;
    if (channelGone || threadGone) select({ channel: firstChannel, thread: null });
  }, [channels.data, allThreads.data]);

  const select = (next: Selection) => {
    setSelection(next);
    storeSelection(next);
    setListShown(false);
    setSearching(false);
    setComposerFocused(false);
    setJump(null);
  };

  // Opening or closing the search beside the conversation draws it anew, which must not repeat a jump
  // it already made.
  const showSearch = (shown: boolean) => {
    setSearching(shown);
    setListShown(false);
    setJump(null);
  };

  // A finished task is followed up in a channel: its number starts the draft there, after anything
  // already typed (once: a draft that mentions it already is kept), ready to go on writing.
  const mention = (id: TaskId, channel: ChatChannelId) => {
    const room: ChatPlace = { channel };
    const typed = storedDraft(room).trimEnd();
    const mentioned = new RegExp(`(^|\\s)#${id}(?=\\s|$)`).test(typed);
    storeDraft(room, mentioned ? `${typed} ` : `${typed === "" ? "" : `${typed} `}#${id} `);
    select({ channel, thread: null });
    setComposerFocused(true);
    setMentions((count) => count + 1);
  };

  // A clicked notification shows its channel or thread, and a link to a message that message, once.
  useEffect(() => {
    if (target === null) return;
    if ("mention" in target) mention(target.mention, target.channel);
    else if ("list" in target) setListShown(true);
    else if ("missingMessage" in target) {
      select(selection);
      setJump({ message: target.missingMessage, missing: true });
    } else {
      select({ channel: target.channel, thread: target.thread });
      if (target.message != null) setJump({ message: target.message, missing: false });
    }
    onTargetShown();
  }, [target]);

  useEffect(() => {
    if (!open) return;
    // Beside a task's details or Settings, Escape outside the chat is theirs; in the chat it is the chat's.
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !inModal(event.target) &&
        document.querySelector(`${detailsSheet}, ${settingsShown}`) === null
      ) {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  // jsdom has no Web Animations API, so tests close at once as reduced motion does.
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open && !panel.current?.getAnimations?.().length) onClosed();
  }, [open]);

  // On a phone the on-screen keyboard shrinks only the visual viewport, which the browser then
  // scrolls within the page to keep the caret in view, so the full-screen chat would slide under
  // the keyboard and its header off the top. There the chat follows the visual viewport instead.
  useEffect(() => {
    const viewport = window.visualViewport;
    const element = panel.current;
    if (!narrow || !viewport || element === null) return;
    const follow = () => {
      element.style.setProperty("--chat-viewport-top", `${viewport.offsetTop}px`);
      element.style.setProperty("--chat-viewport-height", `${viewport.height}px`);
    };
    follow();
    viewport.addEventListener("resize", follow);
    viewport.addEventListener("scroll", follow);
    return () => {
      viewport.removeEventListener("resize", follow);
      viewport.removeEventListener("scroll", follow);
      element.style.removeProperty("--chat-viewport-top");
      element.style.removeProperty("--chat-viewport-height");
    };
  }, [narrow]);

  // A listed task without a thread gets one in the default room.
  const openTask = ({ task, thread: taskThread }: TaskChat) => {
    if (taskThread !== null) {
      select({ channel: taskThread.channelId, thread: taskThread.id });
      return;
    }
    createThread.mutate(
      { title: taskName(task).slice(0, 200), taskId: task.id },
      { onSuccess: (opened) => select({ channel: opened.channelId, thread: opened.id }) },
    );
  };

  const place = placeOf(selection);
  const taskList = tasks.data ?? [];
  const threadLabel = thread === undefined ? "" : threadName(thread, taskList);
  // A finished task's thread takes no more messages: what follows it up is asked in a channel.
  // Unless the thread still waits on an answer: the owner must be able to give it.
  const finishedTask =
    thread?.taskId == null || awaitsAnswer(thread) ? undefined : taskList.find((task) => task.id === thread.taskId && task.status === "done");
  const defaultRoom = channelList.find((candidate) => candidate.id === firstChannel)?.name ?? "general";
  const label = thread !== undefined ? threadLabel : `#${channel?.name ?? defaultRoom}`;
  const searchLabel = (id: ChatThreadId, title: string) => {
    const found = allThreads.data?.find((candidate) => candidate.id === id);
    return found === undefined ? title : threadName(found, taskList);
  };
  const close = <IconButton variant="ghost" size="sm" label={m.chat.close} icon={<X />} onClick={onClose} />;

  return (
    <section
      ref={panel}
      role="dialog"
      aria-label={m.chat.title}
      data-chat=""
      data-state={open ? "open" : "closed"}
      inert={!open}
      onPointerDown={() => bringToFront("chat")}
      onFocus={() => bringToFront("chat")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !inModal(event.target)) {
          event.preventDefault();
          onClose();
        }
      }}
      onAnimationEnd={(event) => {
        if (!open && event.target === event.currentTarget) onClosed();
      }}
      className={cn(
        // Above a task's details, unless they were used since (`src/index.css`); below the z-50 overlays.
        "fixed z-41 flex flex-col overflow-hidden bg-background shadow-xl print:hidden md:details-front:z-39",
        // On desktop widths the owner's size, if any (`src/index.css`), replaces the default.
        // On a phone it fills the visual viewport, which the keyboard shrinks (see above).
        "inset-x-0 top-[var(--chat-viewport-top,0px)] h-[var(--chat-viewport-height,100dvh)]",
        "md:inset-auto md:bottom-20 md:right-4 md:h-[var(--chat-height,min(42rem,calc(100dvh-7rem)))] md:w-[var(--chat-width,48rem)] md:max-w-[calc(100vw-2rem)] md:rounded-xl md:border",
        // On a phone it keeps clear of the status bar, the notch and the home indicator; the keyboard covers the home
        // indicator, so the foot keeps only the part of that inset the keyboard leaves uncovered.
        "max-md:pt-[env(safe-area-inset-top)] max-md:pr-[env(safe-area-inset-right)] max-md:pb-[max(0px,calc(env(safe-area-inset-bottom)_-_(100dvh_-_var(--chat-viewport-height,100dvh))))] max-md:pl-[env(safe-area-inset-left)]",
        // It grows from and shrinks into the floating button's center.
        "origin-[calc(100%-2.5rem)_calc(100%-2.5rem)] md:origin-[calc(100%-1.5rem)_calc(100%+2.5rem)]",
        open ? "motion-safe:animate-chat-in" : "motion-safe:animate-chat-out",
      )}
    >
      <ResizeHandle label={m.chat.resize} width="chat-width" />
      <ResizeHandle label={m.chat.resizeHeight} height="chat-height" />
      <ResizeHandle label={m.chat.resizeBoth} width="chat-width" height="chat-height" />
      {/* Each column heads itself, so the list and a conversation share one header row. */}
      <div className="@container flex min-h-0 flex-1">
        <div className={cn("flex w-full shrink-0 flex-col @2xl:w-64 @2xl:border-r", !listShown && "@max-2xl:hidden")}>
          <header className="flex h-11 shrink-0 items-center gap-1 border-b pl-3 pr-2 pointer-coarse:gap-5">
            <h2 className="text-sm font-semibold">{m.chat.title}</h2>
            <IconButton
              variant="ghost"
              size="sm"
              className="ml-auto"
              label={searching ? m.chat.closeSearch : m.chat.searchMessages}
              icon={<Search />}
              aria-pressed={searching}
              onClick={() => showSearch(!searching)}
            />
            {/* Beside a conversation its header has the close button. */}
            <span className="flex @2xl:hidden">{close}</span>
          </header>
          <nav aria-label={m.chat.chatChannels} className="min-h-0 flex-1 overflow-y-auto">
            {channels.isError ? (
              <LoadFailed className="p-3" message={m.chat.channelsFailed(channels.error.message)} onRetry={() => void channels.refetch()} />
            ) : (
              <PlaceList
                channels={channelList}
                tasks={listed}
                waitingAlone={waitingAlone}
                past={past}
                threadsNote={
                  allThreads.data !== undefined ? null : allThreads.isError ? (
                    <LoadFailed
                      className="p-3"
                      message={m.chat.loadFailed(allThreads.error.message)}
                      onRetry={() => void allThreads.refetch()}
                    />
                  ) : (
                    <p className="p-3 text-sm text-muted-foreground">{m.chat.loading}</p>
                  )
                }
                nameOf={(candidate) => threadName(candidate, taskList)}
                selection={selection}
                onSelect={select}
                onOpenTask={openTask}
              />
            )}
          </nav>
        </div>
        <div ref={column} className={cn("flex min-w-0 flex-1 flex-col", listShown && "@max-2xl:hidden")}>
          {searching ? (
            <>
              <div className="flex h-11 shrink-0 items-center gap-1 border-b px-2">
                <span className="flex @2xl:hidden">
                  <IconButton
                    variant="ghost"
                    size="sm"
                    label={m.chat.closeSearch}
                    icon={<ArrowLeft />}
                    onClick={() => {
                      setSearching(false);
                      setListShown(true);
                    }}
                  />
                </span>
                <h3 className="min-w-0 flex-1 truncate px-1 text-sm font-semibold">{m.chat.searchMessages}</h3>
                {close}
              </div>
              <ChatSearch
                onOpen={(found, message) => {
                  select(found);
                  setJump({ message, missing: false });
                }}
                threadLabel={searchLabel}
              />
            </>
          ) : (
            <>
              <PlaceHeader
                key={`header ${JSON.stringify(place)}`}
                channel={channel}
                thread={thread}
                threadLabel={threadLabel}
                waiting={waiting.filter((candidate) => candidate.id !== selection.thread)}
                onBack={() => setListShown(true)}
                onSearch={() => showSearch(true)}
                onClose={onClose}
                onOpenWaiting={(waited) => select({ channel: waited.channelId, thread: waited.id })}
                onShowTask={onShowTask}
              />
              <AgentAccountGate active={open} />
              {(!listShown || columnShown) && (
                <Conversation
                  key={`${JSON.stringify(place)} ${mentions}`}
                  place={place}
                  label={label}
                  open={thread === undefined || (thread.status === "open" && finishedTask === undefined)}
                  onMention={finishedTask === undefined ? undefined : (channel) => mention(finishedTask.id, channel)}
                  focused={composerFocused}
                  jump={jump}
                  onShowTask={onShowTask}
                />
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * The floating chat button, with the count of unread messages in every channel, and the chat
 * it opens. A small chat mark on the button turns into a close mark while the chat is open; on a
 * phone, where the chat fills the screen, the button is hidden then and the chat's own close button
 * closes it.
 * While threads wait on the owner's decision it rings in amber and carries a flag with their
 * count, which stays until they are answered; the chat never opens by itself. From `lg` up it
 * closes when a task's lane view and its details are brought in front of it, which hide it entirely.
 * The chat opens and closes with an animation. `open` is kept by the app so a clicked notification can open it too, at the channel
 * or thread in `target` (or the default room with a task mentioned), which `onTargetShown` reports the chat took.
 */
export function Chat({
  open,
  onOpenChange,
  onShowTask,
  target = null,
  onTargetShown = () => {},
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onShowTask: (id: TaskId) => void;
  target?: ChatOpening | null;
  onTargetShown?: () => void;
}) {
  const m = useMessages();
  const channels = useChatChannels();
  const threads = useChatThreads({});
  const tasks = useTasks();
  const unread = open ? 0 : totalUnread(channels.data ?? [], taskChats(tasks.data ?? [], threads.data ?? [], Date.now() / 1000));
  const decisions = open ? 0 : waitingThreads(threads.data ?? []).length;
  const button = useRef<HTMLButtonElement>(null);
  // On a phone the button is hidden while the chat is open, so closing the chat focuses it once it shows again.
  const refocus = useRef(false);
  // From `lg` up a task's lane view and its details, in front, cover the whole popup, which would stay
  // open but unseen: close it without moving the focus off the details just pressed.
  const wide = !useNarrow(belowLg);
  useEffect(() => {
    if (!open || !wide) return;
    const root = document.documentElement;
    const closeIfCovered = () => {
      if (root.dataset.frontPanel === "details" && document.querySelector('[data-lane-panel="view"]') !== null) {
        onOpenChange(false);
      }
    };
    closeIfCovered();
    const observer = new MutationObserver(closeIfCovered);
    observer.observe(root, { attributes: true, attributeFilter: ["data-front-panel"] });
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
  }, [open, wide, onOpenChange]);
  const close = () => {
    refocus.current = true;
    onOpenChange(false);
  };
  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  }, [open]);
  // The panel stays drawn while its closing animation runs.
  const [shown, setShown] = useState(open);
  if (open && !shown) setShown(true);
  // Loaded before the first conversation shows, which would otherwise show its messages as plain
  // text until React reveals the loaded Markdown, some 300 ms after its fallback.
  useEffect(() => void loadMarkdown(), []);

  return (
    <>
      {shown && (
        <ChatPanel
          open={open}
          onClose={close}
          onClosed={() => setShown(false)}
          onShowTask={onShowTask}
          target={target}
          onTargetShown={onTargetShown}
        />
      )}
      <div className={cn("fixed bottom-4 right-4 z-40 print:hidden", open && "max-md:hidden")}>
        <button
          ref={button}
          type="button"
          aria-label={
            open
              ? m.chat.close
              : [
                  m.chat.open,
                  ...(decisions > 0 ? [m.chat.decisionCount(decisions)] : []),
                  ...(unread > 0 ? [m.chat.unreadCount(unread)] : []),
                ].join(", ")
          }
          aria-expanded={open}
          className="relative block size-12 cursor-pointer rounded-full shadow-lg ring-2 ring-background transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          onClick={() => (open ? close() : onOpenChange(true))}
        >
          {decisions > 0 && (
            <span aria-hidden className="absolute -inset-1.5 rounded-full border-4 border-amber-400 motion-safe:animate-pulse" />
          )}
          <img src={doriAvatar} alt="" className="relative size-full rounded-full object-cover" />
          <span
            aria-hidden
            className="absolute -bottom-1 -right-1 grid size-5 place-items-center rounded-full border-2 border-background bg-primary text-primary-foreground"
          >
            {open ? (
              <X key="close" className="size-2.5 motion-safe:animate-chat-icon-turn" strokeWidth={4} />
            ) : (
              <MessageCircle key="chat" className="size-2.5" fill="currentColor" strokeWidth={2} />
            )}
          </span>
        </button>
        {decisions > 0 && (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute -bottom-1 -left-2 flex h-5 items-center gap-0.5 rounded-full border-2 border-background px-1 text-xs font-bold shadow",
              decisionFill,
            )}
          >
            <DecisionFlag />
            {decisions > 9 ? "9+" : decisions}
          </span>
        )}
        {unread > 0 && (
          <span
            aria-hidden
            className="pointer-events-none absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-background bg-primary px-1 text-xs font-semibold text-primary-foreground"
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </div>
    </>
  );
}
