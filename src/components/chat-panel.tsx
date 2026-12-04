import {
  createContext,
  memo,
  Suspense,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  AtSign,
  Bell,
  BellOff,
  CheckCheck,
  Download,
  Flag,
  Lock,
  MessageCircle,
  Paperclip,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  SendHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Badge } from "@astryxdesign/core/Badge";
import { Carousel } from "@astryxdesign/core/Carousel";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { useLightbox } from "@astryxdesign/core/Lightbox";
import { Thumbnail } from "@astryxdesign/core/Thumbnail";
import { Token } from "@astryxdesign/core/Token";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  ChatComposerInput,
  ChatDictationButton,
  ChatMessage as Message,
  ChatMessageBubble,
  ChatMessageList,
  ChatMessageMetadata,
  ChatSystemMessage,
  type ChatComposerInputHandle,
  type ChatComposerTrigger,
  type ChatMessageStatus,
} from "@astryxdesign/core/Chat";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button, IconButton } from "@/components/button";
import { Collapse, CollapseChevron } from "@/components/collapse";
import { detailsSheet } from "@/components/details-sheet";
import { isMarkdown, MarkdownAttachmentViewer } from "@/components/markdown-viewer";
import { settingsShown } from "@/components/settings-dialog";
import { ResizeHandle } from "@/components/resize-handle";
import { useReorderDrag } from "@/components/use-reorder-drag";
import { loadMarkdown, Markdown, StatusBadge } from "@/components/task-common";
import { PlainTaskText } from "@/components/task-links";
import { TypingDots } from "@/components/typing-dots";
import doriAvatar from "@/web/dori-avatar.png";
import {
  events,
  type ChatAgent,
  type ChatAttachment,
  type ChatChannel,
  type ChatChannelId,
  type ChatMessage,
  type ChatPlace,
  type ChatSearchHit,
  type ChatThread,
  type ChatThreadId,
  type ChatThreadStatus,
  type Task,
  type TaskId,
  type Timestamp,
} from "@/lib/bindings";
import {
  chatOutbox,
  discardChatMessage,
  queueChatMessage,
  retryChatMessage,
  samePlace,
  subscribeChatOutbox,
  type OutboxMessage,
} from "@/lib/chat-outbox";
import { errorMessage } from "@/lib/error-messages";
import { randomId } from "@/lib/random-id";
import {
  chatMessages,
  listTasks,
  queryKeys,
  uploadChatAttachment,
  useChat,
  useChatAttachmentUrls,
  useChatChannels,
  useChatThreads,
  useChooseChatAction,
  useCreateChatChannel,
  useCreateChatThread,
  useDeleteChatChannel,
  useDeleteChatMessage,
  useMarkChatPlacesRead,
  useMarkChatRead,
  showChatRead,
  useReorderChatChannels,
  useSearchChat,
  useTasks,
  useUpdateChatChannel,
  useUpdateChatThread,
} from "@/lib/queries";
import { awaitsAnswer, awaitsSupervisor, hasPullRequest, taskChats, waitingThreads, type TaskChat, type TaskChats } from "@/lib/task-chats";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { plainMarkdown } from "@/lib/markdown-text";
import { formatFull, formatMessageTime } from "@/lib/timeline";
import { en, type Messages } from "@/locales/en";
import { cn } from "@/lib/utils";
import { useCloseOnBack } from "@/lib/close-on-back";
import { useNarrow } from "@/lib/narrow";
import { bringToFront } from "@/lib/front-panel";
import { useVoiceInput } from "@/lib/voice";
import { showChat } from "@/web/activity";
import { apiRequest } from "@/web/session";

/** The channel and thread the chat shows, kept across starts. */
type Selection = { channel: ChatChannelId; thread: ChatThreadId | null };

/** Where the chat opens from outside: a channel or thread, or a channel with a finished task mentioned. */
export type ChatOpening = Selection | { mention: TaskId; channel: ChatChannelId } | { list: true };

/**
 * Opens the chat on `channel` with a finished task's number started in its composer, as the task's
 * thread in the chat does. Null where the app provides no chat.
 */
export const MentionInChannel = createContext<((id: TaskId, channel: ChatChannelId) => void) | null>(null);

const selectionKey = "toodo-chat-place";

/** The channel every chat has. */
const firstChannel: ChatChannelId = 1;

/**
 * The chat list's sections that their heading opens and folds: the key that keeps in this browser
 * whether each is open, and whether it is open by default. Only a state other than the default is kept.
 */
const sections = {
  channels: { key: "toodo-chat-channels-shown", shown: true },
  inProgress: { key: "toodo-chat-in-progress-shown", shown: true },
  completed: { key: "toodo-chat-completed-shown", shown: false },
} as const;

type Section = keyof typeof sections;

/** How many past chats the open Archived section lists at first, and how many more each scroll to its end adds. */
const recentPast = 5;
const morePast = 20;

/** Whether a section of the chat list is open, and the toggle that opens or folds it and keeps that. */
function useSectionShown(section: Section): [boolean, () => void] {
  const { key, shown: byDefault } = sections[section];
  const [shown, setShown] = useState(() => {
    const stored = localStorage.getItem(key);
    return stored === null ? byDefault : stored === "true";
  });
  const toggle = () => {
    if (!shown === byDefault) localStorage.removeItem(key);
    else localStorage.setItem(key, String(!shown));
    setShown(!shown);
  };
  return [shown, toggle];
}

function storedSelection(): Selection {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(selectionKey) ?? "null");
    if (typeof stored === "object" && stored !== null && "channel" in stored && typeof stored.channel === "number") {
      const thread = "thread" in stored && typeof stored.thread === "number" ? stored.thread : null;
      return { channel: stored.channel, thread };
    }
  } catch {
    // An unreadable value starts over at the first channel.
  }
  return { channel: firstChannel, thread: null };
}

/** The key that keeps in this browser what was typed in a place's composer and not yet sent. */
function draftKey(place: ChatPlace): string {
  return `toodo-chat-draft:${JSON.stringify(place)}`;
}

function placeOf(selection: Selection): ChatPlace {
  return selection.thread === null ? { channel: selection.channel } : { thread: selection.thread };
}

/** How a task is named in the chat: its number and title. */
export function taskName(task: Pick<Task, "id" | "title">): string {
  return `#${task.id} ${task.title}`;
}

/**
 * How the chat names a thread: a task's thread by its task, whatever title the agent gave it
 * (which may carry the agent's own names, such as a lane key), and any other by its title.
 */
export function threadName(thread: Pick<ChatThread, "title" | "taskId">, tasks: readonly Task[]): string {
  const task = thread.taskId === null ? undefined : tasks.find((candidate) => candidate.id === thread.taskId);
  return task === undefined ? thread.title : taskName(task);
}

/** The unread messages of a thread. */
function threadUnread(thread: ChatThread | null): number {
  return thread === null ? 0 : thread.unread;
}

/** The unread messages a chat list section lists and the places they are in. */
type SectionUnread = { count: number; places: readonly ChatPlace[] };

/** The unread messages of `threads` and the threads they are in. */
function threadsUnread(threads: readonly (ChatThread | null)[]): SectionUnread {
  const unread = threads.filter((thread): thread is ChatThread => threadUnread(thread) > 0);
  return {
    count: unread.reduce((total, thread) => total + thread.unread, 0),
    places: unread.map((thread) => ({ thread: thread.id })),
  };
}

/**
 * The unread messages the chat lists, which the floating button shows: every channel's, and
 * those of the threads of the tasks it lists. Reading each listed place clears its share.
 */
export function totalUnread(channels: readonly ChatChannel[], tasks: TaskChats): number {
  const threads = [...tasks.needsAnswer, ...tasks.inProgress].map((chat) => threadUnread(chat.thread));
  return [...channels.map((channel) => channel.unread), ...threads].reduce((total, count) => total + count, 0);
}

/**
 * The receipt a person's message shows: sent until the agent acknowledges it (read), and a note
 * while it waits too long. Received by the agent but not yet read stays sent, as in other
 * messengers.
 */
export function receipt(message: ChatMessage, m: Messages = en): { status: ChatMessageStatus; note: string | null } {
  const status: ChatMessageStatus = message.ackedAt !== null ? "read" : "sent";
  return { status, note: message.overdue ? m.chat.waitingForAnswer : null };
}

function Time({ at }: { at: Timestamp }) {
  const { locale } = useI18n();
  return (
    <time dateTime={new Date(at * 1000).toISOString()} title={formatFull(at, locale)}>
      {formatMessageTime(at, locale)}
    </time>
  );
}

/**
 * What a message the outbox holds says under it once sending it failed: that it waits for the
 * server, or why the server refused it, with a retry, and for a refused one a way to drop it.
 */
function OutboxNote({ message, refresh }: { message: OutboxMessage; refresh: () => Promise<unknown> }) {
  const m = useMessages();
  return (
    <span className="flex flex-wrap items-center gap-1">
      <span>{message.refused ?? m.chat.outboxWaiting}</span>
      <Button
        variant="ghost"
        size="sm"
        label={m.common.retry}
        changesData
        onClick={() => void retryChatMessage(message.clientId, refresh)}
      />
      {message.refused !== null && (
        <Button variant="ghost" size="sm" label={m.chat.discard} onClick={() => discardChatMessage(message.clientId)} />
      )}
    </span>
  );
}

/** The images the server sends inline, which the chat shows in place. */
const inlineImages = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Saves an attachment, fetched signed in, under its name. */
async function download(attachment: ChatAttachment) {
  const blob = await (await apiRequest(`/api/chat/attachments/${attachment.id}`)).blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = attachment.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function downloadLogged(attachment: ChatAttachment) {
  void download(attachment).catch((error: unknown) => console.error("toodo: download failed", error));
}

function isImage(attachment: ChatAttachment): boolean {
  return inlineImages.includes(attachment.contentType);
}

/**
 * Whether a message with images was sent without text: the server then gives it the names of its
 * files as its body, which the images already show.
 */
function photosAlone(message: ChatMessage): boolean {
  return message.attachments.some(isImage) && message.body === message.attachments.map((file) => file.name).join(", ");
}

/** What the viewer shows under a photo: its name and a download of the file. */
function PhotoCaption({ photo }: { photo: ChatAttachment }) {
  const m = useMessages();
  return (
    <span className="flex flex-wrap items-baseline gap-x-3">
      <span className="min-w-0 break-all">{photo.name}</span>
      <button type="button" className="underline underline-offset-2" onClick={() => downloadLogged(photo)}>
        {m.chat.downloadPhoto(formatSize(photo.size))}
      </button>
    </span>
  );
}

/**
 * A message's images in a row that scrolls sideways. Each opens in a viewer that pages through
 * the message's images.
 */
function Photos({ photos }: { photos: readonly ChatAttachment[] }) {
  const m = useMessages();
  const urls = useChatAttachmentUrls(photos.map((photo) => photo.id));
  const viewer = useLightbox({
    media: photos.map((photo, index) => ({
      src: urls[index].data ?? "",
      alt: photo.name,
      caption: <PhotoCaption photo={photo} />,
    })),
  });
  return (
    <>
      <Carousel aria-label={m.chat.photos} gap={1}>
        {photos.map((photo, index) => {
          const url = urls[index];
          return url.data === undefined ? (
            <Thumbnail key={photo.id} label={photo.name} isLoading={url.isPending} />
          ) : (
            <img
              key={photo.id}
              src={url.data}
              alt={photo.name}
              className="block h-40 max-w-60 shrink-0 cursor-zoom-in rounded-md object-cover"
              {...viewer.getTriggerProps(index)}
            />
          );
        })}
      </Carousel>
      {viewer.element}
    </>
  );
}

/**
 * The files of a message other than its images, as buttons that download them. A Markdown file
 * opens in the viewer instead, with a download button of its own beside it.
 */
function Files({ files }: { files: readonly ChatAttachment[] }) {
  const m = useMessages();
  const [viewing, setViewing] = useState<ChatAttachment | null>(null);
  if (files.length === 0) return null;
  return (
    <>
      <ul aria-label={m.chat.attachments} className="mt-1.5 flex flex-col gap-1.5">
        {files.map((attachment) => {
          const markdown = isMarkdown(attachment);
          return (
            <li key={attachment.id} className="flex items-center gap-1">
              <button
                type="button"
                className="flex min-w-0 items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-left text-sm hover:bg-muted"
                onClick={() => (markdown ? setViewing(attachment) : downloadLogged(attachment))}
              >
                <Paperclip aria-hidden className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate">{attachment.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{formatSize(attachment.size)}</span>
              </button>
              {markdown && (
                <IconButton
                  variant="ghost"
                  size="sm"
                  label={m.chat.downloadFile(attachment.name)}
                  icon={<Download />}
                  onClick={() => downloadLogged(attachment)}
                />
              )}
            </li>
          );
        })}
      </ul>
      {viewing !== null && <MarkdownAttachmentViewer file={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}

/**
 * A message's bubbles: its content and other files in one, then its images in a bubble of their
 * own, with the message's metadata under the last.
 */
function Bubbles({
  content,
  attachments,
  metadata,
  firstRef,
}: {
  content: ReactNode;
  attachments: readonly ChatAttachment[];
  metadata: ReactNode;
  /** The first bubble's element. */
  firstRef?: Ref<HTMLDivElement>;
}) {
  const photos = attachments.filter(isImage);
  const files = attachments.filter((attachment) => !isImage(attachment));
  const text = (
    <>
      {content}
      <Files files={files} />
    </>
  );
  if (photos.length === 0)
    return (
      <ChatMessageBubble ref={firstRef} metadata={metadata}>
        {text}
      </ChatMessageBubble>
    );
  const hasText = content !== null || files.length > 0;
  return (
    <>
      {hasText && (
        <ChatMessageBubble ref={firstRef} group="first">
          {text}
        </ChatMessageBubble>
      )}
      <ChatMessageBubble ref={hasText ? undefined : firstRef} group={hasText ? "last" : undefined} metadata={metadata}>
        <Photos photos={photos} />
      </ChatMessageBubble>
    </>
  );
}

/** The choices the agent offers under its message; one may be chosen, which closes the others. */
function Actions({ message }: { message: ChatMessage }) {
  const m = useMessages();
  const choose = useChooseChatAction();
  if (message.actions.length === 0) return null;
  const chosen = message.chosen?.key ?? null;
  return (
    <div className="mt-2 flex flex-col gap-1">
      <div role="group" aria-label={m.chat.choices} className="flex flex-wrap gap-1.5 pointer-coarse:gap-2">
        {message.actions.map((action) => (
          <Button
            key={action.key}
            size="sm"
            label={action.label}
            // Labels wrap rather than cut, so every choice reads in full before it is made; the chosen one stays at full strength.
            className={cn(
              "h-auto min-h-6 py-1 text-left break-words-keep pointer-coarse:min-h-11 [&_*]:whitespace-normal",
              chosen === action.key && "opacity-100",
            )}
            variant={
              chosen === action.key
                ? "primary"
                : chosen !== null
                  ? "ghost"
                  : action.style === "primary"
                    ? "primary"
                    : action.style === "danger"
                      ? "destructive"
                      : "secondary"
            }
            aria-pressed={chosen === action.key}
            isDisabled={chosen !== null || choose.isPending}
            isLoading={choose.isPending && choose.variables?.key === action.key}
            changesData
            onClick={() => choose.mutate({ messageId: message.id, key: action.key, clientId: randomId() })}
          />
        ))}
      </div>
      {choose.isError && (
        <p role="alert" className="text-xs break-words-keep text-destructive">
          {m.chat.chooseFailed(choose.error.message)}
        </p>
      )}
    </div>
  );
}

const defaultAgent: ChatAgent = { name: "Dori", avatarUrl: null };

function AgentAvatar({ agent }: { agent: ChatAgent }) {
  return <Avatar size="md" name={agent.name} src={agent.avatarUrl ?? doriAvatar} tooltip={false} />;
}

/**
 * The agent writing a reply: bouncing dots in a bubble beside its avatar.
 */
function TypingMessage({ agent, bubbleRef }: { agent: ChatAgent; bubbleRef: Ref<HTMLDivElement> }) {
  const m = useMessages();
  return (
    <Message sender="assistant" avatar={<AgentAvatar agent={agent} />}>
      <ChatMessageBubble ref={bubbleRef} metadata={<ChatMessageMetadata footer={m.chat.typing} />}>
        <span role="status" aria-label={m.chat.agentWriting(agent.name)} className="flex h-5 items-center gap-1">
          <TypingDots className="size-1.5" />
        </span>
      </ChatMessageBubble>
    </Message>
  );
}

/**
 * One message. It is memoized, so a render of the conversation that changes nothing of this message,
 * such as a keystroke in the draft or a new message after it, does not render it, nor parse its Markdown, again.
 * `growReply` is given to the reply alone, so the other messages' props stay the same.
 */
const ConversationMessage = memo(function ConversationMessage({
  message,
  agent,
  growReply,
  onShowTask,
  onDelete,
}: {
  message: ChatMessage;
  agent: ChatAgent;
  growReply?: Ref<HTMLDivElement>;
  onShowTask?: (id: TaskId) => void;
  /** Asks before deleting the person's own message. */
  onDelete: (message: ChatMessage) => void;
}) {
  const m = useMessages();
  switch (message.author) {
    case "system":
      return (
        <ChatSystemMessage>
          {/* One item in Astryx's flex box, so a task link wraps with its sentence. */}
          <span className="text-center break-words-keep">
            <PlainTaskText text={message.body} onShowTask={onShowTask} />
          </span>
        </ChatSystemMessage>
      );
    case "agent":
      return (
        <Message sender="assistant" avatar={<AgentAvatar agent={agent} />}>
          <Bubbles
            content={
              (message.body === "" || photosAlone(message)) && message.actions.length === 0 ? null : (
                <>
                  {!photosAlone(message) && (
                    <Suspense fallback={<span className="whitespace-pre-wrap break-words-keep">{message.body}</span>}>
                      <Markdown source={message.body} className="text-inherit" onShowTask={onShowTask} />
                    </Suspense>
                  )}
                  <Actions message={message} />
                </>
              )
            }
            attachments={message.attachments}
            metadata={<ChatMessageMetadata timestamp={<Time at={message.at} />} />}
            firstRef={growReply}
          />
        </Message>
      );
    case "user": {
      const { status, note } = receipt(message, m);
      const metadata = (
        <ChatMessageMetadata
          timestamp={<Time at={message.at} />}
          status={status}
          footer={note === null ? undefined : <span className={cn(message.overdue && "text-warning")}>{note}</span>}
        />
      );
      return (
        <Message sender="user" className="group/message">
          <Bubbles
            content={
              message.choiceOf !== null ? (
                <span className="whitespace-pre-wrap break-words-keep">
                  {fill(m.chat.chose, { choice: <strong>{message.body}</strong> })}
                </span>
              ) : message.body === "" || photosAlone(message) ? null : (
                <span className="whitespace-pre-wrap break-words-keep [&_button]:text-inherit">
                  <PlainTaskText text={message.body} onShowTask={onShowTask} />
                </span>
              )
            }
            attachments={message.attachments}
            metadata={
              // A message that records a choice stays, as the agent's message shows it chosen.
              message.choiceOf !== null ? (
                metadata
              ) : (
                <span className="flex items-center justify-end gap-1">
                  <IconButton
                    variant="ghost"
                    size="sm"
                    label={m.chat.deleteMessage}
                    icon={<Trash2 />}
                    changesData
                    // Shown while the pointer is on the message or the focus in it, and always on a touch screen.
                    className="opacity-0 transition-opacity group-focus-within/message:opacity-100 group-hover/message:opacity-100 [@media(hover:none)]:opacity-100"
                    onClick={() => onDelete(message)}
                  />
                  {metadata}
                </span>
              )
            }
          />
        </Message>
      );
    }
  }
});

/**
 * The messages, the `reply` among them taking the typing dots' place: `growReply` gets its first bubble.
 * With `onShowTask`, the task numbers in their text link to their tasks. `onDelete` asks before deleting
 * one of the person's own messages.
 */
function Messages({
  agent,
  messages,
  reply,
  growReply,
  onShowTask,
  onDelete,
}: {
  agent: ChatAgent;
  messages: readonly ChatMessage[];
  reply: number | null;
  growReply: Ref<HTMLDivElement>;
  onShowTask?: (id: TaskId) => void;
  onDelete: (message: ChatMessage) => void;
}) {
  return messages.map((message) => (
    <ConversationMessage
      key={message.id}
      message={message}
      agent={agent}
      growReply={message.id === reply ? growReply : undefined}
      onShowTask={onShowTask}
      onDelete={onDelete}
    />
  ));
}

/**
 * Whether a key press comes from a modal open over the chat, such as the photo viewer. Its Escape
 * closes that modal alone, which Astryx handles on the document after the chat's handlers.
 */
function inModal(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("dialog[open]") !== null;
}

/** Whether typing goes through a touch keyboard, where Enter starts a new line and only the send button sends. */
function hasTouchKeyboard(): boolean {
  return window.matchMedia?.("(pointer: coarse)").matches ?? false;
}

/** How many tasks the composer's `#` menu lists at most. */
const suggestedTaskCount = 10;

/**
 * The tasks the composer's `#` menu suggests for `query`, the text after the `#`, newest first:
 * for digits, those whose number starts with them, that number itself first; otherwise those
 * whose title holds the text, so a bare `#` lists the latest tasks.
 */
export function suggestedTasks(tasks: readonly Task[], query: string): Task[] {
  const newestFirst = [...tasks].sort((a, b) => b.id - a.id);
  if (/^\d+$/.test(query)) {
    const matching = newestFirst.filter((task) => String(task.id).startsWith(query));
    const exact = matching.filter((task) => String(task.id) === query);
    return [...exact, ...matching.filter((task) => String(task.id) !== query)].slice(0, suggestedTaskCount);
  }
  const text = query.toLocaleLowerCase();
  return newestFirst.filter((task) => task.title.toLocaleLowerCase().includes(text)).slice(0, suggestedTaskCount);
}

/**
 * The composer's `#` menu, which completes a task's number from the tasks `loaded` returns, or
 * from the server for a whole number that is not loaded, such as a task finished long ago.
 */
function taskTrigger(loaded: () => readonly Task[], words: Messages["chat"]): ChatComposerTrigger {
  // The tasks the menu lists, by item ID, with the tasks their status is judged against.
  const listed = new Map<string, { task: Task; byId: ReadonlyMap<TaskId, Task> }>();
  const items = (query: string, tasks: readonly Task[]) => {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    listed.clear();
    return suggestedTasks(tasks, query).map((task) => {
      listed.set(String(task.id), { task, byId });
      return { id: String(task.id), label: taskName(task) };
    });
  };
  return {
    character: "#",
    menuLabel: words.taskMenu,
    emptySearchText: words.noMatchingTasks,
    searchSource: {
      bootstrap: () => items("", loaded()),
      search: async (query) => {
        const known = loaded();
        if (!/^[1-9]\d*$/.test(query) || known.some((task) => String(task.id) === query)) return items(query, known);
        // While the server is unreachable the menu still suggests from the loaded tasks.
        const found = await listTasks({ ids: [Number(query)] }).catch(() => []);
        return items(query, [...known, ...found]);
      },
    },
    renderItem: (item) => {
      const entry = listed.get(item.id);
      if (entry === undefined) return item.label;
      return (
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 tabular-nums text-muted-foreground">#{entry.task.id}</span>
          <span className="min-w-0 flex-1 truncate">{entry.task.title}</span>
          <StatusBadge task={entry.task} byId={entry.byId} />
        </span>
      );
    },
    onSelect: (item) => `#${item.id} `,
  };
}

/**
 * Opens the composer's `#` menu just above `composer`, the whole input box, at its width, wherever
 * the `#` is typed. Astryx anchors the menu to a span it adds to the page at the caret; this moves
 * that span into the box to cover it, and `index.css` sizes the menu to it.
 */
function useTriggerMenuAboveComposer(composer: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const observer = new MutationObserver((records) => {
      const box = composer.current;
      // Only the conversation being typed in, when a channel and a thread show at once.
      if (box === null || !box.contains(document.activeElement)) return;
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement) || !node.hasAttribute("data-astryx-trigger-anchor")) continue;
          // The box's border box, which its 1px border puts 1px outside its padding box.
          Object.assign(node.style, { left: "", top: "", width: "", height: "", position: "absolute", inset: "-1px" });
          box.append(node);
        }
      }
    });
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
  }, [composer]);
}

/** A file picked for the next message: uploading, uploaded, or failed, with the digest of its bytes. */
type Upload = { key: string; file: File; digest: string; preview: string | null; attachment: ChatAttachment | null; error: string | null };

/**
 * The digest of a file's bytes, which tells the same image pasted again from a different one: their SHA-256, or
 * on a page that is not a secure context (a server reached over plain HTTP), which has no `crypto.subtle`, their
 * size with their 32-bit FNV-1a hash.
 */
async function fileDigest(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (crypto.subtle === undefined) {
    let fnv = 0x811c9dc5;
    for (const byte of bytes) fnv = Math.imul(fnv ^ byte, 0x01000193);
    return `${bytes.length}:${(fnv >>> 0).toString(16)}`;
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A pasted file under a name that tells it apart: browsers name a copied screenshot `image.png` (or leave
 * it blank), so every paste would look the same in the message; those take the time they were pasted.
 */
function namedPaste(file: File, at: Date): File {
  if (file.name !== "" && !/^image\.\w+$/i.test(file.name)) return file;
  const extension = file.type.startsWith("image/") ? `.${file.type.slice("image/".length).replace("jpeg", "jpg")}` : "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
  return new File([file], `Pasted ${date} ${time}${extension}`, { type: file.type, lastModified: file.lastModified });
}

/** Whether the agent is writing in `place`: the chat's answer, then its chat-typing events
 * for that place. */
function useTyping(place: ChatPlace, initial: Timestamp | null | undefined): boolean {
  const [until, setUntil] = useState<Timestamp | null>(null);
  useEffect(() => setUntil(initial ?? null), [initial]);
  useEffect(() => {
    const listening = events.chatTyping.listen((event) => {
      if (samePlace(event.payload.place, place)) setUntil(event.payload.until);
    });
    return () => void listening.then((unlisten) => unlisten());
  }, []);
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (until === null) return;
    const wait = until * 1000 - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(() => setNow(Date.now() / 1000), wait);
    return () => clearTimeout(timer);
  }, [until]);
  return until !== null && until > Math.max(now, Date.now() / 1000);
}

type Size = { width: number; height: number };

const size = (element: HTMLElement): Size => ({ width: element.offsetWidth, height: element.offsetHeight });

/** How long the typing dots wait, once the agent stops writing, for its reply to load and take their place. */
const REPLY_WAIT_MS = 4000;
/** How long the dots' bubble takes to grow into the reply. */
const GROW_MS = 260;

/**
 * The typing dots and the reply they turn into. The server stops the agent's typing as the agent posts, a
 * moment before the reply loads, so the dots stay until the next agent message comes, or for REPLY_WAIT_MS
 * when the agent stopped without writing. That message is the reply, shown in the dots' place. Typing still
 * on when the reply came belongs to it, so the dots come back only once typing stops and starts again.
 */
function useTypingReply(typing: boolean, newestAgent: number | undefined) {
  const [dots, setDots] = useState<{ before: number | undefined; stopped: boolean } | null>(null);
  const [reply, setReply] = useState<{ id: number; typing: boolean } | null>(null);
  if (dots !== null && newestAgent !== undefined && newestAgent !== dots.before) {
    setDots(null);
    setReply({ id: newestAgent, typing });
  } else if (reply?.typing && !typing) {
    setReply({ ...reply, typing: false });
  } else if (dots === null ? typing && !reply?.typing : dots.stopped === typing) {
    setDots({ before: dots?.before ?? newestAgent, stopped: !typing });
  }
  useEffect(() => {
    if (!dots?.stopped) return;
    const timer = setTimeout(() => setDots(null), REPLY_WAIT_MS);
    return () => clearTimeout(timer);
  }, [dots?.stopped]);
  return { dots: dots !== null, reply: reply?.id ?? null };
}

/**
 * Grows `bubble` in place out of a bubble of `from`'s size, the typing dots' bubble it replaces. Its content
 * keeps its full width all along, so its lines do not rewrap, and fades in as the bubble grows around it;
 * `follow` keeps the conversation at the bottom meanwhile. Its width and height grow by the same length at
 * every moment, the side with less to grow stopping once it has its size, so a tall reply on a phone does not
 * grow taller faster than it grows wide, nor a wide one on a desktop wider faster than tall. Sizes are layout
 * sizes, which the chat's opening zoom does not scale.
 */
function grow(bubble: HTMLElement, from: Size, follow: () => void) {
  // jsdom has no Web Animations.
  if (typeof bubble.animate !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const to = size(bubble);
  const content = [...bubble.children].filter((child) => child instanceof HTMLElement);
  for (const child of content) child.style.width = `${child.offsetWidth}px`;
  bubble.style.overflow = "hidden";
  const distance = (side: keyof Size) => Math.abs(to[side] - from[side]);
  const farthest = Math.max(distance("width"), distance("height"));
  // The easing applies to the progress the keyframe offsets divide, so both sides follow one curve of length.
  const growing = (["width", "height"] as const)
    .filter((side) => distance(side) >= 1)
    .map((side) =>
      bubble.animate(
        [
          { [side]: `${from[side]}px`, offset: 0 },
          { [side]: `${to[side]}px`, offset: distance(side) / farthest },
          { [side]: `${to[side]}px`, offset: 1 },
        ],
        { duration: GROW_MS, easing: "cubic-bezier(0.2, 0, 0, 1)" },
      ),
    );
  for (const child of content) {
    child.animate([{ opacity: 0 }, { opacity: 0, offset: 0.25 }, { opacity: 1 }], { duration: GROW_MS, easing: "ease-out" });
  }
  let frame = requestAnimationFrame(function step() {
    follow();
    frame = requestAnimationFrame(step);
  });
  const done = () => {
    cancelAnimationFrame(frame);
    bubble.style.overflow = "";
    for (const child of content) child.style.width = "";
    follow();
  };
  const [first] = growing;
  if (first === undefined) return done();
  first.onfinish = done;
  first.oncancel = done;
}

/**
 * The button that follows a finished task up in a channel: straight to the only channel, or, with
 * several, through a menu of them.
 */
function MentionButton({ onMention }: { onMention: (channel: ChatChannelId) => void }) {
  const m = useMessages();
  const channels = useChatChannels().data ?? [];
  const button = { variant: "secondary", size: "sm", label: m.chat.mentionInChannel, icon: <AtSign /> } as const;
  if (channels.length < 2) return <Button {...button} onClick={() => onMention(channels[0]?.id ?? firstChannel)} />;
  return (
    <DropdownMenu
      presentation="adaptive"
      placement="above"
      alignment="center"
      items={channels.map((channel) => ({ id: String(channel.id), label: `#${channel.name}`, onClick: () => onMention(channel.id) }))}
      renderTrigger={(trigger) => <Button {...trigger} {...button} />}
    />
  );
}

/**
 * The messages of one channel or thread with a composer, which a closed thread replaces
 * with a note, or, given `onMention`, with a button that follows the thread's finished task up in
 * a channel, picked from a menu when there are several. `focused` focuses the composer, its caret
 * after the draft, as it opens. What it shows counts as read. Give it a `key` per place.
 */
export function Conversation({
  place,
  open = true,
  label,
  onMention,
  focused = false,
  onShowTask,
}: {
  place: ChatPlace;
  open?: boolean;
  label: string;
  onMention?: (channel: ChatChannelId) => void;
  focused?: boolean;
  onShowTask?: (id: TaskId) => void;
}) {
  const { locale, m } = useI18n();
  const chat = useChat(place);
  const queryClient = useQueryClient();
  const refreshChat = () => queryClient.invalidateQueries({ queryKey: queryKeys.chat });
  const markRead = useMarkChatRead();
  const outbox = useSyncExternalStore(subscribeChatOutbox, chatOutbox);
  // The person's own message whose deletion waits on their confirmation.
  const [deleting, setDeleting] = useState<ChatMessage | null>(null);
  // What was typed here and not sent stays for when the place opens again; an empty draft is not kept.
  const [draft, setDraft] = useState(() => localStorage.getItem(draftKey(place)) ?? "");
  useEffect(() => {
    if (draft.trim() === "") localStorage.removeItem(draftKey(place));
    else localStorage.setItem(draftKey(place), draft);
  }, [draft]);
  // What auto-send sends: the draft as it is when the countdown ends, set once `sendDraft` exists below.
  const sendDictated = useRef(() => {});
  const voice = useVoiceInput(setDraft, m, () => sendDictated.current());
  const tasks = useTasks();
  const loadedTasks = useRef<readonly Task[]>([]);
  loadedTasks.current = tasks.data ?? [];
  const triggers = useMemo(() => [taskTrigger(() => loadedTasks.current, m.chat)], [m]);
  const [uploads, setUploads] = useState<readonly Upload[]>([]);
  // The digests of the files held for the next message, kept outside state so a paste that lands while an
  // earlier one is still being read sees it.
  const heldDigests = useRef(new Set<string>());
  const picker = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  useTriggerMenuAboveComposer(composer);
  const input = useRef<ChatComposerInputHandle>(null);
  useEffect(() => {
    if (focused) input.current?.focus();
  }, []);
  const messages = useMemo(() => (chat.data === undefined ? [] : chatMessages(chat.data)), [chat.data]);
  const storedClientIds = new Set(messages.map((message) => message.clientId));
  const outgoing = outbox.filter((message) => samePlace(message.place, place) && !storedClientIds.has(message.clientId));
  const latest = chat.data?.pages[0];
  const agent = latest?.agent ?? defaultAgent;
  const typing = useTyping(place, latest?.typingUntil);
  const { dots, reply } = useTypingReply(typing, messages.filter((message) => message.author === "agent").at(-1)?.id);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const marked = useRef<number | null>(null);
  const newest = messages.at(-1)?.id;
  const followBottom = () => {
    const element = scroller.current;
    if (element !== null && atBottom.current) element.scrollTop = element.scrollHeight;
  };
  // The dots' bubble as last shown, which the reply grows out of.
  const dotsBubble = useRef<Size | null>(null);
  const measureDots = (bubble: HTMLDivElement | null) => {
    if (bubble !== null) dotsBubble.current = size(bubble);
  };
  const growReply = useMemo(
    () => (bubble: HTMLDivElement | null) => {
      if (bubble !== null && dotsBubble.current !== null) grow(bubble, dotsBubble.current, followBottom);
    },
    [reply],
  );

  // It follows new messages while it is scrolled to the bottom, as it opens.
  useLayoutEffect(followBottom, [newest, outgoing.length, dots]);

  // Opening it clears its unread count at once, before its messages load to mark them read.
  useEffect(() => void showChatRead(queryClient, [place]), []);

  // A stale page can show during a refresh, but wait for the refresh before recording the read.
  const refreshingStale = chat.isStale && chat.isRefetching;
  useEffect(() => {
    if (refreshingStale || newest === undefined || newest === marked.current) return;
    marked.current = newest;
    markRead.mutate({ place, upTo: newest });
  }, [newest, refreshingStale]);

  // A file whose bytes are already held for the next message, such as the same screenshot pasted twice,
  // attaches once; a failed upload lets it go, so pasting it again tries again.
  const pick = async (files: readonly File[]) => {
    for (const file of files) {
      const digest = await fileDigest(file);
      if (heldDigests.current.has(digest)) continue;
      heldDigests.current.add(digest);
      const key = randomId();
      const preview = inlineImages.includes(file.type) ? URL.createObjectURL(file) : null;
      setUploads((current) => [...current, { key, file, digest, preview, attachment: null, error: null }]);
      const settle = (change: Partial<Upload>) =>
        setUploads((current) => current.map((upload) => (upload.key === key ? { ...upload, ...change } : upload)));
      uploadChatAttachment(file).then(
        (attachment) => settle({ attachment }),
        (error: unknown) => {
          heldDigests.current.delete(digest);
          settle({ error: error instanceof Error ? error.message : String(error) });
        },
      );
    }
  };
  const attach = (files: readonly File[]) => void pick(files).catch((error: unknown) => console.error("toodo: reading a file to attach failed", error));
  const unpick = (key: string) =>
    setUploads((current) => {
      const removed = current.find((upload) => upload.key === key);
      if (removed?.preview) URL.revokeObjectURL(removed.preview);
      if (removed?.error === null) heldDigests.current.delete(removed.digest);
      return current.filter((upload) => upload.key !== key);
    });
  const uploading = uploads.some((upload) => upload.attachment === null && upload.error === null);
  const failedUpload = uploads.find((upload): upload is Upload & { error: string } => upload.error !== null);
  // As in other messengers, the microphone holds the send button's place until there is something to send,
  // and keeps it while it listens, so dictation can be stopped once its first phrase lands in the draft.
  const showsMicrophone = voice.speech.isSupported && (voice.speech.isListening || (draft.trim() === "" && uploads.length === 0));
  const sendDraft = (value: string) => {
    const body = value.trim();
    const attachments = uploads.flatMap((upload) => (upload.attachment === null ? [] : [upload.attachment]));
    if (uploading || (body === "" && attachments.length === 0)) return;
    // Speech still being recognized would land in the emptied draft.
    voice.speech.abort();
    atBottom.current = true;
    void queueChatMessage({ clientId: randomId(), place, body, attachments }, refreshChat);
    setDraft("");
    for (const upload of uploads) if (upload.preview) URL.revokeObjectURL(upload.preview);
    heldDigests.current.clear();
    setUploads([]);
  };
  sendDictated.current = () => sendDraft(draft);

  const content = (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        aria-label={m.chat.messagesIn(label)}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2"
        onScroll={(event) => {
          const element = event.currentTarget;
          atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
      >
        {chat.hasNextPage && (
          <div className="flex justify-center pb-2">
            <Button
              variant="ghost"
              size="sm"
              label={m.chat.earlierMessages}
              isDisabled={chat.isFetchingNextPage}
              onClick={() => {
                atBottom.current = false;
                void chat.fetchNextPage();
              }}
            />
          </div>
        )}
        {chat.isError ? (
          <LoadFailed message={m.chat.loadFailed(chat.error.message)} onRetry={() => void chat.refetch()} />
        ) : messages.length === 0 && outgoing.length === 0 && !dots ? (
          <p className="m-auto max-w-64 text-center text-sm text-muted-foreground">
            {chat.isPending ? (
              m.chat.loading
            ) : (
              <>
                <span className="block">{m.chat.empty}</span>
                <span className="block">{m.chat.emptyHint}</span>
              </>
            )}
          </p>
        ) : (
          // New messages start at the bottom, as in other chats.
          <div className="mt-auto">
            <ChatMessageList density="compact">
              <Messages
                agent={agent}
                messages={messages}
                reply={reply}
                growReply={growReply}
                onShowTask={onShowTask}
                onDelete={setDeleting}
              />
              {outgoing.map((item) => (
                <Message key={item.clientId} sender="user">
                  <ChatMessageBubble
                    metadata={
                      <ChatMessageMetadata
                        status={item.refused !== null ? "error" : "sending"}
                        footer={
                          item.refused !== null || item.waiting ? (
                            <OutboxNote message={item} refresh={refreshChat} />
                          ) : undefined
                        }
                      />
                    }
                  >
                    <span className="whitespace-pre-wrap break-words-keep">{item.body}</span>
                    {item.attachments.length > 0 && (
                      <p className="text-xs opacity-80">
                        {item.attachments.map((attachment) => attachment.name).join(", ")}
                      </p>
                    )}
                  </ChatMessageBubble>
                </Message>
              ))}
              {dots && <TypingMessage agent={agent} bubbleRef={measureDots} />}
            </ChatMessageList>
          </div>
        )}
      </div>
      <div className="border-t p-2">
        {open ? (
          <>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-label={m.chat.filesToAttach}
              onChange={(event) => {
                attach([...(event.currentTarget.files ?? [])]);
                event.currentTarget.value = "";
              }}
            />
            {uploads.length > 0 && (
              <ul aria-label={m.chat.filesToSend} className="flex flex-wrap items-center gap-1.5 px-1 pb-2">
                {uploads.map((upload) => (
                  <li key={upload.key}>
                    {upload.preview !== null ? (
                      <Thumbnail
                        src={upload.preview}
                        alt={upload.file.name}
                        label={upload.file.name}
                        isLoading={upload.attachment === null && upload.error === null}
                        onRemove={() => unpick(upload.key)}
                      />
                    ) : (
                      <Token
                        size="sm"
                        color={upload.error !== null ? "red" : "default"}
                        label={upload.attachment === null && upload.error === null ? m.chat.uploading(upload.file.name) : upload.file.name}
                        onRemove={() => unpick(upload.key)}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
            {voice.countdown !== null ? (
              <div className="flex items-center gap-2 px-1 pb-1 text-xs text-muted-foreground">
                <span role="status" className="min-w-0 flex-1 truncate">
                  {m.chat.autoSendCountdown(voice.countdown)}
                </span>
                <Button variant="secondary" size="sm" label={m.chat.cancelAutoSend} onClick={voice.cancelAutoSend} />
              </div>
            ) : (
              voice.speech.isListening && (
                <p className="truncate px-1 pb-1 text-xs text-muted-foreground">
                  {voice.speech.interimTranscript || m.chat.listening}
                </p>
              )
            )}
            <div
              ref={composer}
              className="relative flex items-end gap-1 rounded-2xl border border-input bg-background p-1 focus-within:border-ring"
            >
              <IconButton
                variant="ghost"
                size="sm"
                label={m.chat.attachFiles}
                icon={<Plus />}
                changesData
                onClick={() => picker.current?.click()}
              />
              <ChatComposerInput
                handleRef={input}
                // A phone's font size scales the input's text and line height (Android's WebView zooms text by
                // it) but not Astryx's fixed 22px minimum height, so one line sat at the top of the input, above
                // the buttons' middle. There the input is as tall as its lines instead, so `self-center` centers it.
                className="min-w-0 flex-1 self-center max-md:min-h-0 max-md:[&>[contenteditable]]:min-h-lh"
                placeholder={m.chat.messageAgent(agent.name)}
                maxRows={6}
                triggers={triggers}
                value={draft}
                onChange={(value) => {
                  // Typing takes the draft over from dictation, so it does not send by itself.
                  if (voice.countdown !== null || voice.speech.isListening) voice.cancelAutoSend();
                  setDraft(value);
                }}
                onSubmit={sendDraft}
                // Files pasted or dropped on the input attach as the + button's do; pasted text stays text.
                onFiles={(files) => {
                  const at = new Date();
                  attach(files.map((file) => namedPaste(file, at)));
                }}
                enterKeyHint={hasTouchKeyboard() ? "enter" : "send"}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing || !hasTouchKeyboard()) return;
                  event.preventDefault();
                  // The input's own Enter sends, so the line break is inserted here instead.
                  document.execCommand("insertLineBreak");
                }}
              />
              {showsMicrophone ? (
                <ChatDictationButton dictation={voice.speech} size="sm" label={m.chat.voiceInput} />
              ) : (
                // Not paused while the server is unreachable: the outbox keeps the message until it answers.
                <IconButton
                  variant="primary"
                  size="sm"
                  label={m.chat.send}
                  icon={<SendHorizontal />}
                  isDisabled={uploading || (draft.trim() === "" && uploads.every((upload) => upload.attachment === null))}
                  onClick={() => sendDraft(draft)}
                />
              )}
            </div>
            {failedUpload !== undefined ? (
              <p role="alert" className="px-1 pt-1 text-xs text-destructive">
                {m.chat.uploadFailed(failedUpload.file.name, failedUpload.error)}
              </p>
            ) : (
              voice.error !== null && (
                <p role="status" className="px-1 pt-1 text-xs text-warning">
                  {voice.error}
                </p>
              )
            )}
          </>
        ) : onMention !== undefined ? (
          <div className="flex flex-col items-center gap-1.5 px-1 py-1">
            <p className="text-center text-xs text-muted-foreground">{m.chat.taskFinished}</p>
            <MentionButton onMention={onMention} />
          </div>
        ) : (
          <p className="px-1 py-2 text-center text-xs text-muted-foreground">
            {m.chat.threadClosed}
          </p>
        )}
      </div>
      {deleting !== null && <DeleteMessageDialog message={deleting} onClose={() => setDeleting(null)} />}
    </div>
  );
  return (
    <InternationalizationProvider locale={locale} overrides={{ [locale]: m.chat.astryx }}>
      {content}
    </InternationalizationProvider>
  );
}

/** A one-line form that names something: a new channel, or a new name for one. */
function NameForm({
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

/** Why something could not be loaded, with a button that loads it again. */
function LoadFailed({ message, onRetry, className }: { message: string; onRetry: () => void; className?: string }) {
  const m = useMessages();
  return (
    <div role="alert" className={cn("flex flex-col items-start gap-2 text-sm text-destructive", className)}>
      <p className="break-words-keep text-destructive">{message}</p>
      <Button variant="secondary" size="sm" label={m.common.retry} onClick={onRetry} />
    </div>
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
function PlaceList({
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

/** Closes or reopens a thread, as its status allows; a thread waiting on an answer is not offered the close. */
export function ThreadActions({ thread }: { thread: ChatThread }) {
  const m = useMessages();
  const update = useUpdateChatThread();
  const set = (status: ChatThreadStatus) => update.mutate({ id: thread.id, edit: { status } });
  if (thread.status === "open" && awaitsAnswer(thread)) return null;
  return thread.status === "open" ? (
    <IconButton variant="ghost" size="sm" label={m.chat.closeThread} icon={<Lock />} changesData onClick={() => set("closed")} />
  ) : (
    <IconButton
      variant="ghost"
      size="sm"
      label={m.chat.reopenThread}
      icon={<RotateCcw />}
      changesData
      onClick={() => set("open")}
    />
  );
}

/**
 * Asks before deleting something of the chat for good: `title` asks it, `children` say what goes with
 * it, and `onConfirm` deletes it while `pending`. Back, Cancel, and the close button close the dialog
 * without deleting anything, except while the deletion is on its way.
 */
function ConfirmDeleteDialog({
  title,
  confirmLabel,
  pending,
  error,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  confirmLabel: string;
  pending: boolean;
  error: Error | null;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { locale, m } = useI18n();
  useCloseOnBack(true, () => close());
  const close = () => {
    if (!pending) onClose();
  };
  const dialog = (
    <Dialog isOpen onOpenChange={(open) => !open && close()} width={420}>
      <DialogHeader title={title} onOpenChange={(open) => !open && close()} />
      <div className="flex flex-col gap-2 py-3 text-sm">
        {children}
        {error !== null && (
          <p role="alert" className="text-xs break-words-keep text-destructive">
            {errorMessage(error, m)}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2 border-t pt-3">
        <Button variant="ghost" label={m.common.cancel} isDisabled={pending} onClick={close} />
        <Button
          variant="destructive"
          className="ml-auto"
          label={pending ? m.chat.deleting : confirmLabel}
          changesData
          isDisabled={pending}
          onClick={onConfirm}
        />
      </div>
    </Dialog>
  );
  return (
    <InternationalizationProvider locale={locale} overrides={{ [locale]: { "@astryx.dialog.close": m.common.close } }}>
      {dialog}
    </InternationalizationProvider>
  );
}

/** Asks before deleting a channel, saying that its threads and messages go with it for good. */
function DeleteChannelDialog({ channel, onClose }: { channel: ChatChannel; onClose: () => void }) {
  const m = useMessages();
  const remove = useDeleteChatChannel();
  return (
    <ConfirmDeleteDialog
      title={m.chat.confirmDeleteChannel(channel.name)}
      confirmLabel={m.chat.deleteChannel}
      pending={remove.isPending}
      error={remove.error}
      onConfirm={() => remove.mutate(channel.id, { onSuccess: onClose })}
      onClose={onClose}
    >
      <p>{m.chat.deleteChannelExplanation(channel.name)}</p>
    </ConfirmDeleteDialog>
  );
}

/** Asks before deleting one of the person's own messages, quoting it, since it goes for good with its attachments. */
function DeleteMessageDialog({ message, onClose }: { message: ChatMessage; onClose: () => void }) {
  const m = useMessages();
  const remove = useDeleteChatMessage();
  return (
    <ConfirmDeleteDialog
      title={m.chat.confirmDeleteMessage}
      confirmLabel={m.chat.deleteMessage}
      pending={remove.isPending}
      error={remove.error}
      onConfirm={() => remove.mutate(message.id, { onSuccess: onClose })}
      onClose={onClose}
    >
      {message.body !== "" && (
        <blockquote className="line-clamp-3 border-l-2 pl-2 whitespace-pre-wrap break-words-keep text-muted-foreground">
          {message.body}
        </blockquote>
      )}
      <p>{m.chat.deleteMessageExplanation}</p>
    </ConfirmDeleteDialog>
  );
}

/** Renames, deletes, or mutes the shown channel; the default room is never deleted. */
function ChannelActions({
  channel,
  onRename,
}: {
  channel: ChatChannel;
  onRename: () => void;
}) {
  const m = useMessages();
  const updateChannel = useUpdateChatChannel();
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <IconButton variant="ghost" size="sm" label={m.chat.renameChannel(channel.name)} icon={<Pencil />} changesData onClick={onRename} />
      {channel.id !== firstChannel && (
        <IconButton
          variant="ghost"
          size="sm"
          label={m.chat.deleteNamedChannel(channel.name)}
          icon={<Trash2 />}
          changesData
          onClick={() => setDeleting(true)}
        />
      )}
      <IconButton
        variant="ghost"
        size="sm"
        label={channel.push ? m.chat.muteChannel(channel.name) : m.chat.unmuteChannel(channel.name)}
        icon={channel.push ? <Bell /> : <BellOff />}
        aria-pressed={channel.push}
        changesData
        onClick={() => updateChannel.mutate({ id: channel.id, edit: { push: !channel.push } })}
      />
      {updateChannel.error && (
        <p
          role="alert"
          className="absolute right-2 top-full z-10 mt-1 max-w-[calc(100%-1rem)] rounded-md border bg-background px-2 py-1 text-xs break-words-keep text-destructive shadow"
        >
          {m.chat.notificationsFailed(channel.name, updateChannel.error.message)}
        </p>
      )}
      {deleting && <DeleteChannelDialog channel={channel} onClose={() => setDeleting(false)} />}
    </>
  );
}

/**
 * The conversation's header, one row: back to the list (narrow), the name of the shown channel or
 * thread, what can be done to it, and the chat's close button.
 */
function PlaceHeader({
  channel,
  thread,
  threadLabel,
  waiting,
  onBack,
  onClose,
  onOpenWaiting,
  onShowTask,
}: {
  channel: ChatChannel | undefined;
  thread: ChatThread | undefined;
  threadLabel: string;
  /** The threads other than the shown one that wait on an answer, the longest waiting first. */
  waiting: readonly ChatThread[];
  onBack: () => void;
  onClose: () => void;
  onOpenWaiting: (thread: ChatThread) => void;
  onShowTask: (id: TaskId) => void;
}) {
  const m = useMessages();
  const rename = useUpdateChatChannel();
  const [renaming, setRenaming] = useState(false);
  const close = <IconButton variant="ghost" size="sm" label={m.chat.close} icon={<X />} onClick={onClose} />;
  if (renaming && channel !== undefined && thread === undefined) {
    return (
      <div className="flex shrink-0 items-center gap-1 border-b px-1 py-1">
        <div className="min-w-0 flex-1">
          <NameForm
            key={channel.id}
            label={m.chat.channelName}
            submitLabel={m.chat.rename}
            initial={channel.name}
            pending={rename.isPending}
            error={rename.error?.message ?? null}
            onCancel={() => setRenaming(false)}
            onSubmit={(name) =>
              rename.mutate({ id: channel.id, edit: { name } }, { onSuccess: () => setRenaming(false) })
            }
          />
        </div>
        {close}
      </div>
    );
  }
  const taskId = thread?.taskId ?? null;
  return (
    <div className="relative flex h-11 shrink-0 items-center gap-1 border-b px-2 pointer-coarse:gap-5">
      {/* Narrow, back to the list carries the count of decisions waiting elsewhere; beside the list, the count opens the longest waiting one. */}
      <span className={cn("relative flex @2xl:hidden", waiting.length > 0 && "mr-2.5")}>
        <IconButton
          variant="ghost"
          size="sm"
          label={waiting.length > 0 ? `${m.chat.channels}, ${m.chat.decisionsElsewhere(waiting.length)}` : m.chat.channels}
          icon={<ArrowLeft />}
          onClick={onBack}
        />
        {waiting.length > 0 && (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute -right-3 -top-1 flex h-4 items-center gap-0.5 rounded-full border border-background px-1 text-[10px] font-bold shadow",
              decisionFill,
            )}
          >
            <DecisionFlag className="size-2.5" />
            {waiting.length > 9 ? "9+" : waiting.length}
          </span>
        )}
      </span>
      {waiting.length > 0 && (
        <button
          type="button"
          title={m.chat.openWaiting(waiting.length)}
          aria-label={m.chat.openWaiting(waiting.length)}
          className={cn(
            "hidden shrink-0 cursor-pointer items-center gap-0.5 rounded-full px-1.5 py-0.5 text-xs font-bold hover:brightness-95 @2xl:flex",
            decisionFill,
          )}
          onClick={() => onOpenWaiting(waiting[0])}
        >
          <DecisionFlag />
          {waiting.length > 9 ? "9+" : waiting.length}
        </button>
      )}
      {/* Where the thread is takes at most part of the row, so a long name leaves its task link in reach. */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1">
        <h3 className="flex min-w-0 items-center gap-1.5 text-sm font-semibold">
          <span className="min-w-0 truncate">{thread !== undefined ? threadLabel : channel === undefined ? null : `#${channel.name}`}</span>
          {thread !== undefined && <ThreadStatusBadge status={thread.status} />}
        </h3>
        {thread !== undefined && channel !== undefined && (
          // Only the channel's name is cut, so the task link stays whole; its hit area reaches the header's height.
          <p className="flex max-w-[45%] shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
            {taskId === null ? (
              <span className="min-w-0 truncate">{m.chat.inChannel(channel.name)}</span>
            ) : (
              fill(m.chat.inChannelWithTask, {
                channel: <span className="min-w-0 truncate">{m.chat.inChannel(channel.name)}</span>,
                task: (
                  <button
                    type="button"
                    className="relative shrink-0 underline before:absolute before:-inset-x-1 before:-inset-y-3.5"
                    onClick={() => onShowTask(taskId)}
                  >
                    {m.chat.taskLink(taskId)}
                  </button>
                ),
              })
            )}
          </p>
        )}
      </div>
      {thread !== undefined ? (
        <ThreadActions thread={thread} />
      ) : (
        channel !== undefined && (
          <ChannelActions
            channel={channel}
            onRename={() => {
              rename.reset();
              setRenaming(true);
            }}
          />
        )
      )}
      {close}
    </div>
  );
}

/** Where a hit is: its channel and thread. */
function hitSelection(hit: ChatSearchHit): Selection {
  return { channel: hit.message.channelId, thread: hit.message.threadId };
}

/**
 * Finds earlier messages of every channel and thread; picking one opens where it is.
 * `threadLabel` names a hit's thread from its id and stored title.
 */
export function ChatSearch({
  onOpen,
  threadLabel = (_, title) => title,
}: {
  onOpen: (selection: Selection) => void;
  threadLabel?: (id: ChatThreadId, title: string) => string;
}) {
  const { locale, m } = useI18n();
  const [query, setQuery] = useState("");
  const searched = useDeferredValue(query);
  const results = useSearchChat(searched, null);
  const hits = results.data ?? [];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b p-2">
        <TextInput label={m.chat.searchMessages} isLabelHidden size="sm" value={query} onChange={setQuery} hasAutoFocus placeholder={m.chat.searchMessages} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {results.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {m.chat.searchFailed(results.error.message)}
          </p>
        ) : searched.trim() === "" ? (
          <p className="p-2 text-center text-sm text-muted-foreground">{m.chat.searchHint}</p>
        ) : results.isPending ? (
          <p className="p-2 text-center text-sm text-muted-foreground">{m.chat.searching}</p>
        ) : hits.length === 0 ? (
          <p className="p-2 text-center text-sm text-muted-foreground">{m.chat.noSearchResults}</p>
        ) : (
          <ul aria-label={m.chat.searchResults} className="flex flex-col gap-1">
            {hits.map((hit) => (
              <li key={hit.message.id}>
                <button
                  type="button"
                  className="flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-muted"
                  onClick={() => onOpen(hitSelection(hit))}
                >
                  <span className="flex items-center gap-1 text-xs text-muted-foreground">
                    <span className="min-w-0 truncate">
                      {`#${hit.channelName}`}
                      {hit.threadTitle !== null &&
                        hit.message.threadId !== null &&
                        ` / ${threadLabel(hit.message.threadId, hit.threadTitle)}`}
                    </span>
                    <span aria-hidden>·</span>
                    <span className="shrink-0">{formatFull(hit.message.at, locale)}</span>
                  </span>
                  <span className="line-clamp-2 break-words-keep text-sm">{plainMarkdown(hit.message.body)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * The chat window. It stays drawn while it closes (`open` false) until its closing animation
 * ends, then reports `onClosed`; with no animation (reduced motion) it reports that at once.
 *
 * From `md` up it is a popup above the floating button, and it stays open with a task's details,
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
  const [selection, setSelection] = useState(() =>
    target === null || "mention" in target || "list" in target ? storedSelection() : target,
  );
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
    localStorage.setItem(selectionKey, JSON.stringify(next));
    setListShown(false);
    setSearching(false);
    setComposerFocused(false);
  };

  // A finished task is followed up in a channel: its number starts the draft there, after anything
  // already typed (once: a draft that mentions it already is kept), ready to go on writing.
  const mention = (id: TaskId, channel: ChatChannelId) => {
    const room: ChatPlace = { channel };
    const typed = (localStorage.getItem(draftKey(room)) ?? "").trimEnd();
    const mentioned = new RegExp(`(^|\\s)#${id}(?=\\s|$)`).test(typed);
    localStorage.setItem(draftKey(room), mentioned ? `${typed} ` : `${typed === "" ? "" : `${typed} `}#${id} `);
    select({ channel, thread: null });
    setComposerFocused(true);
    setMentions((count) => count + 1);
  };

  // A clicked notification shows its channel or thread, once.
  useEffect(() => {
    if (target === null) return;
    if ("mention" in target) mention(target.mention, target.channel);
    else if ("list" in target) setListShown(true);
    else select(target);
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
              onClick={() => {
                setSearching(!searching);
                setListShown(false);
              }}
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
              <ChatSearch onOpen={select} threadLabel={searchLabel} />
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
                onClose={onClose}
                onOpenWaiting={(waited) => select({ channel: waited.channelId, thread: waited.id })}
                onShowTask={onShowTask}
              />
              {(!listShown || columnShown) && (
                <Conversation
                  key={`${JSON.stringify(place)} ${mentions}`}
                  place={place}
                  label={label}
                  open={thread === undefined || (thread.status === "open" && finishedTask === undefined)}
                  onMention={finishedTask === undefined ? undefined : (channel) => mention(finishedTask.id, channel)}
                  focused={composerFocused}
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
 * count, which stays until they are answered; the chat never opens by itself.
 * The chat opens and closes with an animation. `open` is kept by the app so a clicked notification can open it too, at the channel
 * or thread in `target` (or the default room with a task mentioned), which `onTargetShown` reports the chat took.
 * `onPanelClosed` reports that the closed chat's panel is gone, its closing animation over.
 */
export function Chat({
  open,
  onOpenChange,
  onShowTask,
  target = null,
  onTargetShown = () => {},
  onPanelClosed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onShowTask: (id: TaskId) => void;
  target?: ChatOpening | null;
  onTargetShown?: () => void;
  onPanelClosed?: () => void;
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
          onClosed={() => {
            setShown(false);
            onPanelClosed?.();
          }}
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
