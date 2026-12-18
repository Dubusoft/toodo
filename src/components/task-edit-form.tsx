import { useMessages } from "@/lib/i18n";
import { useState, type FormEvent } from "react";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import { DiscardConfirm, useDiscardGuard } from "@/components/discard-guard";
import { MarkdownEditor } from "@/components/markdown-editor";
import type { Task, TaskType } from "@/lib/bindings";
import { useUpdateTask } from "@/lib/queries";
import { errorMessage } from "@/lib/error-messages";
import { formatLabels, type MissingPlanField, parseLabels } from "@/lib/plan";
import { taskTypeOptions } from "@/components/task-common";
import { AutopilotField, type PlanDraft, planEstimate, PlanFields } from "@/components/plan-fields";
import {
  type CriterionDraft,
  criterionDraft,
  criterionInputs,
  targetProblem,
  CriteriaEditor,
} from "@/components/criteria-editor";


export function TaskEditForm({
  task,
  focusPlan,
  onDone,
}: {
  task: Task;
  /** The plan field that takes the focus instead of the title, e.g. when adding a missing estimate. */
  focusPlan?: MissingPlanField;
  onDone: () => void;
}) {
  const updateTask = useUpdateTask();
  const m = useMessages();
  const [taskType, setTaskType] = useState<TaskType>(task.taskType);
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description);
  const [initialPlan] = useState<PlanDraft>(() => ({
    estimate: task.estimate === null ? "" : String(task.estimate.amount),
    estimateUnit: task.estimate?.unit ?? "hours",
    dueDate: task.dueDate ?? "",
    labels: formatLabels(task.labels),
  }));
  const [plan, setPlan] = useState<PlanDraft>(initialPlan);
  const [autopilot, setAutopilot] = useState(task.autopilot);
  const labelsChanged = formatLabels(parseLabels(plan.labels)) !== formatLabels(task.labels);
  const [initialCriteria] = useState(() => task.criteria.map((criterion) => criterionDraft(criterion)));
  const [criteria, setCriteria] = useState<CriterionDraft[]>(initialCriteria);
  const estimate = planEstimate(plan);
  // Unchanged criteria are not sent, so a save never touches the ones checked so far.
  const criteriaChanged =
    JSON.stringify(criterionInputs(criteria)) !== JSON.stringify(criterionInputs(initialCriteria));
  const criteriaInvalid = criteria.some((draft) => targetProblem(draft, m) !== null);
  // The timeline asks before closing a details sheet whose edit form is marked dirty.
  const dirty =
    taskType !== task.taskType ||
    title !== task.title ||
    description !== task.description ||
    plan.estimate !== initialPlan.estimate ||
    plan.estimateUnit !== initialPlan.estimateUnit ||
    plan.dueDate !== initialPlan.dueDate ||
    plan.labels !== initialPlan.labels ||
    autopilot !== task.autopilot ||
    criteriaChanged;
  const guard = useDiscardGuard(dirty, onDone, updateTask.isPending);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Astryx fields do not set the native `required`, so a blank title is refused here.
    if (estimate === undefined || criteriaInvalid || title.trim() === "") return;
    updateTask.mutate(
      {
        status: null,
        id: task.id,
        taskType,
        title: title.trim(),
        description: description.trim(),
        estimate,
        dueDate: plan.dueDate || null,
        labels: labelsChanged ? parseLabels(plan.labels) : null,
        // Sent only when changed, so a save keeps when the task was marked.
        autopilot: autopilot !== task.autopilot ? autopilot : null,
        // The criteria of a done task cannot change.
        criteria: criteriaChanged && task.status !== "done" ? criterionInputs(criteria) : null,
      },
      { onSuccess: onDone },
    );
  }

  return (
    <form
      onSubmit={submit}
      aria-label={m.details.edit.form(task.id)}
      data-dirty={dirty || undefined}
      className="flex flex-col gap-1 max-md:gap-2"
      onKeyDown={guard.onKeyDown}
    >
      {/* On a phone, the title takes a line of its own so a long one stays readable. */}
      <div className="flex flex-wrap gap-2">
        <Selector
          label={m.details.edit.type(task.id)}
          isLabelHidden
          // Wide enough for the longest type in every locale ("Code cleanup", "New feature").
          width={144}
          options={taskTypeOptions(m)}
          value={taskType}
          onChange={(type) => setTaskType(type as TaskType)}
        />
        <TextInput
          containerClassName="min-w-0 flex-1 max-md:order-first max-md:basis-full"
          label={m.details.edit.title(task.id)}
          isLabelHidden
          value={title}
          onChange={setTitle}
          hasAutoFocus={focusPlan === undefined}
        />
      </div>
      <MarkdownEditor
        label={m.details.edit.description(task.id)}
        placeholder={m.details.edit.descriptionHint}
        value={description}
        onChange={setDescription}
      />
      <PlanFields suffix={m.details.edit.taskSuffix(task.id)} plan={plan} onChange={setPlan} autoFocus={focusPlan} />
      <AutopilotField suffix={m.details.edit.taskSuffix(task.id)} checked={autopilot} onChange={setAutopilot} />
      {task.status !== "done" && (
        <div className="flex flex-col gap-1 border-t pt-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="font-medium text-muted-foreground">{m.details.edit.criteria}</span>
          </div>
          <CriteriaEditor taskId={task.id} criteria={criteria} onChange={setCriteria} />
        </div>
      )}
      {guard.asking ? (
        <DiscardConfirm
          label={m.details.edit.discard(task.id)}
          question={m.details.edit.discardQuestion(task.id)}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <div className="flex gap-1 max-md:gap-2">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="max-md:min-h-11"
            label={updateTask.isPending ? m.details.actions.saving : m.common.save}
            isDisabled={updateTask.isPending || estimate === undefined || criteriaInvalid || title.trim() === ""}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={m.details.actions.discard}
            onClick={guard.request}
          />
        </div>
      )}
      {updateTask.isError && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(updateTask.error, m)}
        </p>
      )}
    </form>
  );
}
