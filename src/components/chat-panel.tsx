import { useContext, useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { ArrowLeft, Search, X } from "lucide-react";
import { AgentAccountGate } from "@/components/agent-account-gate";
import { Button, IconButton } from "@/components/button";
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
import { decisionFill, DecisionFlag, PlaceList } from "@/components/chat/place-list";
import { PlaceHeader } from "@/components/chat/place-header";
import { ChatSearch } from "@/components/chat/chat-search";
import { taskName } from "@/components/chat/composer";
import { Conversation, LoadFailed, ShowThread, type MessageJump } from "@/components/chat/conversation";
import { inModal } from "@/components/chat/message-menu";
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
import { useChatChannels, useChatThreads, useTasks } from "@/lib/queries";
import { finishedThread, waitingThreads } from "@/lib/task-chats";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useCloseOnBack } from "@/lib/close-on-back";
import { useNarrow } from "@/lib/narrow";
import { bringToFront } from "@/lib/front-panel";
import { showChat } from "@/web/activity";

/**
 * Where the chat opens from outside: a channel or thread, at the message `message` names there; the list of conversations; or the conversation shown, with a note that a message a
 * reference named could not be found.
 */
export type ChatOpening =
  | (Selection & { message?: ChatMessageId | null })
  | { list: true }
  | { missingMessage: ChatMessageId };

function placeOf(selection: Selection): ChatPlace {
  return selection.thread === null ? { channel: selection.channel } : { thread: selection.thread };
}

/**
 * How the chat names a thread: a task's thread by its task, whatever title the agent gave it
 * (which may carry the agent's own names, such as a lane key), and any other by its title.
 */
function threadName(thread: Pick<ChatThread, "title" | "taskId">, tasks: readonly Task[]): string {
  const task = thread.taskId === null ? undefined : tasks.find((candidate) => candidate.id === thread.taskId);
  return task === undefined ? thread.title : taskName(task);
}

/** Only non-task threads count toward chat alerts. Task decisions are listed under Needs attention. */
function chatThreads(threads: readonly ChatThread[]): ChatThread[] {
  return threads.filter((thread) => thread.taskId === null);
}

/**
 * The chat window. It stays drawn while it closes (`open` false) until its closing animation
 * ends, then reports `onClosed`; with no animation (reduced motion) it reports that at once.
 *
 * From `md` up it is a popup at the window's bottom right, and it stays open with a task's details,
 * floating over them like a sticky note with its own size and place (see `src/index.css`): it opens
 * on top, a pointer press or the focus inside the details brings them to the front, and one inside
 * the popup brings it back. On a phone it fills the screen. Narrower than `@2xl` it shows either the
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
  const [selection, setSelection] = useState<Selection & { restored?: boolean }>(() =>
    target === null || "list" in target || "missingMessage" in target
      ? { ...storedSelection(), restored: true }
      : { channel: target.channel, thread: target.thread },
  );
  // The message a link or a search result asked the conversation shown to show.
  const [jump, setJump] = useState<MessageJump | null>(null);
  const [searching, setSearching] = useState(false);
  useLayoutEffect(() => {
    if (open) bringToFront("chat");
  }, [open, target]);
  // Whether the conversation shown next focuses its composer, as after a mention of a finished task.
  const [composerFocused, setComposerFocused] = useState(false);
  // Each mention draws the default room's conversation anew, so it takes the draft even when already shown.
  const [mentions, setMentions] = useState(0);
  const allThreads = useChatThreads({});
  // The tasks of every thread are loaded, finished ones too, so search hits in a task's thread are named by their task.
  const tasks = useTasks((allThreads.data ?? []).map((candidate) => candidate.taskId));
  const showThread = useContext(ShowThread);
  const listedThreads = chatThreads(allThreads.data ?? []);
  const waiting = waitingThreads(listedThreads);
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
  // Only an explicit target may show a task thread: restoring it could bypass a lane opened since then.
  const threads = selection.restored ? listedThreads : allThreads.data;
  const thread = threads?.find((candidate) => candidate.id === selection.thread);
  const task = tasks.data?.find((candidate) => candidate.id === thread?.taskId);
  const finished = thread !== undefined && finishedThread(task, thread);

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

  const showPlace = (found: Selection, message: ChatMessageId | null) => {
    select(found);
    if (message !== null) setJump({ message, missing: false });
  };

  // Search results still need routing. External targets were already routed by the app.
  const showFound = (found: Selection, message: ChatMessageId | null) => {
    const hit = allThreads.data?.find((candidate) => candidate.id === found.thread);
    if (hit !== undefined && hit.taskId !== null && showThread !== null) showThread(hit, message);
    else showPlace(found, message);
  };

  // A clicked notification shows its channel or thread, and a link to a message that message, once.
  useEffect(() => {
    if (target === null) return;
    if ("list" in target) setListShown(true);
    else if ("missingMessage" in target) {
      select(selection);
      setJump({ message: target.missingMessage, missing: true });
    } else showPlace({ channel: target.channel, thread: target.thread }, target.message ?? null);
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

  const place = placeOf(selection);
  const taskList = tasks.data ?? [];
  const threadLabel = task === undefined ? (thread?.title ?? "") : taskName(task);
  const defaultRoom = channelList.find((candidate) => candidate.id === firstChannel)?.name ?? "general";
  const label = thread !== undefined ? threadLabel : `#${channel?.name ?? defaultRoom}`;
  const searchLabel = (id: ChatThreadId, title: string) => {
    const found = allThreads.data?.find((candidate) => candidate.id === id);
    return found === undefined ? title : threadName(found, taskList);
  };
  // On a phone it is a 44 px touch target at the top of the screen, so its focus ring is drawn inside it.
  const close = (
    <IconButton
      variant="ghost"
      size="sm"
      className="max-md:min-h-11 max-md:min-w-11 max-md:[--focus-outline-offset:-3px]"
      label={m.chat.close}
      icon={<X />}
      onClick={onClose}
    />
  );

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
        "md:inset-auto md:bottom-4 md:right-4 md:h-[var(--chat-height,min(42rem,calc(100dvh-2rem)))] md:w-[var(--chat-width,48rem)] md:max-w-[calc(100vw-2rem)] md:rounded-xl md:border",
        // On a phone it keeps clear of the status bar, the notch and the home indicator; the keyboard covers the home
        // indicator, so the foot keeps only the part of that inset the keyboard leaves uncovered.
        "max-md:pt-[env(safe-area-inset-top)] max-md:pr-[env(safe-area-inset-right)] max-md:pb-[max(0px,calc(env(safe-area-inset-bottom)_-_(100dvh_-_var(--chat-viewport-height,100dvh))))] max-md:pl-[env(safe-area-inset-left)]",
        // It grows out from the side of its button and shrinks back that way: on a phone from Dori's avatar in
        // the header, left of the sticky notes' icon (`App.tsx`), and from `md` up from its bottom left, toward
        // the sidebar.
        "origin-[calc(100%_-_4.875rem)_calc(env(safe-area-inset-top)_+_1.75rem)] md:origin-bottom-left",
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
              <PlaceList channels={channelList} selection={selection} onSelect={select} />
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
                onOpen={showFound}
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
              />
              <AgentAccountGate active={open} />
              {(!listShown || columnShown) && (
                <Conversation
                  key={`${JSON.stringify(place)} ${mentions}`}
                  place={place}
                  label={label}
                  open={thread === undefined || (thread.status === "open" && !finished)}
                  onMention={finished && task !== undefined ? (channel) => mention(task.id, channel) : undefined}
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
 * The chat's button, which the app places: from `md` up a row of the sidebar above the account row, Dori's avatar
 * beside the chat's name, and on a phone (`placement="header"`) Dori's avatar alone in the header. It counts the
 * unread messages in every channel and in the threads that follow no task. While threads that follow no task wait on
 * the owner's decision the avatar rings in amber and carries a flag, in the sidebar with their count, which stays
 * until they are answered; the chat never opens by itself. While the chat is open the counts give way, the row shows
 * as pressed, and the button closes the chat.
 */
export function ChatButton({
  open,
  onOpenChange,
  placement,
  ref,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  placement: "sidebar" | "header";
  ref?: Ref<HTMLButtonElement>;
}) {
  const m = useMessages();
  const channels = useChatChannels();
  const threads = chatThreads(useChatThreads({}).data ?? []);
  const unread = open ? 0 : totalUnread(channels.data ?? []);
  const decisions = open ? 0 : waitingThreads(threads).length;
  const label = open
    ? m.chat.close
    : [
        m.chat.open,
        ...(decisions > 0 ? [m.chat.decisionCount(decisions)] : []),
        ...(unread > 0 ? [m.chat.unreadCount(unread)] : []),
      ].join(", ");
  const header = placement === "header";
  const unreadCount = unread > 0 && (
    <span
      aria-hidden
      className={cn(
        "flex h-5 min-w-5 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground tabular-nums",
        header ? "absolute -right-1.5 -top-1.5 border-2 border-background px-1" : "px-1.5",
      )}
    >
      {unread > 99 ? "99+" : unread}
    </span>
  );
  // Astryx holds a button's icon in a 16px slot, which would squeeze the avatar into an oval. The avatar keeps its
  // size instead, 24px in the sidebar as the account row's avatar below it and 28px in the header, centered on the
  // slot by negative margins of half the difference, so the row and its label stay where they are.
  // On a phone the counts sit on the avatar's corners, ringed in the header's background, and the flag goes without
  // its count for room: the label still tells it.
  const avatar = (
    <span className={cn("relative shrink-0", header ? "-m-1.5 size-7" : "-m-1 size-6")}>
      {decisions > 0 && (
        <span
          aria-hidden
          className={cn(
            "absolute rounded-full border-2 border-amber-400 motion-safe:animate-pulse",
            header ? "-inset-1" : "-inset-0.5",
          )}
        />
      )}
      <img src={doriAvatar} alt="" className="relative size-full rounded-full object-cover" />
      {header && decisions > 0 && (
        <span
          aria-hidden
          className={cn(
            "absolute -bottom-1.5 -left-1.5 grid size-5 place-items-center rounded-full border-2 border-background",
            decisionFill,
          )}
        >
          <DecisionFlag />
        </span>
      )}
      {header && unreadCount}
    </span>
  );
  const toggle = () => onOpenChange(!open);

  if (header) {
    return (
      <IconButton
        ref={ref}
        variant="ghost"
        size="sm"
        className="min-h-11 min-w-11"
        label={label}
        icon={avatar}
        aria-expanded={open}
        onClick={toggle}
      />
    );
  }
  return (
    <Button
      ref={ref}
      variant={open ? "secondary" : "ghost"}
      className="justify-start"
      label={label}
      icon={avatar}
      aria-expanded={open}
      // At the row's end, where the sidebar's other counts sit (`src/index.css`).
      endContent={
        decisions > 0 || unread > 0 ? (
          <span data-counts="" className="flex items-center gap-1">
            {decisions > 0 && (
              <span
                aria-hidden
                className={cn("flex h-5 items-center gap-0.5 rounded-full px-1.5 text-xs font-semibold tabular-nums", decisionFill)}
              >
                <DecisionFlag />
                {decisions > 9 ? "9+" : decisions}
              </span>
            )}
            {unreadCount}
          </span>
        ) : undefined
      }
      onClick={toggle}
    >
      {m.chat.title}
    </Button>
  );
}

/**
 * The chat window its button (`ChatButton`) opens and closes, with an animation. `open` is kept by the app so a
 * clicked notification can open it too, at the channel or thread in `target`, which `onTargetShown` reports the chat
 * took.
 */
export function Chat({
  open,
  onOpenChange,
  onShowTask,
  returnFocus = () => null,
  target = null,
  onTargetShown = () => {},
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onShowTask: (id: TaskId) => void;
  /** Where the focus goes once the chat closed itself: its button. */
  returnFocus?: () => HTMLElement | null;
  target?: ChatOpening | null;
  onTargetShown?: () => void;
}) {
  // Closing itself (its close button, Escape, or back on a phone), the chat gives the focus back to its button once
  // the closed chat is drawn; one the app closes for another reason, such as the sticky notes opening, leaves it.
  const refocus = useRef(false);
  const close = () => {
    refocus.current = true;
    onOpenChange(false);
  };
  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    returnFocus()?.focus();
  }, [open]);
  // The panel stays drawn while its closing animation runs.
  const [shown, setShown] = useState(open);
  if (open && !shown) setShown(true);
  // Loaded before the first conversation shows, which would otherwise show its messages as plain
  // text until React reveals the loaded Markdown, some 300 ms after its fallback.
  useEffect(() => void loadMarkdown(), []);

  return shown ? (
    <ChatPanel
      open={open}
      onClose={close}
      onClosed={() => setShown(false)}
      onShowTask={onShowTask}
      target={target}
      onTargetShown={onTargetShown}
    />
  ) : null;
}
