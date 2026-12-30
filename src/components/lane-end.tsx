import { useState } from "react";
import { Power } from "lucide-react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@/components/button";
import { laneStatus, laneWaits } from "@/components/lane-status";
import type { LaneEndReply, Task, TaskId } from "@/lib/api";
import { useMessages } from "@/lib/i18n";
import { useTasks } from "@/lib/queries/tasks";
import type { SupervisorLane } from "@/lib/supervisor-status";
import type { Messages } from "@/locales/en";
import { endLane } from "@/web/lane-terminal";

/** How End lane went: the server's reply, or the error its request ran into. */
export type LaneEnding = LaneEndReply | Error;

/**
 * What ending `lane` does to its task, by the server's rule (`stopEndedTask`): a task linked to the lane that is not
 * done, and that no other of the open `lanes` works on, is paused and taken off agent auto-start. `task` is undefined
 * until it loads.
 */
function taskOutcome(lane: SupervisorLane, lanes: readonly SupervisorLane[], task: Task | undefined, m: Messages): string {
  const t = m.details.lane.endOutcome;
  const id = lane.task;
  if (id === null) return t.noTask;
  if (lanes.some((other) => other.key !== lane.key && other.task === id && laneStatus(other) !== "closed")) return t.taskInOtherLane(id);
  if (task === undefined) return t.taskIfOpen(id);
  if (task.status === "done" || !task.refs.includes(`lane:${lane.key}`)) return t.taskStays(id);
  if (task.status === "planned" && task.wait === null) return task.autopilot ? t.taskOffAutopilot(id) : t.taskStays(id);
  return task.autopilot ? t.taskPausedOffAutopilot(id) : t.taskPaused(id);
}

/** Asks the owner to confirm the end of `lane`, saying what becomes of its agent, task, pull request, and work. */
function EndLaneDialog({
  lane,
  lanes,
  pending,
  onClose,
  onConfirm,
}: {
  lane: SupervisorLane;
  lanes: readonly SupervisorLane[];
  pending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const m = useMessages();
  const t = m.details.lane;
  const task = useTasks([lane.task as TaskId | null]).data?.find(({ id }) => id === lane.task);
  const status = laneStatus(lane);
  const claimed = status === "done-claimed" || status === "verified-done";
  // A lane whose agent never opened a session, such as one nobody typed in yet, has no conversation to read.
  const outcomes = [
    lane.omoSession === undefined ? t.endOutcome.agent : `${t.endOutcome.agent} ${t.endOutcome.conversation}`,
    taskOutcome(lane, lanes, task, m),
    ...(laneWaits(lane) ? [] : [claimed ? `${t.endOutcome.pullRequest} ${t.endOutcome.merged}` : t.endOutcome.pullRequest]),
    t.endOutcome.work,
  ];
  return (
    <AlertDialog
      isOpen
      onOpenChange={(isOpen) => !isOpen && !pending && onClose()}
      title={t.endLaneTitle}
      description={outcomes.join("\n\n")}
      className="break-words-keep whitespace-pre-line"
      actionLabel={pending ? t.endingLane : t.endLane}
      cancelLabel={m.common.cancel}
      isActionLoading={pending}
      onAction={onConfirm}
    />
  );
}

/**
 * The button that ends open `lane`, one of the open `lanes`, once its owner confirms it, whatever opened the lane and
 * whether or not its agent still runs. `onEnding` hears how the request went, and `null` as a new one is sent.
 */
export function EndLaneButton({
  lane,
  lanes,
  onEnding,
}: {
  lane: SupervisorLane;
  lanes: readonly SupervisorLane[];
  onEnding: (ending: LaneEnding | null) => void;
}) {
  const t = useMessages().details.lane;
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const end = async () => {
    onEnding(null);
    setPending(true);
    const ending = await endLane(lane.key, lane.task).catch((error: unknown) =>
      error instanceof Error ? error : new Error(String(error)),
    );
    setPending(false);
    setConfirming(false);
    onEnding(ending);
  };
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        className="shrink-0 max-md:min-h-11"
        label={t.endLane}
        icon={<Power />}
        changesData
        isDisabled={pending}
        onClick={() => setConfirming(true)}
      />
      {/* Mounted only while shown: a closed dialog stays in the page as a modal, which pauses the single-key shortcuts. */}
      {confirming && (
        <EndLaneDialog
          lane={lane}
          lanes={lanes}
          pending={pending}
          onClose={() => setConfirming(false)}
          onConfirm={() => void end()}
        />
      )}
    </>
  );
}
