import { memo, Suspense, useEffect, useId, useMemo, useState, type ReactNode, type Ref } from "react";
import { CircleCheck, Download, Lock, MessageCircleQuestion, Paperclip } from "lucide-react";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Carousel } from "@astryxdesign/core/Carousel";
import { useLightbox } from "@astryxdesign/core/Lightbox";
import { Thumbnail } from "@astryxdesign/core/Thumbnail";
import {
  ChatMessage as Message,
  ChatMessageBubble,
  ChatMessageMetadata,
  ChatSystemMessage,
  type ChatMessageStatus,
} from "@astryxdesign/core/Chat";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button, IconButton } from "@/components/button";
import { isMarkdown, MarkdownAttachmentViewer } from "@/components/markdown-viewer";
import { downloadLogged, formatSize } from "@/components/chat/attachments";
import { DecisionPanel, decisionOf, requestOf } from "@/components/chat/decision-panel";
import { FormContent } from "@/components/chat/form-dialog";
import { activityLine } from "@/components/machine-tree";
import { MessageMenu, useMessageMenu } from "@/components/chat/message-menu";
import { ReplyQuote } from "@/components/chat/reply-quote";
import { Markdown } from "@/components/task-common";
import { PlainTaskText } from "@/components/task-links";
import { TypingDots } from "@/components/typing-dots";
import doriAvatar from "@/web/dori-avatar.png";
import {
  events,
  type ChatActivity,
  type ChatAgent,
  type ChatAttachment,
  type ChatMessage,
  type ChatMessageId,
  type ChatPlace,
  type TaskId,
  type Timestamp,
} from "@/lib/bindings";
import { discardChatMessage, retryChatMessage, samePlace, type OutboxMessage } from "@/lib/chat-outbox";
import { randomId } from "@/lib/random-id";
import { useChatAttachmentUrls, useChooseChatAction } from "@/lib/queries";
import { fill, useI18n, useMessages } from "@/lib/i18n";
import { formatFull, formatMessageTime } from "@/lib/timeline";
import { toneText } from "@/lib/status-styles";
import { en, type Messages } from "@/locales/en";
import { cn } from "@/lib/utils";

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
        className="pointer-coarse:min-h-11"
        changesData
        onClick={() => void retryChatMessage(message.clientId, refresh)}
      />
      {message.refused !== null && (
        <Button
          variant="ghost"
          size="sm"
          label={m.chat.discard}
          className="pointer-coarse:min-h-11"
          onClick={() => discardChatMessage(message.clientId)}
        />
      )}
    </span>
  );
}

/**
 * A message the person sent that the outbox holds until the server stores it: sending, then, once sending it failed,
 * waiting for the server or refused, with what its note offers (`OutboxNote`). `refresh` reloads the chat, and
 * `onShowMessage` shows the message it replies to.
 */
export function OutgoingMessage({
  message,
  agent,
  refresh,
  onShowMessage,
}: {
  message: OutboxMessage;
  agent: ChatAgent;
  refresh: () => Promise<unknown>;
  onShowMessage: (id: ChatMessageId) => void;
}) {
  return (
    <Message sender="user">
      <ChatMessageBubble
        metadata={
          <ChatMessageMetadata
            status={message.refused !== null ? "error" : "sending"}
            footer={
              message.refused !== null || message.waiting ? <OutboxNote message={message} refresh={refresh} /> : undefined
            }
          />
        }
      >
        {message.replyTo != null && (
          <ReplyQuote replyTo={message.replyTo} agent={agent} onShow={onShowMessage} className="mb-1" />
        )}
        <span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(message.body)}</span>
        {message.attachments.length > 0 && (
          <p className="text-xs opacity-80">{message.attachments.map((attachment) => attachment.name).join(", ")}</p>
        )}
      </ChatMessageBubble>
    </Message>
  );
}

/** The images the server sends inline, which the chat shows in place. */
export const inlineImages = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function isImage(attachment: ChatAttachment): boolean {
  return inlineImages.includes(attachment.contentType);
}

/**
 * Whether a message with files was sent without text: the server then gives it the names of its
 * files as its body, which the photos and file chips already show.
 */
function filesAlone(message: ChatMessage): boolean {
  return message.attachments.length > 0 && message.body === message.attachments.map((file) => file.name).join(", ");
}

/** The text Copy copies from a message: its body, unless it has none of its own, as files sent alone. */
function copyText(message: ChatMessage): string | null {
  return message.body === "" || filesAlone(message) ? null : message.body;
}

// A message's row, whose menu a long-press opens (see `useMessageMenu`): the browser's own callout and selection stay
// off it on a touch screen, but for its links, which keep their callout.
const menuRow = "group/message [-webkit-touch-callout:none] [@media(hover:none)]:select-none [&_a]:[-webkit-touch-callout:default]";

// A row a link jumped to (`data-highlighted`): tinted with the pale accent for a moment, a little past its edges, where a
// ring of the same tint reaches without moving anything; the tint fades in and out unless motion is reduced.
const highlightable =
  "rounded-lg data-highlighted:bg-(--color-accent-muted) data-highlighted:ring-6 data-highlighted:ring-(color:--color-accent-muted) motion-safe:transition-[background-color,box-shadow] motion-safe:duration-(--duration-medium) motion-safe:ease-(--ease-standard)";

/** Whether `touch` left the screen over `element`, rather than off it after a drag. */
function liftedOn(element: Element, touch: { clientX: number; clientY: number } | undefined): boolean {
  const box = element.getBoundingClientRect();
  return (
    touch !== undefined &&
    touch.clientX >= box.left &&
    touch.clientX <= box.right &&
    touch.clientY >= box.top &&
    touch.clientY <= box.bottom
  );
}

/** What the viewer shows under a photo: its name and a download of the file. */
function PhotoCaption({ photo }: { photo: ChatAttachment }) {
  const m = useMessages();
  return (
    <span className="flex flex-wrap items-baseline gap-x-3">
      <span className="min-w-0 break-all">{photo.name}</span>
      <button
        type="button"
        className="underline underline-offset-2 pointer-coarse:-my-3 pointer-coarse:py-3"
        onClick={() => downloadLogged(photo)}
        // The viewer takes a finger's tap anywhere on it for its own and swallows the click the lift would bring, so a
        // lift on the button that lost its click downloads here.
        onTouchEnd={(event) => {
          if (event.nativeEvent.defaultPrevented && liftedOn(event.currentTarget, event.changedTouches[0])) {
            downloadLogged(photo);
          }
        }}
      >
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
    // It starts below the chat's header row and the screen's top inset, clear of their buttons (`src/index.css`).
    // Its Close, Previous and Next are Astryx buttons of 32 px; under a finger each takes a 44 px target.
    className: "chat-photo-viewer pointer-coarse:[&_.astryx-button]:min-h-11 pointer-coarse:[&_.astryx-button]:min-w-11",
  });
  return (
    <>
      {/* The scroll buttons Astryx draws over the photos are 24 px; under a finger each takes a 44 px target. */}
      <Carousel
        aria-label={m.chat.photos}
        gap={1}
        className="pointer-coarse:[&_.astryx-button]:min-h-11 pointer-coarse:[&_.astryx-button]:min-w-11"
      >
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
      <ul aria-label={m.chat.attachments} className="mt-1.5 flex flex-col gap-1.5 first:mt-0">
        {files.map((attachment) => {
          const markdown = isMarkdown(attachment);
          return (
            <li key={attachment.id} className="flex items-center gap-1">
              <button
                type="button"
                className="flex min-w-0 items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11"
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
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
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
 * own, with the message's metadata under the last. Each is the sender's filled bubble or, with `ghost`, a ghost one the
 * message column wide, as a lane's conversation draws its agent's text, and takes `className`.
 */
function Bubbles({
  content,
  attachments,
  metadata,
  firstRef,
  ghost,
  className,
}: {
  content: ReactNode;
  attachments: readonly ChatAttachment[];
  metadata: ReactNode;
  /** The first bubble's element. */
  firstRef?: Ref<HTMLDivElement>;
  /** Draws each bubble as a ghost the message column wide instead of the sender's filled bubble. */
  ghost?: boolean;
  /** Classes each bubble takes. */
  className?: string;
}) {
  const photos = attachments.filter(isImage);
  const files = attachments.filter((attachment) => !isImage(attachment));
  const look = { variant: ghost ? "ghost" : undefined, width: ghost ? "100%" : undefined, className } as const;
  const text = (
    <>
      {content}
      <Files files={files} />
    </>
  );
  if (photos.length === 0)
    return (
      <ChatMessageBubble ref={firstRef} metadata={metadata} {...look}>
        {text}
      </ChatMessageBubble>
    );
  const hasText = content !== null || files.length > 0;
  return (
    <>
      {hasText && (
        <ChatMessageBubble ref={firstRef} group="first" {...look}>
          {text}
        </ChatMessageBubble>
      )}
      <ChatMessageBubble
        ref={hasText ? undefined : firstRef}
        group={hasText ? "last" : undefined}
        metadata={metadata}
        {...look}
      >
        <Photos photos={photos} />
      </ChatMessageBubble>
    </>
  );
}

/**
 * The choices the agent offers under its message. Choosing one closes the others, unless the agent made the
 * message changeable: then another may be chosen in its place until the agent closes the actions, once it has
 * applied the choice, and each change is listed under the buttons. In a lane's conversation (`inLane`), a choice the
 * agent marks primary shows as the others do until it is chosen, as the options of the prompt a lane waits on do, so
 * that among the lane's quiet rows only the owner's choice stands out.
 */
function Actions({ message, inLane }: { message: ChatMessage; inLane?: boolean }) {
  const m = useMessages();
  const choose = useChooseChatAction();
  const historyId = useId();
  if (message.actions.length === 0) return null;
  const chosen = message.chosen?.key ?? null;
  // Closed actions take no choice, nor does a message that is not changeable once one is chosen.
  const locked = message.actionsClosed !== null || (chosen !== null && !message.changeable);
  const labelOf = (key: string) => message.actions.find((action) => action.key === key)?.label ?? key;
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
                : locked
                  ? "ghost"
                  : chosen !== null
                    ? "secondary"
                    : action.style === "primary" && !inLane
                      ? "primary"
                      : action.style === "danger"
                        ? "destructive"
                        : "secondary"
            }
            aria-pressed={chosen === action.key}
            isDisabled={locked || chosen === action.key || choose.isPending}
            isLoading={choose.isPending && choose.variables?.key === action.key}
            changesData
            onClick={() => choose.mutate({ messageId: message.id, key: action.key, clientId: randomId() })}
          />
        ))}
      </div>
      {message.actionsClosed !== null && (
        <p className="flex items-center gap-1 text-xs text-muted-foreground">
          <Lock aria-hidden className="size-3 shrink-0" />
          {m.chat.choiceApplied}
        </p>
      )}
      {message.choices.length > 1 && (
        <div className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
          <p id={historyId} className="text-xs font-medium text-muted-foreground">
            {m.chat.choiceHistory}
          </p>
          <ol aria-labelledby={historyId} className="flex flex-col gap-0.5">
            {/* Each change after the first choice, from the choice it replaced, `choices[index]`. */}
            {message.choices.slice(1).map((choice, index) => (
              // The time first, so the changes line up under one another however their labels wrap.
              <li key={choice.choiceId} className="flex gap-1.5">
                <span className="shrink-0 whitespace-nowrap tabular-nums">
                  <Time at={choice.at} />
                </span>
                <span className="min-w-0 break-words-keep">
                  {fill(m.chat.choiceChange, { from: labelOf(message.choices[index].key), to: labelOf(choice.key) })}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {choose.isError && (
        <p role="alert" className="text-xs break-words-keep text-destructive">
          {breakAtHyphens(m.chat.chooseFailed(choose.error.message))}
        </p>
      )}
    </div>
  );
}

export const defaultAgent: ChatAgent = { name: "Dori", avatarUrl: null };

function AgentAvatar({ agent }: { agent: ChatAgent }) {
  return <Avatar size="md" name={agent.name} src={agent.avatarUrl ?? doriAvatar} tooltip={false} />;
}

/**
 * The agent writing a reply: bouncing dots in a bubble beside its avatar, over one line that says what the agent is
 * doing (`activity`), as a working lane's line says it (`activityLine`): the newest item's own words when it has
 * them, else the step it is on when it named one, or that it is typing when nobody said. A line longer than the
 * bubble's room ends in an ellipsis rather than wrapping.
 */
export function TypingMessage({
  agent,
  activity,
  bubbleRef,
}: {
  agent: ChatAgent;
  activity: ChatActivity | null;
  bubbleRef: Ref<HTMLDivElement>;
}) {
  const m = useMessages();
  const line = activity === null ? m.chat.typing : activityLine(activity, m);
  return (
    <Message sender="assistant" avatar={<AgentAvatar agent={agent} />}>
      <ChatMessageBubble
        ref={bubbleRef}
        metadata={
          <ChatMessageMetadata
            footer={
              // Astryx sizes the metadata to its content, which would take a line of text in one piece past the
              // bubble's column; the grid's minmax(0, 1fr) track asks no width of its own, so the line gets at most
              // the column's and ends in an ellipsis there.
              <span className="grid grid-cols-1">
                <span className="truncate">{line}</span>
              </span>
            }
          />
        }
      >
        <span role="status" aria-label={m.chat.agentWriting(agent.name)} className="flex h-5 items-center gap-1">
          <TypingDots className="size-1.5" />
        </span>
      </ChatMessageBubble>
    </Message>
  );
}

/**
 * A message the person sent, under the message it replies to, which `onShowMessage` shows, with a menu to copy it, to
 * reply to it, and to delete it unless it records a choice or a form's answers, which stay as the agent's message shows
 * them. The menu opens from its "More" button, a right-click, or a long-press. In a lane's conversation (`inLane`), a
 * choice is no bubble but one muted line on the agent's side, as the lane draws its agent's tool calls, and the
 * person's other answers take the muted bubble of their messages to the lane.
 */
function UserMessage({
  message,
  agent,
  highlighted,
  inLane,
  onShowTask,
  onShowMessage,
  onReply,
  onDelete,
}: {
  message: ChatMessage;
  agent: ChatAgent;
  highlighted: boolean;
  inLane?: boolean;
  onShowTask?: (id: TaskId) => void;
  onShowMessage?: (id: ChatMessageId) => void;
  onReply?: (message: ChatMessage) => void;
  onDelete?: (message: ChatMessage) => void;
}) {
  const m = useMessages();
  const menu = useMessageMenu();
  if (inLane && message.choiceOf !== null) {
    return (
      <Message sender="assistant" data-message-id={message.id}>
        <ChatMessageBubble variant="ghost" width="100%">
          {/* The classes of a tool call's row in the lane (`toolHeader` in lane-conversation.tsx). */}
          <p className="-mx-2 flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground">
            <CircleCheck aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 break-words-keep">
              {fill(m.chat.chose, { choice: <strong>{message.body}</strong> })}
            </span>
            <span className="shrink-0 whitespace-nowrap tabular-nums">
              <Time at={message.at} />
            </span>
          </p>
        </ChatMessageBubble>
      </Message>
    );
  }
  const { status, note } = receipt(message, m);
  const metadata = (
    <ChatMessageMetadata
      timestamp={<Time at={message.at} />}
      status={status}
      footer={note === null ? undefined : <span className={cn(message.overdue && "text-warning")}>{note}</span>}
    />
  );
  const text = copyText(message);
  const deletable = message.choiceOf === null;
  const words = text === null ? null : (
    <span className="whitespace-pre-wrap break-words-keep [&_button]:text-inherit">
      <PlainTaskText text={text} onShowTask={onShowTask} />
    </span>
  );
  return (
    <Message
      sender="user"
      data-message-id={message.id}
      data-highlighted={highlighted || undefined}
      className={cn(menuRow, highlightable)}
      {...menu.handlers}
    >
      <Bubbles
        content={
          message.choiceOf !== null ? (
            <span className="whitespace-pre-wrap break-words-keep">
              {fill(m.chat.chose, { choice: <strong>{message.body}</strong> })}
            </span>
          ) : message.replyTo != null ? (
            <>
              <ReplyQuote replyTo={message.replyTo} agent={agent} onShow={onShowMessage} className="mb-1 last:mb-0" />
              {words}
            </>
          ) : (
            words
          )
        }
        attachments={message.attachments}
        // In a lane's conversation, the muted bubble of the owner's messages to the lane rather than the chat's tint.
        className={inLane ? "bg-muted" : undefined}
        metadata={
          <span className="flex items-center justify-end gap-1">
            <MessageMenu message={message} text={text} menu={menu} onReply={onReply} onDelete={deletable ? onDelete : undefined} />
            {metadata}
          </span>
        }
      />
    </Message>
  );
}

/**
 * A message of the agent. A plain one has a menu to copy it or reply to it, opened as the person's own messages' is.
 * A card that asks for the person's answer has no menu: its bubbles are ghosts the column wide, as a lane draws its
 * agent's text, under a line in the attention tone that names it a decision, or with a form or no choices a request,
 * as the prompt a lane waits on is headed. A form shows its content inline (`FormContent`), Dori's decision the
 * decision dialog's question (`DecisionPanel`), which takes the answer in `place` while it is `open`, and Dori's
 * request its text, which the composer answers. A form's photos, such as the captures a lane asks the person to
 * approve, show above the form, under the line that names the card, in view on every tab, the review's and a closed
 * form's too, so the person sees them before answering; its other files stay under the form. Every other message shows
 * its photos in a bubble of their own after its content (`Bubbles`). In a lane's conversation (`inLane`) every message
 * of the agent is such a card of the task's thread among the lane's quiet rows, one with other choices too.
 */
function AgentMessage({
  message,
  agent,
  highlighted,
  growReply,
  inLane,
  place,
  open,
  onShowTask,
  onReply,
}: {
  message: ChatMessage;
  agent: ChatAgent | null;
  highlighted: boolean;
  growReply?: Ref<HTMLDivElement>;
  inLane?: boolean;
  place: ChatPlace | null;
  open: boolean;
  onShowTask?: (id: TaskId) => void;
  onReply?: (message: ChatMessage) => void;
}) {
  const m = useMessages();
  const menu = useMessageMenu();
  const decision = decisionOf(message);
  const card = inLane || message.form !== null || decision !== null || requestOf(message) !== null;
  const text =
    (message.body === "" || filesAlone(message)) && message.actions.length === 0 ? null : (
      <>
        {!filesAlone(message) && (
          <Suspense fallback={<span className="whitespace-pre-wrap break-words-keep">{breakAtHyphens(message.body)}</span>}>
            <Markdown source={message.body} variant="chat" className="text-inherit" onShowTask={onShowTask} />
          </Suspense>
        )}
        <Actions message={message} inLane={inLane} />
      </>
    );
  const content =
    message.form !== null ? (
      <FormContent message={message} state={message.form} />
    ) : decision !== null && place !== null ? (
      <DecisionPanel card={message} decision={decision} place={place} open={open} />
    ) : (
      text
    );
  const timestamp = <ChatMessageMetadata timestamp={<Time at={message.at} />} />;
  // A form's photos show in its card above the form rather than in a bubble of their own under its buttons.
  const formPhotos = message.form === null ? [] : message.attachments.filter(isImage);
  return (
    <Message
      sender="assistant"
      avatar={agent === null ? undefined : <AgentAvatar agent={agent} />}
      data-message-id={message.id}
      data-highlighted={highlighted || undefined}
      className={card ? highlightable : cn(menuRow, highlightable)}
      {...(card ? {} : menu.handlers)}
    >
      <Bubbles
        content={
          card ? (
            <>
              <p className={cn("flex items-center gap-1.5 text-xs font-medium", toneText.attention)}>
                <MessageCircleQuestion aria-hidden className="size-3.5 shrink-0" />
                {/* A card with neither buttons nor a form is Dori's request, which takes only words. */}
                {message.form !== null || message.actions.length === 0 ? m.chat.laneRequest : m.chat.laneDecision}
              </p>
              {formPhotos.length > 0 && (
                <div className="my-2">
                  <Photos photos={formPhotos} />
                </div>
              )}
              {content}
            </>
          ) : (
            content
          )
        }
        attachments={message.attachments.filter((attachment) => !formPhotos.includes(attachment))}
        metadata={
          card ? (
            timestamp
          ) : (
            <span className="flex items-center gap-1">
              {timestamp}
              <MessageMenu message={message} text={copyText(message)} menu={menu} onReply={onReply} />
            </span>
          )
        }
        firstRef={growReply}
        ghost={card}
      />
    </Message>
  );
}

/**
 * One message. It is memoized, so a render of the conversation that changes nothing of this message,
 * such as a keystroke in the draft or a new message after it, does not render it, nor parse its Markdown, again.
 * `growReply` is given to the reply alone, so the other messages' props stay the same. A lane's conversation shows the
 * cards of the task's thread and the owner's answers to them in its own tone instead (`inLane`): every card of the
 * agent as the chat shows a decision, a request or a form (`AgentMessage`), its choices quiet until one is chosen, a
 * choice as one muted line, and another answer in the muted bubble of the owner's messages to the lane.
 */
export const ConversationMessage = memo(function ConversationMessage({
  message,
  agent,
  highlighted,
  growReply,
  inLane,
  place,
  open,
  onShowTask,
  onShowMessage,
  onReply,
  onDelete,
}: {
  message: ChatMessage;
  /** Lane decisions show without the chat agent's avatar. */
  agent: ChatAgent | null;
  /** Whether a link jumped to it a moment ago. */
  highlighted: boolean;
  growReply?: Ref<HTMLDivElement>;
  /**
   * Draws the message as a lane's conversation (`LaneConversation`) shows the task's thread, in the lane's quiet tone
   * rather than the chat's; unset, as the chat and the task's thread show it.
   */
  inLane?: boolean;
  /**
   * Where Dori's decision card takes its answer in the person's own words, the same object from one render to the next
   * so that the memo holds; `null` shows such a card's text and choices instead.
   */
  place: ChatPlace | null;
  /** Whether a decision card takes answers here, as an open thread's or lane's does. */
  open: boolean;
  onShowTask?: (id: TaskId) => void;
  /** Shows the message a reply answers; its quote is plain text without it. */
  onShowMessage?: (id: ChatMessageId) => void;
  /** Starts a reply to the message, where one can be sent. */
  onReply?: (message: ChatMessage) => void;
  /** Asks before deleting the person's own message. */
  onDelete?: (message: ChatMessage) => void;
}) {
  switch (message.author) {
    case "system":
      return (
        <ChatSystemMessage data-message-id={message.id} data-highlighted={highlighted || undefined} className={highlightable}>
          {/* One item in Astryx's flex box, so a task link wraps with its sentence. */}
          <span className="text-center break-words-keep">
            <PlainTaskText text={message.body} onShowTask={onShowTask} />
          </span>
        </ChatSystemMessage>
      );
    case "agent":
      return (
        <AgentMessage
          message={message}
          agent={agent}
          highlighted={highlighted}
          growReply={growReply}
          inLane={inLane}
          place={place}
          open={open}
          onShowTask={onShowTask}
          onReply={onReply}
        />
      );
    case "user":
      return (
        <UserMessage
          message={message}
          agent={agent ?? defaultAgent}
          highlighted={highlighted}
          inLane={inLane}
          onShowTask={onShowTask}
          onShowMessage={onShowMessage}
          onReply={onReply}
          onDelete={onDelete}
        />
      );
  }
});

/**
 * The messages, the `reply` among them taking the typing dots' place: `growReply` gets its first bubble.
 * The `highlighted` one is the one a link jumped to. With `onShowTask`, the task numbers in their text link to
 * their tasks. `onShowMessage` shows the message a reply answers, `onReply` starts a reply to one while the place is
 * `open`, and `onDelete` asks before deleting one of the person's own messages; the three stay the same functions from
 * one render to the next so that the messages' memo holds. Dori's decision cards take their answers in `place` while it
 * is `open`.
 */
export function Messages({
  agent,
  messages,
  place,
  open,
  reply,
  growReply,
  highlighted,
  onShowTask,
  onShowMessage,
  onReply,
  onDelete,
}: {
  agent: ChatAgent;
  messages: readonly ChatMessage[];
  place: ChatPlace;
  open: boolean;
  reply: number | null;
  growReply: Ref<HTMLDivElement>;
  highlighted: ChatMessageId | null;
  onShowTask?: (id: TaskId) => void;
  onShowMessage: (id: ChatMessageId) => void;
  onReply: (message: ChatMessage) => void;
  onDelete: (message: ChatMessage) => void;
}) {
  // One object while the place stays the same, which the messages' memo compares.
  const shownPlace = useMemo(() => place, [place.channel, place.thread]);
  // The form's card shows it was answered; the stored message carries the answer to the agent.
  return messages.filter((message) => message.formOf === null).map((message) => (
    <ConversationMessage
      key={message.id}
      message={message}
      agent={agent}
      place={shownPlace}
      open={open}
      highlighted={message.id === highlighted}
      growReply={message.id === reply ? growReply : undefined}
      onShowTask={onShowTask}
      onShowMessage={onShowMessage}
      onReply={open ? onReply : undefined}
      onDelete={onDelete}
    />
  ));
}

/** Whether the agent is writing in `place`: the chat's answer, then its chat-typing events
 * for that place. While it writes, this is the number of the stretch of typing, which grows each time the
 * typing stops, so typing that stopped and started again between two renders still shows as a new stretch. */
export function useTyping(place: ChatPlace, initial: Timestamp | null | undefined): number | null {
  const [{ until, stretch }, setTyping] = useState<{ until: Timestamp | null; stretch: number }>({ until: null, stretch: 0 });
  const setUntil = (until: Timestamp | null) =>
    setTyping(({ stretch }) => ({ until, stretch: until === null ? stretch + 1 : stretch }));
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
  return until !== null && until > Math.max(now, Date.now() / 1000) ? stretch : null;
}

/** What the agent is doing, the same in every place: the chat's answer, then its chat-activity events. */
export function useActivity(initial: ChatActivity | null | undefined): ChatActivity | null {
  const [activity, setActivity] = useState<ChatActivity | null>(null);
  useEffect(() => setActivity(initial ?? null), [initial]);
  useEffect(() => {
    const listening = events.chatActivity.listen((event) => setActivity(event.payload.activity));
    return () => void listening.then((unlisten) => unlisten());
  }, []);
  return activity;
}

export type Size = { width: number; height: number };

export const size = (element: HTMLElement): Size => ({ width: element.offsetWidth, height: element.offsetHeight });

/** How long the typing dots wait, once the agent stops writing, for its reply to load and take their place. */
const REPLY_WAIT_MS = 4000;
/** How long the dots' bubble takes to grow into the reply. */
const GROW_MS = 260;

/**
 * The typing dots and the reply they turn into. The server stops the agent's typing as the agent posts, a
 * moment before the reply loads, so the dots stay until the next agent message comes, or for REPLY_WAIT_MS
 * when the agent stopped without writing. That message is the reply, shown in the dots' place. The stretch of
 * typing the dots began with (`useTyping`) belongs to it, so the dots come back only once typing stops and starts
 * again: at once when it already did while the reply loaded, as for an answer that goes on in another message.
 */
export function useTypingReply(typing: number | null, newestAgent: number | undefined) {
  const [dots, setDots] = useState<{ before: number | undefined; typing: number; stopped: boolean } | null>(null);
  const [reply, setReply] = useState<{ id: number; typing: number | null } | null>(null);
  const stopped = typing === null;
  if (dots !== null && newestAgent !== undefined && newestAgent !== dots.before) {
    setDots(null);
    setReply({ id: newestAgent, typing: dots.typing });
  } else if (reply !== null && reply.typing !== null && stopped) {
    setReply({ ...reply, typing: null });
  } else if (dots !== null) {
    if (dots.stopped !== stopped) setDots({ ...dots, stopped });
  } else if (typing !== null && typing !== reply?.typing) {
    setDots({ before: newestAgent, typing, stopped: false });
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
export function grow(bubble: HTMLElement, from: Size, follow: () => void) {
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
