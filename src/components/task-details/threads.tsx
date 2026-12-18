import { useContext, useEffect } from "react";
import { taskName } from "@/components/chat/composer";
import { Conversation, MentionInChat, type MessageJump } from "@/components/chat/conversation";
import type { ChatThread, TaskId } from "@/lib/bindings";
import { useTasks } from "@/lib/queries";
import { finishedThread } from "@/lib/task-chats";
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
  const finished = finishedThread(task, thread);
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
