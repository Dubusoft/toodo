import { useContext, useEffect } from "react";
import { MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/button";
import { taskName } from "@/components/chat/composer";
import { Conversation, MentionInChat, type MessageJump } from "@/components/chat/conversation";
import { useDoriConnected } from "@/components/dori-config-panel";
import { showTaskThread } from "@/components/lane-view";
import type { ChatThread, TaskId } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { useCreateChatThread, useTasks } from "@/lib/queries";
import { awaitsAnswer } from "@/lib/task-chats";
import { showChat } from "@/web/activity";

/**
 * A task's reports and decisions in its lane area: the task's chat thread, where Dori posts the lane's reports and the
 * decisions and requests it waits on, with their answer buttons, and where the owner asks and answers, as the chat
 * shows a thread (`Conversation`) and marking what it shows read. A finished task's thread is read only, unless it
 * still waits on an answer, which the owner must be able to give, and offers to follow the task up in a channel
 * instead (`MentionInChat`); a closed thread is read only too. While it
 * shows it tells the server so (`showChat`), which then sends this device no notification of a message there.
 */
export function TaskThread({ task: id, thread, jump }: { task: TaskId; thread: ChatThread; jump: MessageJump | null }) {
  const task = useTasks([id]).data?.find((candidate) => candidate.id === id);
  const mentionInChat = useContext(MentionInChat);
  useEffect(() => {
    showChat({ channel: thread.channelId, thread: thread.id });
    return () => showChat(null);
  }, [thread.channelId, thread.id]);
  const finished = task?.status === "done" && !awaitsAnswer(thread);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Conversation
        key={thread.id}
        place={{ thread: thread.id }}
        label={task === undefined ? thread.title : taskName(task)}
        open={thread.status === "open" && !finished}
        jump={jump}
        onMention={finished && mentionInChat !== null ? (channel) => mentionInChat(id, channel) : undefined}
      />
    </div>
  );
}

/**
 * Offers to write to Dori about a task that has no thread yet, in its lane area's place: it opens the task's thread in
 * the default room, as Dori does with the task's first lane, and shows it there (`showTaskThread`). Only while Dori is
 * connected, which answers there, and for an unfinished task, as a finished one's thread takes no messages.
 */
export function WriteToDori({ task: id }: { task: TaskId }) {
  const m = useMessages();
  const doriConnected = useDoriConnected();
  const task = useTasks([id]).data?.find((candidate) => candidate.id === id);
  const createThread = useCreateChatThread();
  if (doriConnected !== true || task === undefined || task.status === "done") return null;
  return (
    <li className="flex flex-col items-end gap-1 px-4 pt-2">
      <Button
        size="sm"
        variant="secondary"
        icon={<MessageSquarePlus />}
        label={m.details.lane.writeToDori}
        isDisabled={createThread.isPending}
        onClick={() =>
          createThread.mutate(
            { title: taskName(task).slice(0, 200), taskId: task.id },
            { onSuccess: () => showTaskThread(task.id) },
          )
        }
      />
      {createThread.error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(createThread.error, m)}
        </p>
      )}
    </li>
  );
}
