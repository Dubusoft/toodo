import { useEffect, useId, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BellOff, CheckCheck, Flag, Plus } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button, IconButton } from "@/components/button";
import { Collapse, CollapseChevron } from "@/components/collapse";
import { storedSectionShown, storeSectionShown, type Section, type Selection } from "@/components/chat/storage";
import { threadsUnread, threadUnread, type SectionUnread } from "@/components/chat/unread";
import { useReorderDrag } from "@/components/use-reorder-drag";
import type { ChatChannel, ChatThread, ChatThreadStatus } from "@/lib/bindings";
import { useCreateChatChannel, useMarkChatPlacesRead, useReorderChatChannels } from "@/lib/queries";
import { awaitsAnswer, awaitsSupervisor, hasPullRequest, type TaskChat, type TaskChats } from "@/lib/task-chats";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** How many past chats the open Archived section lists at first, and how many more each scroll to its end adds. */
const recentPast = 5;
const morePast = 20;

/** Whether a section of the chat list is open, and the toggle that opens or folds it and keeps that. */
function useSectionShown(section: Section): [boolean, () => void] {
  const [shown, setShown] = useState(() => storedSectionShown(section));
  const toggle = () => {
    storeSectionShown(section, !shown);
    setShown(!shown);
  };
  return [shown, toggle];
}

/** A one-line form that names something: a new channel, or a new name for one. */
export function NameForm({
  label,
  submitLabel,
  initial = "",
  onSubmit,
  onCancel,
  pending,
  error,
}: {
  label: string;
  submitLabel: string;
  initial?: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
  pending: boolean;
  error: string | null;
}) {
  const m = useMessages();
  const [name, setName] = useState(initial);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() !== "") onSubmit(name.trim());
  };
  return (
    <form
      aria-label={label}
      className="flex flex-col gap-1 px-2 py-1"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <TextInput label={label} isLabelHidden size="sm" value={name} onChange={setName} hasAutoFocus />
      {error !== null && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-1">
        <Button type="submit" size="sm" label={submitLabel} changesData isDisabled={pending || name.trim() === ""} />
        <Button variant="ghost" size="sm" label={m.common.cancel} onClick={onCancel} />
      </div>
    </form>
  );
}

function UnreadBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="ml-auto flex min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-xs font-semibold text-primary-foreground">
      {count > 99 ? "99+" : count}
    </span>
  );
}

/** The fill of everything that marks a decision waiting on the owner, louder than an unread count. */
export const decisionFill = "bg-amber-400 text-amber-950";

/** A filled flag on its own, for the places too small for `DecisionMark`'s word. */
export function DecisionFlag({ className }: { className?: string }) {
  return <Flag aria-hidden className={cn("size-3", className)} fill="currentColor" strokeWidth={2.5} />;
}

/** The mark of a thread waiting on the owner's answer to a decision or request. */
export function DecisionMark() {
  const m = useMessages();
  return (
    <span className={cn("flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-xs font-semibold", decisionFill)}>
      <DecisionFlag />
      {m.chat.decision}
      <span className="sr-only">{m.chat.decisionHint}</span>
    </span>
  );
}

/** What a listed thread waits on: the decision mark, then its unread count. */
function PlaceMarks({ thread }: { thread: ChatThread | null }) {
  const m = useMessages();
  if (thread === null) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1">
      {awaitsAnswer(thread) && (
        <span className={cn("flex shrink-0 items-center rounded-full p-1", decisionFill)}>
          <DecisionFlag />
          <span className="sr-only">{`${m.chat.decision}${m.chat.decisionHint}`}</span>
        </span>
      )}
      <UnreadBadge count={threadUnread(thread)} />
    </span>
  );
}


export function ThreadStatusBadge({ status }: { status: ChatThreadStatus }) {
  const m = useMessages();
  if (status === "open") return null;
  return <Badge className="shrink-0" variant="neutral" label={m.chat.threadStatus[status]} />;
}

/**
 * A listed place's look. The shown place carries an accent bar on its start edge and an accent
 * tint, and bold text means unread messages only, so a place that is both shows both. Every other
 * read place is a shade lighter, so the unread ones stand out.
 */
function placeItem(selected: boolean, { waiting = false, unread = false }: { waiting?: boolean; unread?: boolean } = {}) {
  return cn(
    "relative flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted pointer-coarse:min-h-11",
    waiting && "bg-amber-50 ring-1 ring-amber-300 ring-inset dark:bg-amber-950/60 dark:ring-amber-700",
    selected &&
      "bg-primary/10 hover:bg-primary/15 dark:bg-primary/15 dark:hover:bg-primary/20 before:absolute before:inset-y-1 before:left-0 before:w-[3px] before:rounded-full before:bg-primary",
    unread ? "font-semibold" : !selected && "text-foreground/80",
  );
}

/**
 * A listed place's button. While its `data-place-title` text is cut, a hover or keyboard focus
 * shows the full `title` in the app's tooltip. The tooltip mounts only then and unmounts as it
 * closes, so a long list mounts no tooltips up front.
 *
 * A pointer hover opens it like a native browser tooltip: its top-left corner sits just below and
 * right of the cursor, fixed where the cursor was when the hover delay ended (it does not follow
 * later movement). It is anchored to an invisible zero-size point there, so the pointer leaving the
 * button, pressing it, or the button losing focus closes it, and it never blocks a click on the item
 * under it. Near the bottom it opens above the cursor; near the right edge it aligns its end to the cursor.
 *
 * A keyboard focus opens it beside the item (to its end, over the conversation) rather than above
 * it, so it never covers the item above. When the item spans the chat, as in a one-column chat,
 * there is no room beside it, so it opens below.
 */
function PlaceButton({
  title,
  className,
  current,
  describedBy,
  onClick,
  children,
}: {
  title: string;
  className: string;
  current: boolean;
  describedBy?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const pending = useRef<number | undefined>(undefined);
  const spot = useRef<HTMLSpanElement>(null);
  const cursor = useRef({ x: 0, y: 0 });
  const [tip, setTip] = useState<"end" | "below" | { x: number; top: number; above: boolean; end: boolean } | null>(null);
  const forget = () => window.clearTimeout(pending.current);
  const close = () => {
    forget();
    setTip(null);
  };
  const track = (event: ReactPointerEvent) => {
    cursor.current = { x: event.clientX, y: event.clientY };
  };
  // Waits as long as the tooltip's own hover delay, so a pointer passing over the list shows nothing.
  // A pointer hover (`atCursor`) opens at the cursor's position when the delay ends.
  const want = (delay: number, atCursor = false) => {
    const row = ref.current;
    const shown = row?.querySelector("[data-place-title]");
    if (row == null || shown == null || shown.scrollWidth <= shown.clientWidth) return;
    const room = (row.closest("[data-chat]")?.getBoundingClientRect().right ?? window.innerWidth) - row.getBoundingClientRect().right;
    forget();
    pending.current = window.setTimeout(
      () => {
        if (atCursor) {
          const { x, y } = cursor.current;
          const above = window.innerHeight - y < 120;
          setTip({ x, top: above ? y - 4 : y + 14, above, end: window.innerWidth - x < 320 });
        } else {
          setTip(room >= 240 ? "end" : "below");
        }
      },
      delay,
    );
  };
  useEffect(() => forget, []);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={className}
        aria-current={current ? "page" : undefined}
        aria-describedby={describedBy}
        aria-keyshortcuts={describedBy === undefined ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
        onClick={onClick}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          track(event);
          want(200, true);
        }}
        onPointerMove={track}
        onPointerLeave={close}
        onPointerDown={close}
        onFocus={(event) => event.currentTarget.matches(":focus-visible") && want(0)}
        onBlur={close}
      >
        {children}
      </button>
      {tip !== null &&
        (typeof tip === "string" ? (
          <Tooltip anchorRef={ref} content={title} placement={tip} isOpen onOpenChange={(open) => !open && setTip(null)} />
        ) : (
          <>
            {createPortal(
              <span ref={spot} aria-hidden style={{ position: "fixed", left: tip.x, top: tip.top, width: 0, height: 0, pointerEvents: "none" }} />,
              document.body,
            )}
            <Tooltip
              anchorRef={spot}
              content={title}
              placement={tip.above ? "above" : "below"}
              alignment={tip.end ? "end" : "start"}
              isOpen
              onOpenChange={(open) => !open && setTip(null)}
            />
          </>
        ))}
    </>
  );
}

/** A listed task: its number and title, and under them the latest message of its thread. */
function TaskPlace({ chat, selected, onOpen }: { chat: TaskChat; selected: boolean; onOpen: () => void }) {
  const m = useMessages();
  const { task, thread } = chat;
  const supervisorAwaited = task.status === "in_review" && (thread === null || !awaitsAnswer(thread)) && awaitsSupervisor(task, Date.now() / 1000);
  const status = thread?.lastMessage ?? (task.status === "in_review" && !supervisorAwaited ? m.chat.inReview : "");
  return (
    <li>
      <PlaceButton
        title={`#${task.id} ${task.title}`}
        className={placeItem(selected, {
          waiting: thread !== null && awaitsAnswer(thread),
          unread: threadUnread(thread) > 0,
        })}
        current={selected}
        onClick={onOpen}
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 text-muted-foreground">{`#${task.id}`}</span>
            <span data-place-title className="min-w-0 truncate">
              {task.title}
            </span>
            {supervisorAwaited && (
              <span className="shrink-0 text-xs font-normal text-muted-foreground">
                {hasPullRequest(task) ? m.chat.awaitingMerge : m.chat.awaitingCompletion}
              </span>
            )}
          </span>
          {status !== "" && <span className="truncate text-xs font-normal text-muted-foreground">{status}</span>}
        </span>
        <PlaceMarks thread={thread} />
      </PlaceButton>
    </li>
  );
}

/** A chat list section's items, indented past their heading's label. */
const sectionItems = "flex flex-col gap-0.5 pl-5";

/**
 * The heading of a chat list section with how many it lists, which opens and folds the section.
 * Its fold button takes the row up to the buttons at its end, so a click or tap anywhere there
 * opens or folds it the way a listed place opens from anywhere on its row. Every section's heading
 * lines up, and its items sit further in than its label (`sectionItems`).
 * At its end are the unread messages of everything the section lists, only while it is folded
 * (open, each listed place shows its own), and a button that marks them all read; the `children`
 * go after them.
 */
function SectionHeading({
  label,
  count,
  unread,
  open,
  onToggle,
  children,
}: {
  label: string;
  count: number;
  unread: SectionUnread;
  open: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  const m = useMessages();
  const markRead = useMarkChatPlacesRead();
  return (
    <div className="flex min-h-7 items-stretch gap-1 px-2 pb-1 pointer-coarse:min-h-11 pointer-coarse:pb-0">
      <h3 className="flex min-w-0 flex-1 text-xs font-medium text-muted-foreground">
        <button
          type="button"
          aria-expanded={open}
          className="-mx-1 flex min-w-0 flex-1 items-center gap-1 rounded-sm px-1 text-left hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onClick={onToggle}
        >
          <CollapseChevron open={open} className="size-3" />
          {label}
          <span className="tabular-nums font-normal">{count}</span>
        </button>
      </h3>
      <span className="ml-auto flex items-center gap-1 pointer-coarse:gap-5">
        {!open && <UnreadBadge count={unread.count} />}
        {unread.count > 0 && (
          <IconButton
            variant="ghost"
            size="sm"
            label={m.chat.markSectionRead(label)}
            icon={<CheckCheck />}
            changesData
            isDisabled={markRead.isPending}
            onClick={() => markRead.mutate(unread.places)}
          />
        )}
        {children}
      </span>
    </div>
  );
}

/**
 * A group of listed tasks under a heading with their count, left out while it is empty unless
 * it is `kept`. Given `onToggle`, its heading opens and folds it. `threads` that follow no listed
 * task go first, each opening itself.
 */
function TaskGroup({
  label,
  icon,
  kept = false,
  open = true,
  onToggle,
  chats,
  threads = [],
  nameOf,
  selection,
  onSelect,
  onOpenTask,
}: {
  label: string;
  icon?: ReactNode;
  kept?: boolean;
  open?: boolean;
  onToggle?: () => void;
  chats: readonly TaskChat[];
  threads?: readonly ChatThread[];
  nameOf: (thread: ChatThread) => string;
  selection: Selection;
  onSelect: (selection: Selection) => void;
  onOpenTask: (chat: TaskChat) => void;
}) {
  const count = chats.length + threads.length;
  if (count === 0 && !kept) return null;
  return (
    <div className="flex flex-col gap-0.5 pt-2">
      {onToggle === undefined ? (
        <h3 className="flex min-h-7 items-center gap-1 px-2 pb-1 text-xs font-medium text-muted-foreground">
          {icon}
          {label}
          <span className="tabular-nums font-normal">{count}</span>
        </h3>
      ) : (
        <SectionHeading
          label={label}
          count={count}
          unread={threadsUnread([...threads, ...chats.map((chat) => chat.thread)])}
          open={open}
          onToggle={onToggle}
        />
      )}
      <Collapse open={open}>
        <ul aria-label={label} className={sectionItems}>
          {threads.map((thread) => (
            <ThreadPlace key={`thread-${thread.id}`} thread={thread} nameOf={nameOf} selection={selection} onSelect={onSelect} />
          ))}
          {chats.map((chat) => (
            <TaskPlace
              key={chat.task.id}
              chat={chat}
              selected={chat.thread !== null && selection.thread === chat.thread.id}
              onOpen={() => onOpenTask(chat)}
            />
          ))}
        </ul>
      </Collapse>
    </div>
  );
}

/**
 * The chat's places: the channels, in the order people set by dragging them (or holding one on a
 * touch screen, or Alt with an arrow key), then the tasks that need an
 * answer and the in-progress tasks a lane works on, each opening its thread, and the past chats.
 * A channel lists no threads under it: every thread follows a task, opened by the agent or by
 * opening a listed task, never by hand.
 */
export function PlaceList({
  channels,
  tasks,
  waitingAlone,
  past,
  threadsNote,
  nameOf,
  selection,
  onSelect,
  onOpenTask,
}: {
  channels: readonly ChatChannel[];
  tasks: TaskChats;
  /** Threads waiting on an answer that no task under Needs answer lists: those without a task, or whose task is finished. */
  waitingAlone: readonly ChatThread[];
  past: readonly ChatThread[];
  /** Shown in place of the task groups and past chats while the threads are not loaded: loading, or why they failed. */
  threadsNote: ReactNode;
  nameOf: (thread: ChatThread) => string;
  selection: Selection;
  onSelect: (selection: Selection) => void;
  onOpenTask: (chat: TaskChat) => void;
}) {
  const m = useMessages();
  const [adding, setAdding] = useState(false);
  const [showChannels, toggleChannels] = useSectionShown("channels");
  const [showInProgress, toggleInProgress] = useSectionShown("inProgress");
  const [showPast, togglePast] = useSectionShown("completed");
  const createChannel = useCreateChatChannel();
  const channelsUnread: SectionUnread = {
    count: channels.reduce((total, channel) => total + channel.unread, 0),
    places: channels.filter((channel) => channel.unread > 0).map((channel) => ({ channel: channel.id })),
  };
  const reorder = useReorderChatChannels();
  const reorderHint = useId();
  const [moved, setMoved] = useState("");
  const drag = useReorderDrag({
    keys: channels.map((channel) => channel.id),
    onMove: (id, to) => {
      const next = channels.filter((channel) => channel.id !== id);
      const channel = channels.find((candidate) => candidate.id === id);
      if (channel === undefined) return;
      next.splice(to, 0, channel);
      reorder.mutate(next);
      setMoved(m.chat.channelMoved(channel.name, to + 1, next.length));
    },
  });

  const place = (channel: ChatChannel) => {
    const current = channel.id === selection.channel;
    const dragged = drag.dragging === channel.id;
    return (
      <li
        key={channel.id}
        {...drag.rowProps(channel.id)}
        className={cn(
          "relative rounded-md",
          dragged && "z-10 cursor-grabbing bg-background shadow-lg ring-1 ring-border",
          // The line alone shows over the dragged row where it passes the place it would land.
          "data-[drop=before]:before:absolute data-[drop=before]:before:z-20 data-[drop=before]:before:inset-x-1 data-[drop=before]:before:-top-0.5 data-[drop=before]:before:h-0.5 data-[drop=before]:before:rounded-full data-[drop=before]:before:bg-primary",
          "data-[drop=after]:after:absolute data-[drop=after]:after:z-20 data-[drop=after]:after:inset-x-1 data-[drop=after]:after:-bottom-0.5 data-[drop=after]:after:h-0.5 data-[drop=after]:after:rounded-full data-[drop=after]:after:bg-primary",
        )}
        style={dragged ? { transform: `translateY(${drag.offset}px)` } : undefined}
      >
        <div {...drag.handleProps(channel.id)} className="select-none [-webkit-touch-callout:none]">
          <PlaceButton
            title={`#${channel.name}`}
            className={placeItem(current && selection.thread === null, { unread: channel.unread > 0 })}
            current={current && selection.thread === null}
            describedBy={channels.length > 1 ? reorderHint : undefined}
            onClick={() => onSelect({ channel: channel.id, thread: null })}
          >
            <span data-place-title className="min-w-0 truncate">
              <span className="text-muted-foreground">#</span>
              {channel.name}
            </span>
            {!channel.push && <BellOff aria-label={m.chat.notificationsOff} className="size-3 shrink-0 text-muted-foreground" />}
            <span className="ml-auto flex shrink-0 items-center gap-1">
              <UnreadBadge count={channel.unread} />
            </span>
          </PlaceButton>
        </div>
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-0.5 p-2">
      <SectionHeading
        label={m.chat.channels}
        count={channels.length}
        unread={channelsUnread}
        open={showChannels}
        onToggle={toggleChannels}
      >
        <IconButton
          variant="ghost"
          size="sm"
          label={m.chat.newChannel}
          icon={<Plus />}
          onClick={() => {
            // A new channel's name is asked for in the section, so a folded one opens.
            if (!showChannels) toggleChannels();
            setAdding(!adding || !showChannels);
          }}
        />
      </SectionHeading>
      <Collapse open={showChannels} className="flex flex-col gap-0.5">
        {adding && (
          <NameForm
            label={m.chat.channelName}
            submitLabel={m.chat.add}
            pending={createChannel.isPending}
            error={createChannel.error?.message ?? null}
            onCancel={() => setAdding(false)}
            onSubmit={(name) =>
              createChannel.mutate(name, {
                onSuccess: (channel) => {
                  setAdding(false);
                  onSelect({ channel: channel.id, thread: null });
                },
              })
            }
          />
        )}
        <ul ref={drag.listRef} aria-label={m.chat.channels} className={sectionItems}>
          {channels.map(place)}
        </ul>
      </Collapse>
      <span id={reorderHint} className="sr-only">
        {m.chat.reorderChannelsHint}
      </span>
      <span className="sr-only" aria-live="polite">
        {moved}
      </span>
      {threadsNote ?? (
        <>
          <TaskGroup
            label={m.chat.needsAnswer}
            icon={<Flag aria-hidden className="size-3 text-warning" />}
            chats={tasks.needsAnswer}
            threads={waitingAlone}
            nameOf={nameOf}
            selection={selection}
            onSelect={onSelect}
            onOpenTask={onOpenTask}
          />
          <TaskGroup
            label={m.chat.inProgress}
            kept
            open={showInProgress}
            onToggle={toggleInProgress}
            chats={tasks.inProgress}
            nameOf={nameOf}
            selection={selection}
            onSelect={onSelect}
            onOpenTask={onOpenTask}
          />
          <PastChats
            threads={past}
            open={showPast}
            onToggle={togglePast}
            nameOf={nameOf}
            selection={selection}
            onSelect={onSelect}
          />
        </>
      )}
    </div>
  );
}

/**
 * The threads whose conversation is over, latest first, in a section its heading opens and
 * folds. The open section lists the latest few and lists more each time it is scrolled to its
 * end; picking a thread shows it.
 */
function PastChats({
  threads,
  open,
  onToggle,
  nameOf,
  selection,
  onSelect,
}: {
  threads: readonly ChatThread[];
  open: boolean;
  onToggle: () => void;
  nameOf: (thread: ChatThread) => string;
  selection: Selection;
  onSelect: (selection: Selection) => void;
}) {
  const m = useMessages();
  const [limit, setLimit] = useState(recentPast);
  const end = useRef<HTMLDivElement>(null);
  const listed = threads.slice(0, limit);
  const hidden = threads.length - listed.length;
  // Watched again after each page, so an end still in view lists the next one too.
  useEffect(() => {
    const element = end.current;
    if (element === null) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setLimit((shown) => shown + morePast);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, limit, hidden]);
  return (
    <div className="flex flex-col gap-0.5 pt-2">
      <SectionHeading
        label={m.chat.completed}
        count={threads.length}
        unread={threadsUnread(threads)}
        open={open}
        onToggle={() => {
          // Opening again starts with the latest few; folding keeps the list it slides away.
          if (!open) setLimit(recentPast);
          onToggle();
        }}
      />
      <Collapse open={open} className="flex flex-col gap-0.5">
        {threads.length === 0 ? (
          <p className="pl-7 pr-2 text-xs text-muted-foreground">{m.chat.noCompleted}</p>
        ) : (
          <ul aria-label={m.chat.completed} className={sectionItems}>
            {listed.map((thread) => (
              <ThreadPlace key={thread.id} thread={thread} nameOf={nameOf} selection={selection} onSelect={onSelect} />
            ))}
          </ul>
        )}
        {open && hidden > 0 && <div ref={end} aria-hidden className="h-px" />}
      </Collapse>
    </div>
  );
}

/** A listed thread: its name and latest message, then its status and what it waits on. */
function ThreadPlace({
  thread,
  nameOf,
  selection,
  onSelect,
}: {
  thread: ChatThread;
  nameOf: (thread: ChatThread) => string;
  selection: Selection;
  onSelect: (selection: Selection) => void;
}) {
  const selected = selection.thread === thread.id;
  return (
    <li>
      <PlaceButton
        title={nameOf(thread)}
        className={placeItem(selected, { waiting: awaitsAnswer(thread), unread: threadUnread(thread) > 0 })}
        current={selected}
        onClick={() => onSelect({ channel: thread.channelId, thread: thread.id })}
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span data-place-title className="min-w-0 truncate">
            {nameOf(thread)}
          </span>
          {thread.lastMessage !== null && (
            <span className="truncate text-xs font-normal text-muted-foreground">{thread.lastMessage}</span>
          )}
        </span>
        <ThreadStatusBadge status={thread.status} />
        <PlaceMarks thread={thread} />
      </PlaceButton>
    </li>
  );
}

/**
 * The threads archived: closed ones, those of finished tasks, those that follow no task (opened by
 * hand before threads followed tasks, or unlinked from theirs), and the open ones of unfinished
 * tasks that `listed` does not list under Opened (planned, paused, or in progress without a lane),
 * so they never vanish; the latest active first. A thread waiting on an answer is never archived:
 * Needs answer lists it.
 */
export function pastThreads(threads: readonly ChatThread[], listed: TaskChats): ChatThread[] {
  const listedIds = new Set([...listed.needsAnswer, ...listed.inProgress].map((chat) => chat.thread?.id));
  const activity = (thread: ChatThread) => thread.lastMessageAt ?? thread.closedAt ?? thread.createdAt;
  return threads
    .filter((thread) => !awaitsAnswer(thread) && (thread.status !== "open" || !listedIds.has(thread.id)))
    .sort((a, b) => activity(b) - activity(a) || b.id - a.id);
}
