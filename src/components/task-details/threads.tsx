import { useMessages } from "@/lib/i18n";
import { useContext, useState } from "react";
import { taskName } from "@/components/chat/composer";
import { Conversation, MentionInChannel } from "@/components/chat/conversation";
import { ThreadActions } from "@/components/chat/place-header";
import { ThreadStatusBadge } from "@/components/chat/place-list";
import { useDoriConnected } from "@/components/dori-config-panel";
import { DetailField } from "@/components/task-common";
import type { ChatThreadId, Task } from "@/lib/bindings";
import { useChatChannels, useChatThreads } from "@/lib/queries";
import { cn } from "@/lib/utils";

/**
 * The chat thread that follows the task, opening its conversation in place. A task has one
 * thread, which the agent opens (or the chat, when the task is opened there); left out while
 * the task has none. A finished task's thread takes no more messages: it offers a mention of the
 * task in the channel instead, as in the chat. Shown only while Dori is connected, like the chat itself.
 */
export function TaskThreads({ task }: { task: Task }) {
  const m = useMessages();
  const doriConnected = useDoriConnected();
  const threads = useChatThreads({ taskId: task.id });
  const channels = useChatChannels();
  const [shown, setShown] = useState<ChatThreadId | null>(null);
  const mentionInChannel = useContext(MentionInChannel);
  const finished = task.status === "done";
  const list = threads.data ?? [];
  const channelName = (id: number) => channels.data?.find((channel) => channel.id === id)?.name ?? String(id);
  if (doriConnected !== true || list.length === 0) return null;
  const name = taskName(task);

  return (
    <DetailField label={m.details.threads.count(list.length)}>
      <ul aria-label={m.details.threads.ofTask(task.id)} className="flex flex-col gap-1">
        {list.map((thread) => {
          const open = shown === thread.id;
          return (
            <li key={thread.id} className="flex flex-col gap-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-expanded={open}
                  className={cn("min-w-0 truncate text-left text-sm hover:underline", open && "font-semibold")}
                  onClick={() => setShown(open ? null : thread.id)}
                >
                  {name}
                </button>
                <span className="shrink-0 text-muted-foreground">{`#${channelName(thread.channelId)}`}</span>
                <ThreadStatusBadge status={thread.status} />
                {thread.unread > 0 && (
                  <span className="shrink-0 font-medium text-primary">{m.details.threads.unread(thread.unread)}</span>
                )}
                {open && (
                  <span className="ml-auto flex shrink-0">
                    <ThreadActions thread={thread} />
                  </span>
                )}
              </div>
              {open && (
                <div className="flex h-80 flex-col overflow-hidden rounded-md border">
                  <Conversation
                    key={thread.id}
                    place={{ thread: thread.id }}
                    label={name}
                    open={thread.status === "open" && !finished}
                    onMention={finished && mentionInChannel !== null ? (channel) => mentionInChannel(task.id, channel) : undefined}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </DetailField>
  );
}
