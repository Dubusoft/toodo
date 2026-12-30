import type { Task } from "@/lib/bindings";
import { DetailSection } from "@/components/task-common";
import { TaskAttachments } from "@/components/task-details/attachments";
import { TaskDocuments } from "@/components/task-details/documents";
import { TaskRefs } from "@/components/task-details/fields";
import { useMessages } from "@/lib/i18n";

/** What the work on a task produced, in one place: its pull requests and other links, its documents, and its files. */
export function TaskResults({ task }: { task: Task }) {
  const m = useMessages();
  return (
    <DetailSection label={m.details.fields.results}>
      <TaskRefs task={task} />
      <TaskDocuments task={task} />
      <TaskAttachments task={task} />
    </DetailSection>
  );
}
