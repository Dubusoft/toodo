import { useState } from "react";
import { ArrowLeft, Lock, RotateCcw, X } from "lucide-react";
import { IconButton } from "@/components/button";
import { decisionFill, DecisionFlag, NameForm, ThreadStatusBadge } from "@/components/chat/place-list";
import { ChannelActions } from "@/components/chat/dialogs";
import type { ChatChannel, ChatThread, ChatThreadStatus, TaskId } from "@/lib/bindings";
import { useUpdateChatChannel, useUpdateChatThread } from "@/lib/queries";
import { awaitsAnswer } from "@/lib/task-chats";
import { fill, useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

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
 * The conversation's header, one row: back to the list (narrow), the name of the shown channel or
 * thread, what can be done to it, and the chat's close button.
 */
export function PlaceHeader({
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
