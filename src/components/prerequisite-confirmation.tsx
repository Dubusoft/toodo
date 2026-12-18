import { useMessages } from "@/lib/i18n";
import { Pause } from "lucide-react";
import { Button } from "@/components/button";
import { escapeCloses } from "@/components/workspace-list";
import type { TaskId } from "@/lib/bindings";
import { tonePanel } from "@/lib/status-styles";
import { cn } from "@/lib/utils";

/** Asks before adding a prerequisite that pauses the started task `taskId`. */
export function PrerequisiteConfirmation({
  taskId,
  prerequisite,
  pending,
  onConfirm,
  onCancel,
}: {
  taskId: TaskId;
  /** How the prerequisite is shown, e.g. "#3". */
  prerequisite: string;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const m = useMessages();
  return (
    <div
      role="group"
      aria-label={m.tasks.confirmPrerequisite(taskId)}
      className={cn("flex flex-wrap items-center gap-2 rounded-md px-2 py-1.5 text-xs", tonePanel.attention)}
      onKeyDown={escapeCloses(onCancel, pending)}
    >
      {/* The buttons move below the hint before it gets too narrow to read, together and to the right. */}
      <span className="min-w-0 flex-1 basis-56 break-words-keep">
        {m.tasks.confirmPrerequisiteHint(taskId, prerequisite)}
      </span>
      <div className="ms-auto flex shrink-0 gap-2">
        <Button
          size="sm"
          variant="primary"
          icon={<Pause />}
          label={m.tasks.pauseAndAdd}
          isLoading={pending}
          onClick={onConfirm}
          className="max-md:min-h-11"
        />
        <Button
          size="sm"
          variant="ghost"
          label={m.tasks.back}
          autoFocus
          // Back cannot stop a pause under way; busy rather than disabled, it keeps the focus it took on mount.
          isLoading={pending}
          onClick={onCancel}
          className="max-md:min-h-11"
        />
      </div>
    </div>
  );
}
