import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, SendHorizontal, Settings2, X } from "lucide-react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Popover } from "@astryxdesign/core/Popover";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Thumbnail } from "@astryxdesign/core/Thumbnail";
import { Token } from "@astryxdesign/core/Token";
import {
  ChatComposerInput,
  ChatDictationButton,
  ChatMessageList,
  type ChatComposerInputHandle,
} from "@astryxdesign/core/Chat";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button, IconButton } from "@/components/button";
import {
  defaultAgent,
  grow,
  Messages,
  OutgoingMessage,
  size,
  TypingMessage,
  useActivity,
  useTyping,
  useTypingReply,
  type Size,
} from "@/components/chat/messages";
import { inlineImages } from "@/components/chat/attachments";
import { ReplyQuote } from "@/components/chat/reply-quote";
import { storeDraft, storedDraft } from "@/components/chat/storage";
import { DeleteMessageDialog } from "@/components/chat/dialogs";
import {
  fileDigest,
  hasTouchKeyboard,
  MentionButton,
  namedPaste,
  taskTrigger,
  useTriggerMenuAboveComposer,
  type Upload,
} from "@/components/chat/composer";
import {
  type ChatChannelId,
  type ChatMessage,
  type ChatMessageId,
  type ChatPlace,
  type ChatReplyTo,
  type ChatThread,
  type Task,
  type TaskId,
} from "@/lib/bindings";
import { chatOutbox, queueChatMessage, samePlace, subscribeChatOutbox } from "@/lib/chat-outbox";
import { randomId } from "@/lib/random-id";
import {
  chatMessages,
  queryKeys,
  uploadChatAttachment,
  useChat,
  useMarkChatRead,
  showChatRead,
  useTasks,
} from "@/lib/queries";
import { errorMessage } from "@/lib/error-messages";
import { AstryxI18n, useI18n, useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { MessageRef } from "@/lib/task-links";
import { setVoiceAutoSend, useVoiceAutoSend, useVoiceInput } from "@/lib/voice";

/**
 * Routes a thread to its task's lane when available, otherwise to the chat.
 */
export const ShowThread = createContext<((thread: ChatThread, message?: ChatMessageId | null) => void) | null>(null);

/** Opens an already routed thread directly in the chat, without asking its task to route it again. */
export const OpenThreadInChat = createContext<((thread: ChatThread, message: ChatMessageId | null) => void) | null>(null);

/**
 * Opens the chat at the message a reference in text names. Null where the app provides no chat: references stay
 * text there.
 */
export const ShowMessageInChat = createContext<((reference: MessageRef) => void) | null>(null);

/**
 * Opens task `id`'s details, as a task link in the chat does, for the task numbers in a thread shown outside the chat.
 * Null where the app provides none: they stay text there.
 */
export const ShowTask = createContext<((id: TaskId) => void) | null>(null);

/** How far above the top of a conversation's view its earlier messages start loading. */
export const earlierPrefetchMargin = "400px 0px 0px 0px";

/**
 * A message a conversation is asked to show, by a link to it, a search result, or the quote of a reply to it (all count
 * as a link below): a new one for each time it is asked, the same message too. `missing` when looking the message up
 * found it gone already.
 */
export type MessageJump = { message: ChatMessageId; missing: boolean };

/** How long a message a link jumped to stays highlighted. */
const HIGHLIGHT_MS = 2000;

/** A conversation's read of its messages (`useChat`). */
type ChatQuery = ReturnType<typeof useChat>;

/**
 * Loads the page of `chat`'s messages before those loaded, keeping the messages in `scroller`'s view where they are:
 * they load above the ones in view, which WebKit does not hold in place by itself, so once they show, the view is put
 * back as far from the end as it was as they were asked for. A conversation scrolled to its end so stays there.
 */
export function useLoadEarlier(scroller: RefObject<HTMLDivElement | null>, chat: ChatQuery): () => void {
  // How far the end of the messages was below the top of the view as earlier ones were asked for.
  const fromEnd = useRef<number | null>(null);
  const pages = chat.data?.pages.length ?? 0;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null || fromEnd.current === null) return;
    element.scrollTop = element.scrollHeight - fromEnd.current;
    fromEnd.current = null;
  }, [pages]);
  return () => {
    const element = scroller.current;
    if (element !== null) fromEnd.current = element.scrollHeight - element.scrollTop;
    void chat.fetchNextPage();
  };
}

/**
 * Shows the message a link asked for, `jump`, among `chat`'s messages in the conversation `scroller` scrolls, where
 * each message drawn carries its id (`data-message-id`). The message loads with the earlier pages, one after another
 * (`loadEarlier`), while it is not drawn and the oldest loaded, `oldest`, is newer than it (ids grow with time). Once
 * drawn, the conversation stops following its end (`unfollow`) and scrolls the message to the middle of the view, or
 * to its start when it is taller, and it is `highlighted` for HIGHLIGHT_MS. One no earlier page can hold any more, or
 * `missing` already, is `missing`, for a note instead.
 */
function useMessageJump(
  jump: MessageJump | null,
  {
    scroller,
    chat,
    oldest,
    loadEarlier,
    unfollow,
  }: {
    scroller: RefObject<HTMLDivElement | null>;
    chat: ChatQuery;
    oldest: ChatMessageId | undefined;
    loadEarlier: () => void;
    unfollow: () => void;
  },
): { highlighted: ChatMessageId | null; missing: ChatMessageId | null } {
  const [seeking, setSeeking] = useState<ChatMessageId | null>(null);
  const [highlight, setHighlight] = useState<{ message: ChatMessageId } | null>(null);
  const [missing, setMissing] = useState<ChatMessageId | null>(null);
  useEffect(() => {
    if (jump === null) return;
    setSeeking(jump.missing ? null : jump.message);
    setMissing(jump.missing ? jump.message : null);
  }, [jump]);
  useLayoutEffect(() => {
    if (seeking === null) return;
    const element = scroller.current;
    const row = element?.querySelector<HTMLElement>(`[data-message-id="${seeking}"]`);
    if (element && row) {
      const view = element.getBoundingClientRect();
      // Bounding boxes take in the zoom the chat opens with, which scroll positions do not.
      const zoom = view.height / element.offsetHeight || 1;
      const top = (row.getBoundingClientRect().top - view.top) / zoom;
      const middle = element.scrollTop + top - Math.max(0, (element.clientHeight - row.offsetHeight) / 2);
      // Too near the start of what is loaded to reach the middle while an earlier page remains, the message
      // would sit at the top, where that page then loads above it and leaves it there; it loads first instead.
      if (middle < 0 && chat.hasNextPage && !chat.isError) {
        if (!chat.isFetching) loadEarlier();
        return;
      }
      unfollow();
      element.scrollTop = middle;
      setSeeking(null);
      setHighlight({ message: seeking });
      return;
    }
    // It waits for the first page, a page on its way, or the retry of one that failed.
    if (chat.data === undefined || chat.isFetching || chat.isError) return;
    if (chat.hasNextPage && oldest !== undefined && oldest > seeking) {
      loadEarlier();
    } else {
      setSeeking(null);
      setMissing(seeking);
    }
  }, [seeking, oldest, chat.data, chat.isFetching, chat.isError, chat.hasNextPage]);
  useEffect(() => {
    if (highlight === null) return;
    const timer = setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlight]);
  return { highlighted: highlight?.message ?? null, missing };
}

/**
 * Records that the person read what a conversation of `place` shows, nothing while it is `null`: opening it clears its
 * unread count at once, before its messages load to mark them read, and the newest message shown, `newest`, is marked
 * read as it changes, though a stale page shown during a refresh of `chat` waits for the refresh.
 */
function useShownRead(place: ChatPlace | null, chat: ChatQuery, newest: ChatMessageId | undefined): void {
  const queryClient = useQueryClient();
  const markRead = useMarkChatRead();
  const marked = useRef<number | null>(null);
  useEffect(() => {
    if (place !== null) void showChatRead(queryClient, [place]);
  }, [place?.channel, place?.thread]);
  const refreshingStale = chat.isStale && chat.isRefetching;
  useEffect(() => {
    if (place === null || refreshingStale || newest === undefined || newest === marked.current) return;
    marked.current = newest;
    markRead.mutate({ place, upTo: newest });
  }, [newest, refreshingStale]);
}

/**
 * The messages of one channel or thread with a composer, which a closed thread replaces
 * with a note, or, given `onMention`, with a button that follows the thread's finished task up in
 * a channel, picked from a menu when there are several. `focused` focuses the composer, its caret
 * after the draft, as it opens. What it shows counts as read. Earlier messages load once the start
 * of those loaded comes within `earlierPrefetchMargin` of the top of the view, before the reader
 * reaches it, and the messages in view stay where they are. `jump` shows the message a link asked for (see
 * `MessageJump`). Give it a `key` per place.
 */
export function Conversation({
  place,
  open = true,
  label,
  onMention,
  focused = false,
  jump = null,
  onShowTask,
}: {
  place: ChatPlace;
  open?: boolean;
  label: string;
  onMention?: (channel: ChatChannelId) => void;
  focused?: boolean;
  jump?: MessageJump | null;
  onShowTask?: (id: TaskId) => void;
}) {
  const { m } = useI18n();
  const chat = useChat(place);
  const queryClient = useQueryClient();
  const refreshChat = () => queryClient.invalidateQueries({ queryKey: queryKeys.chat });
  const outbox = useSyncExternalStore(subscribeChatOutbox, chatOutbox);
  // The person's own message whose deletion waits on their confirmation.
  const [deleting, setDeleting] = useState<ChatMessage | null>(null);
  // The message the next one sent here replies to, a new object for each time Reply is chosen.
  const [replyTo, setReplyTo] = useState<ChatReplyTo | null>(null);
  const startReply = useCallback(
    (message: ChatMessage) => setReplyTo({ messageId: message.id, original: { author: message.author, body: message.body } }),
    [],
  );
  // The message to show: the one `jump` asks for or, chosen after it, the one a reply here answers.
  const [shown, setShown] = useState(jump);
  useEffect(() => {
    if (jump !== null) setShown(jump);
  }, [jump]);
  const showMessage = useCallback((message: ChatMessageId) => setShown({ message, missing: false }), []);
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
  useEffect(() => {
    if (replyTo !== null) input.current?.focus();
  }, [replyTo]);
  const messages = useMemo(() => (chat.data === undefined ? [] : chatMessages(chat.data)), [chat.data]);
  const storedClientIds = new Set(messages.map((message) => message.clientId));
  const outgoing = outbox.filter((message) => samePlace(message.place, place) && !storedClientIds.has(message.clientId));
  const latest = chat.data?.pages[0];
  const agent = latest?.agent ?? defaultAgent;
  const typing = useTyping(place, latest?.typingUntil);
  const activity = useActivity(latest?.activity);
  const { dots, reply } = useTypingReply(typing, messages.filter((message) => message.author === "agent").at(-1)?.id);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  // The content's height as last followed or scrolled: a scroll event at another height may come from the content
  // itself, such as a reply growing out of the typing dots, and not from the reader.
  const height = useRef(0);
  const newest = messages.at(-1)?.id;
  const followBottom = () => {
    const element = scroller.current;
    if (element === null || !atBottom.current) return;
    height.current = element.scrollHeight;
    element.scrollTop = element.scrollHeight;
  };
  const pages = chat.data?.pages.length ?? 0;
  const start = useRef<HTMLDivElement>(null);
  const watching = chat.hasNextPage && !chat.isFetchingNextPage && !chat.isFetchNextPageError;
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
  // The quote of a reply takes its height from the conversation, which stays at the bottom then too.
  useLayoutEffect(followBottom, [newest, outgoing.length, dots, replyTo]);

  const loadEarlier = useLoadEarlier(scroller, chat);

  // The message a link asked for shows, which stops the conversation following its end (`useMessageJump`).
  const { highlighted, missing } = useMessageJump(shown, {
    scroller,
    chat,
    oldest: messages[0]?.id,
    loadEarlier,
    unfollow: () => {
      atBottom.current = false;
    },
  });

  // Watched again after each page, so a start still within reach loads the page before it too. A page that
  // failed to load is asked for again only from its retry button.
  useEffect(() => {
    const element = start.current;
    if (!watching || element === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadEarlier();
      },
      { root: scroller.current, rootMargin: earlierPrefetchMargin },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [watching, pages]);

  useShownRead(place, chat, newest);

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
  const voiceAutoSend = useVoiceAutoSend();
  // As in other messengers, the microphone holds the send button's place until there is something to send,
  // and keeps it while it listens, so dictation can be stopped once its first phrase lands in the draft.
  const showsMicrophone = voice.speech.isSupported && (voice.speech.isListening || (draft.trim() === "" && uploads.length === 0));
  // Under a finger the composer's buttons take the theme's md size, whose touch area clears 40px within their gaps.
  const controlSize = hasTouchKeyboard() ? "md" : "sm";
  const sendDraft = (value: string) => {
    const body = value.trim();
    const attachments = uploads.flatMap((upload) => (upload.attachment === null ? [] : [upload.attachment]));
    if (uploading || (body === "" && attachments.length === 0)) return;
    // Speech still being recognized would land in the emptied draft.
    voice.speech.abort();
    atBottom.current = true;
    void queueChatMessage({ clientId: randomId(), place, body, attachments, replyTo }, refreshChat);
    setDraft("");
    setReplyTo(null);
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
          const near = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
          if (near || element.scrollHeight === height.current) atBottom.current = near;
          height.current = element.scrollHeight;
        }}
      >
        {chat.isError && !chat.isFetchNextPageError ? (
          <LoadFailed
            className="m-auto max-w-64 items-center text-center"
            message={m.chat.loadFailed(chat.error.message)}
            onRetry={() => void chat.refetch()}
          />
        ) : messages.length === 0 && outgoing.length === 0 && !dots ? (
          <p className="m-auto max-w-64 text-balance break-words-keep text-center text-sm text-muted-foreground">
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
            {chat.hasNextPage && (
              // As tall as the loading line, so the line comes and goes without moving the messages below it.
              <div className="flex min-h-6 flex-col items-center justify-center pb-2">
                {watching && <div ref={start} aria-hidden className="h-px self-stretch" />}
                {chat.isFetchingNextPage && (
                  <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Spinner size="sm" aria-hidden className="shrink-0" />
                    {m.chat.loadingEarlier}
                  </p>
                )}
                {chat.isFetchNextPageError && (
                  <div role="alert" className="flex flex-wrap items-center justify-center gap-2 text-xs text-destructive">
                    <p className="break-words-keep text-xs text-destructive">
                      {breakAtHyphens(m.chat.loadEarlierFailed(errorMessage(chat.error, m)))}
                    </p>
                    <Button size="sm" variant="secondary" label={m.app.retryNow} onClick={loadEarlier} />
                  </div>
                )}
              </div>
            )}
            <ChatMessageList density="compact">
              <Messages
                agent={agent}
                messages={messages}
                place={place}
                open={open}
                reply={reply}
                growReply={growReply}
                highlighted={highlighted}
                onShowTask={onShowTask}
                onShowMessage={showMessage}
                onReply={startReply}
                onDelete={setDeleting}
              />
              {outgoing.map((item) => (
                <OutgoingMessage
                  key={item.clientId}
                  message={item}
                  agent={agent}
                  refresh={refreshChat}
                  onShowMessage={showMessage}
                />
              ))}
              {dots && <TypingMessage agent={agent} activity={activity} bubbleRef={measureDots} />}
            </ChatMessageList>
          </div>
        )}
      </div>
      <div className="border-t p-2 break-words-keep">
        {missing !== null && (
          <p role="status" className="px-1 pb-1.5 text-xs text-muted-foreground">
            {m.chat.messageNotFound(missing)}
          </p>
        )}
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
            {replyTo !== null && (
              <div role="group" aria-label={m.chat.replyingTo} className="flex items-center gap-2 px-1 pb-2">
                <ReplyQuote replyTo={replyTo} agent={agent} onShow={showMessage} className="flex-1" />
                <IconButton
                  variant="ghost"
                  size="sm"
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  label={m.chat.cancelReply}
                  icon={<X />}
                  onClick={() => setReplyTo(null)}
                />
              </div>
            )}
            {uploads.length > 0 && (
              <ul aria-label={m.chat.filesToSend} className="flex flex-wrap items-center gap-1.5 px-1 pb-2">
                {uploads.map((upload) => (
                  <li key={upload.key}>
                    {upload.preview !== null && upload.error === null ? (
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
                size={controlSize}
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
                // Astryx sets `word-break: break-word` on the editable itself, so Hangul keeps whole words through rules aimed at it.
                className="min-w-0 flex-1 self-center max-md:min-h-0 max-md:[&>[contenteditable]]:min-h-lh break-words-keep [&>[contenteditable]]:[word-break:keep-all] [&>[contenteditable]]:[overflow-wrap:anywhere]"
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
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  if (!hasTouchKeyboard()) {
                    // The input's own Enter ignores an empty input, so a message of files alone is sent here, and
                    // while a file uploads Enter keeps the draft, which the input would otherwise clear unsent.
                    if (event.shiftKey || (!uploading && draft.trim() !== "")) return;
                    event.preventDefault();
                    sendDraft(draft);
                    return;
                  }
                  event.preventDefault();
                  // The input's own Enter sends, so the line break is inserted here instead.
                  document.execCommand("insertLineBreak");
                }}
              />
              {voice.speech.isSupported && (
                <Popover
                  label={m.chat.voiceSettings}
                  placement="above"
                  alignment="end"
                  width={280}
                  content={
                    <div className="break-words-keep">
                      <CheckboxInput
                        size="sm"
                        label={m.chat.voiceAutoSend}
                        description={m.chat.voiceAutoSendDescription}
                        value={voiceAutoSend}
                        onChange={setVoiceAutoSend}
                      />
                    </div>
                  }
                >
                  <IconButton variant="ghost" size={controlSize} label={m.chat.voiceSettings} icon={<Settings2 />} />
                </Popover>
              )}
              {showsMicrophone ? (
                <ChatDictationButton dictation={voice.speech} size={controlSize} label={m.chat.voiceInput} />
              ) : (
                // Not paused while the server is unreachable: the outbox keeps the message until it answers.
                <IconButton
                  variant="primary"
                  size={controlSize}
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
    <AstryxI18n overrides={m.chat.astryx}>
      {content}
    </AstryxI18n>
  );
}

/** Why something could not be loaded, with a button that loads it again. */
export function LoadFailed({ message, onRetry, className }: { message: string; onRetry: () => void; className?: string }) {
  const m = useMessages();
  return (
    <div role="alert" className={cn("flex flex-col items-start gap-2 text-sm text-destructive", className)}>
      <p className="break-words-keep text-destructive">{breakAtHyphens(message)}</p>
      <Button variant="secondary" size="sm" label={m.common.retry} onClick={onRetry} />
    </div>
  );
}
