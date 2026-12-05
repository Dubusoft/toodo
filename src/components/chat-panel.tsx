import {
  createContext,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  AtSign,
  Download,
  MessageCircle,
  Paperclip,
  Plus,
  Search,
  SendHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Carousel } from "@astryxdesign/core/Carousel";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { useLightbox } from "@astryxdesign/core/Lightbox";
import { Thumbnail } from "@astryxdesign/core/Thumbnail";
import { Token } from "@astryxdesign/core/Token";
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
import { Button, IconButton } from "@/components/button";
import { detailsSheet } from "@/components/details-sheet";
import { isMarkdown, MarkdownAttachmentViewer } from "@/components/markdown-viewer";
import { downloadLogged, formatSize } from "@/components/chat/attachments";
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
import { DeleteMessageDialog } from "@/components/chat/dialogs";
import { PlaceHeader } from "@/components/chat/place-header";
import { ChatSearch } from "@/components/chat/chat-search";
import { settingsShown } from "@/components/settings-shown";
import { ResizeHandle } from "@/components/resize-handle";
import { loadMarkdown, Markdown, StatusBadge } from "@/components/task-common";
import { PlainTaskText } from "@/components/task-links";
import { TypingDots } from "@/components/typing-dots";
import doriAvatar from "@/web/dori-avatar.png";
import {
  events,
  type ChatAgent,
  type ChatAttachment,
  type ChatChannelId,
  type ChatMessage,
  type ChatPlace,
  type ChatThread,
  type ChatThreadId,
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
  useCreateChatThread,
  useMarkChatRead,
  showChatRead,
  useTasks,
} from "@/lib/queries";
import { awaitsAnswer, taskChats, waitingThreads, type TaskChat, type TaskChats } from "@/lib/task-chats";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { formatFull, formatMessageTime } from "@/lib/timeline";
import { en, type Messages } from "@/locales/en";
import { cn } from "@/lib/utils";
import { useCloseOnBack } from "@/lib/close-on-back";
import { useNarrow } from "@/lib/narrow";
import { bringToFront } from "@/lib/front-panel";
import { useVoiceInput } from "@/lib/voice";
import { showChat } from "@/web/activity";

/** Where the chat opens from outside: a channel or thread, or a channel with a finished task mentioned. */
export type ChatOpening = Selection | { mention: TaskId; channel: ChatChannelId } | { list: true };

/**
 * Opens the chat on `channel` with a finished task's number started in its composer, as the task's
 * thread in the chat does. Null where the app provides no chat.
 */
export const MentionInChannel = createContext<((id: TaskId, channel: ChatChannelId) => void) | null>(null);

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
  const [draft, setDraft] = useState(() => storedDraft(place));
  useEffect(() => {
    storeDraft(place, draft);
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
    storeSelection(next);
    setListShown(false);
    setSearching(false);
    setComposerFocused(false);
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
