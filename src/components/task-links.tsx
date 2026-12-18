import { createContext, Fragment, useContext, type ReactNode } from "react";

import { breakAtHyphens } from "@/components/break-at-hyphens";
import { ShowMessageInChat } from "@/components/chat/conversation";
import type { Task, TaskId } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { useTasks } from "@/lib/queries";
import {
  isMessageRef,
  plainTaskTextParts,
  taskIdsOf,
  type MessageRef,
  type TaskNumber,
  type TaskTextPart,
} from "@/lib/task-links";

interface Scope {
  tasks: ReadonlyMap<TaskId, Task>;
  onShowTask: (id: TaskId) => void;
}

const TaskLinkScope = createContext<Scope | null>(null);

// A link in running text that opens something in the app: a button drawn as a link, whose target reaches 44px
// under a finger without moving the text around it, and whose text, such as a long address, wraps as text does.
const inlineLink =
  "relative inline text-left text-primary underline underline-offset-2 hover:no-underline focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-11 pointer-coarse:before:min-w-full pointer-coarse:before:-translate-1/2";

/** Loads the tasks `ids` name, so the `TaskNumberLink`s under it link to the ones that exist. */
export function TaskLinks({
  ids,
  onShowTask,
  children,
}: {
  ids: readonly TaskId[];
  onShowTask: (id: TaskId) => void;
  children: ReactNode;
}) {
  const loaded = useTasks(ids).data ?? [];
  const tasks = new Map(loaded.filter((task) => ids.includes(task.id)).map((task) => [task.id, task]));
  return <TaskLinkScope.Provider value={{ tasks, onShowTask }}>{children}</TaskLinkScope.Provider>;
}

/** A task number as a link that opens its task, or as text while that task is not known to exist. */
export function TaskNumberLink({ number }: { number: TaskNumber }) {
  const m = useMessages();
  const scope = useContext(TaskLinkScope);
  const task = scope?.tasks.get(number.id);
  if (scope === null || task === undefined) return number.text;
  const label = m.app.openTaskNumber(task.id, task.title);
  return (
    <button type="button" title={label} aria-label={label} onClick={() => scope.onShowTask(task.id)} className={inlineLink}>
      {number.text}
    </button>
  );
}

/** A reference to a chat message as a link that opens the chat at it, or as text where the app provides no chat. */
export function MessageRefLink({ reference, children = reference.text }: { reference: MessageRef; children?: ReactNode }) {
  const m = useMessages();
  const showMessage = useContext(ShowMessageInChat);
  if (showMessage === null) return children;
  return (
    <button type="button" title={m.chat.openMessage} onClick={() => showMessage(reference)} className={inlineLink}>
      {children}
    </button>
  );
}

function Parts({ parts }: { parts: readonly TaskTextPart[] }) {
  return parts.map((part, index) => (
    <Fragment key={index}>
      {typeof part === "string" ? (
        breakAtHyphens(part)
      ) : isMessageRef(part) ? (
        <MessageRefLink reference={part} />
      ) : (
        <TaskNumberLink number={part} />
      )}
    </Fragment>
  ));
}

/** Plain text with its task numbers and references to chat messages linked; other web addresses in it stay text. */
export function PlainTaskText({ text, onShowTask }: { text: string; onShowTask?: (id: TaskId) => void }) {
  const parts = plainTaskTextParts(text);
  const ids = taskIdsOf(parts);
  if (onShowTask === undefined || ids.length === 0) return parts.some(isMessageRef) ? <Parts parts={parts} /> : breakAtHyphens(text);
  return (
    <TaskLinks ids={ids} onShowTask={onShowTask}>
      <Parts parts={parts} />
    </TaskLinks>
  );
}
