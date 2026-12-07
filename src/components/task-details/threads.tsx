import { useMessages } from "@/lib/i18n";
import { useContext } from "react";
import { taskName } from "@/components/chat/composer";
import { ShowThreadInChat } from "@/components/chat/conversation";
import { ThreadStatusBadge } from "@/components/chat/place-list";
import { useDoriConnected } from "@/components/dori-config-panel";
import { DetailField } from "@/components/task-common";
import type { Task } from "@/lib/bindings";
import { useChatChannels, useChatThreads } from "@/lib/queries";

/**
 * The chat thread that follows the task, listed with its channel, status and unread count; its name opens
 * the chat with that thread selected. A task has one thread, which the agent opens (or the chat, when the
 * task is opened there); left out while the task has none. Shown only while Dori is connected, like the chat itself.
 */
export function TaskThreads({ task }: { task: Task }) {
  const m = useMessages();
  const doriConnected = useDoriConnected();
  const threads = useChatThreads({ taskId: task.id });
  const channels = useChatChannels();
  const showThread = useContext(ShowThreadInChat);
  const list = threads.data ?? [];
  const channelName = (id: number) => channels.data?.find((channel) => channel.id === id)?.name ?? String(id);
  if (doriConnected !== true || list.length === 0) return null;
  const name = taskName(task);

  return (
    <DetailField label={m.details.threads.count(list.length)}>
      <ul aria-label={m.details.threads.ofTask(task.id)} className="flex flex-col gap-1">
        {list.map((thread) => (
          <li key={thread.id} className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              className="min-w-0 truncate text-left text-sm hover:underline"
              onClick={() => showThread?.(thread)}
            >
              {name}
            </button>
            <span className="shrink-0 text-muted-foreground">{`#${channelName(thread.channelId)}`}</span>
            <ThreadStatusBadge status={thread.status} />
            {thread.unread > 0 && (
              <span className="shrink-0 font-medium text-primary">{m.details.threads.unread(thread.unread)}</span>
            )}
          </li>
        ))}
      </ul>
    </DetailField>
  );
}
