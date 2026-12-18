import { useState } from "react";
import { ArrowLeft, Search, X } from "lucide-react";
import { IconButton } from "@/components/button";
import { decisionFill, DecisionFlag, NameForm, ThreadStatusBadge } from "@/components/chat/place-list";
import { ChannelActions } from "@/components/chat/dialogs";
import type { ChatChannel, ChatThread } from "@/lib/bindings";
import { useUpdateChatChannel } from "@/lib/queries";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/**
 * The conversation's header, one row: back to the list (narrow), the decision mark that opens the
 * longest waiting of the other threads waiting on an answer, the name of the shown channel or thread,
 * the search of every message (narrow, where the list hides with the search button of its header),
 * what can be done to the channel, and the chat's close button. The chat lists no threads, so the
 * decision mark is how one waiting on an answer is reached from the chat; a shown thread is one that
 * follows no task (a sticky note's question), named with its channel, and offers no actions: the
 * agent opens and closes it.
 */
export function PlaceHeader({
  channel,
  thread,
  threadLabel,
  waiting,
  onBack,
  onSearch,
  onClose,
  onOpenWaiting,
}: {
  channel: ChatChannel | undefined;
  thread: ChatThread | undefined;
  threadLabel: string;
  /** The threads other than the shown one that wait on an answer, the longest waiting first. */
  waiting: readonly ChatThread[];
  onBack: () => void;
  onSearch: () => void;
  onClose: () => void;
  onOpenWaiting: (thread: ChatThread) => void;
}) {
  const m = useMessages();
  const rename = useUpdateChatChannel();
  const [renaming, setRenaming] = useState(false);
  // On a phone it is a 44 px touch target at the top of the screen, so its focus ring is drawn inside it. It overhangs
  // the header by a pixel instead of growing it, so the header stays 44 px like the channel list's.
  const close = (
    <IconButton
      variant="ghost"
      size="sm"
      className="max-md:-my-px max-md:min-h-11 max-md:min-w-11 max-md:[--focus-outline-offset:-3px]"
      label={m.chat.close}
      icon={<X />}
      onClick={onClose}
    />
  );
  if (renaming && channel !== undefined && thread === undefined) {
    return (
      <div className="flex min-h-11 shrink-0 items-center gap-1 border-b px-1">
        {/* The form's input and buttons share one row; an error wraps under them. */}
        <div className="min-w-0 flex-1 [&>form]:flex-row [&>form]:flex-wrap [&>form]:items-center [&>form>*:first-child]:min-w-0 [&>form>*:first-child]:flex-1 [&>form>p]:order-last [&>form>p]:basis-full">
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
  const statusLine = thread?.statusLine ?? null;
  return (
    <div className="relative flex min-h-11 shrink-0 items-center gap-1 border-b px-2 pointer-coarse:gap-5">
      <span className="flex @2xl:hidden">
        <IconButton variant="ghost" size="sm" label={m.chat.channels} icon={<ArrowLeft />} onClick={onBack} />
      </span>
      {waiting.length > 0 && (
        <button
          type="button"
          title={m.chat.openWaiting(waiting.length)}
          aria-label={m.chat.openWaiting(waiting.length)}
          className={cn(
            "flex shrink-0 cursor-pointer items-center gap-0.5 rounded-full px-1.5 py-0.5 text-xs font-bold hover:brightness-95 pointer-coarse:min-h-8",
            decisionFill,
          )}
          onClick={() => onOpenWaiting(waiting[0])}
        >
          <DecisionFlag />
          {waiting.length > 9 ? "9+" : waiting.length}
        </button>
      )}
      {/* Narrow, the title and where the thread is stack in two lines; wide, they share the row and where the thread is takes at most part of it. */}
      <div className="flex min-w-0 flex-1 flex-col justify-center px-1 @2xl:flex-row @2xl:items-center @2xl:justify-start @2xl:gap-1.5">
        <div className="flex min-w-0 flex-col">
          <h3 className="flex min-w-0 items-center gap-1.5 text-sm font-semibold leading-tight">
            <span className="min-w-0 truncate">{thread !== undefined ? threadLabel : channel === undefined ? null : `#${channel.name}`}</span>
            {thread !== undefined && <ThreadStatusBadge status={thread.status} />}
          </h3>
          {/* What the work in the thread is doing now, one line under its title; the whole line shows on hover. */}
          {statusLine !== null && (
            <p className="min-w-0 truncate text-xs leading-tight text-muted-foreground" title={statusLine}>
              <span className="sr-only">{`${m.chat.threadStatusLine}: `}</span>
              {statusLine}
            </p>
          )}
        </div>
        {thread !== undefined && channel !== undefined && (
          <p className="flex max-w-full shrink-0 items-center gap-1 whitespace-nowrap text-xs leading-tight text-muted-foreground @2xl:max-w-[45%]">
            <span className="min-w-0 truncate">{m.chat.inChannel(channel.name)}</span>
          </p>
        )}
      </div>
      <span className="flex @2xl:hidden">
        <IconButton variant="ghost" size="sm" label={m.chat.searchMessages} icon={<Search />} onClick={onSearch} />
      </span>
      {thread === undefined && channel !== undefined && (
        <ChannelActions
          channel={channel}
          onRename={() => {
            rename.reset();
            setRenaming(true);
          }}
        />
      )}
      {close}
    </div>
  );
}
