import { useMessages } from "@/lib/i18n";
import { useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button } from "@/components/button";
import { Collapse, CollapseChevron } from "@/components/collapse";
import { CollapsibleForm } from "@/components/collapsible-form";
import { MarkdownEditor } from "@/components/markdown-editor";
import type { TaskType, Workspace } from "@/lib/bindings";
import { useCreateTask } from "@/lib/queries";
import { errorMessage } from "@/lib/error-messages";
import { useNarrow } from "@/lib/narrow";
import { parseLabels } from "@/lib/plan";
import { cn } from "@/lib/utils";
import { taskTypeOptions } from "@/components/task-common";
import { AutopilotField, DueDateField, type PlanDraft, planEstimate, PlanFields } from "@/components/plan-fields";
import { type CriterionDraft, criterionInputs, targetProblem, CriteriaEditor } from "@/components/criteria-editor";


export type TaskDraft = {
  taskType: TaskType;
  title: string;
  description: string;
  /** Rows of the criteria editor; blank ones are left out when the task is added. */
  criteria: CriterionDraft[];
  /** Whether the task is marked for autopilot from its creation on. */
  autopilot: boolean;
} & PlanDraft;

export const emptyDraft: TaskDraft = {
  taskType: "feat",
  title: "",
  description: "",
  criteria: [],
  autopilot: false,
  estimate: "",
  estimateUnit: "hours",
  dueDate: "",
  labels: "",
};

export function NewTaskForm({
  workspace,
  draft,
  onChange,
}: {
  workspace: Workspace;
  draft: TaskDraft;
  onChange: (draft: TaskDraft) => void;
}) {
  const m = useMessages();
  const createTask = useCreateTask();
  const [expanded, setExpanded] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [titleMissing, setTitleMissing] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const narrow = useNarrow();
  const sheet = expanded && narrow;
  const { taskType, title, description } = draft;
  const estimate = planEstimate(draft);
  const criteriaInvalid = draft.criteria.some((criterion) => targetProblem(criterion) !== null);
  // An invalid field stays in view, so a disabled Add button never hides its reason.
  const moreShown = moreOpen || estimate === undefined || criteriaInvalid;
  const setTaskType = (value: TaskType) => onChange({ ...draft, taskType: value });
  const setTitle = (value: string) => {
    if (value.trim() !== "") setTitleMissing(false);
    onChange({ ...draft, title: value });
  };
  const setDescription = (value: string) => onChange({ ...draft, description: value });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // The title is required; TextInput marks it so but does not set the native attribute.
    if (title.trim() === "") {
      setTitleMissing(true);
      titleInput.current?.focus();
      // On the sheet the title may be scrolled out of view, or under the sticky header.
      if (sheet) titleInput.current?.scrollIntoView({ block: "center" });
      return;
    }
    if (estimate === undefined || criteriaInvalid) return;
    createTask.mutate(
      {
        workspaceId: workspace.id,
        taskType,
        title,
        description,
        estimate,
        dueDate: draft.dueDate || null,
        labels: parseLabels(draft.labels),
        autopilot: draft.autopilot,
        criteria: criterionInputs(draft.criteria),
      },
      {
        onSuccess: () => {
          onChange({
            ...draft,
            title: "",
            description: "",
            estimate: "",
            dueDate: "",
            labels: "",
            criteria: [],
            autopilot: false,
          });
          setExpanded(false);
          setMoreOpen(false);
        },
      },
    );
  }

  const submitButton = (
    <Button
      type="submit"
      variant="primary"
      label={createTask.isPending ? m.tasks.adding : m.tasks.addTask}
      icon={<Plus />}
      className={cn(expanded && !sheet && "max-md:ml-auto")}
      isDisabled={createTask.isPending || estimate === undefined || criteriaInvalid}
    />
  );

  return (
    <CollapsibleForm label={m.tasks.newTask} expanded={expanded} onExpandedChange={setExpanded} onSubmit={submit}>
      {/* Open on a phone, the title takes a line of its own so a long one stays readable. */}
      <div className="flex flex-wrap gap-2">
        <TextInput
          label={m.tasks.taskTitle}
          isLabelHidden
          containerClassName={cn("min-w-0 flex-1", expanded && "max-md:order-first max-md:basis-full")}
          placeholder={expanded ? m.tasks.taskTitle : m.tasks.newTask}
          value={title}
          onChange={setTitle}
          ref={titleInput}
          status={titleMissing ? { type: "error", message: m.tasks.titleRequired } : undefined}
        />
        {!sheet && submitButton}
      </div>
      {expanded && (
        <>
          <MarkdownEditor
            label={m.tasks.description}
            placeholder={m.tasks.descriptionHint}
            value={description}
            onChange={setDescription}
            className="flex-1"
          />
          <DueDateField suffix="" value={draft.dueDate} onChange={(dueDate) => onChange({ ...draft, dueDate })} />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-fit"
            label={moreShown ? m.tasks.fewerFields : m.tasks.moreFields}
            icon={<CollapseChevron open={moreShown} />}
            aria-expanded={moreShown}
            aria-controls="new-task-more"
            onClick={() => setMoreOpen(!moreShown)}
          />
          <Collapse open={moreShown} className="flex flex-col gap-2">
            <div id="new-task-more" className="flex flex-col gap-2">
              <Selector
                label={m.tasks.taskType}
                size="sm"
                width={176}
                options={taskTypeOptions(m)}
                value={taskType}
                onChange={(value) => setTaskType(value as TaskType)}
              />
              <PlanFields
                suffix=""
                plan={draft}
                hideDueDate
                onChange={(plan) => onChange({ ...draft, ...plan })}
              />
              <AutopilotField
                suffix=""
                checked={draft.autopilot}
                onChange={(autopilot) => onChange({ ...draft, autopilot })}
              />
              <div className="flex flex-col gap-1 border-t pt-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                  <span className="font-medium text-muted-foreground">{m.tasks.completionCriteria}</span>
                </div>
                <CriteriaEditor
                  criteria={draft.criteria}
                  onChange={(criteria) => onChange({ ...draft, criteria })}
                />
              </div>
            </div>
          </Collapse>
        </>
      )}
      {createTask.isError && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(createTask.error, m)}
        </p>
      )}
      {/* On a phone sheet the bar keeps the button in reach while the fields scroll; -mb cancels the form's and the sheet's bottom padding so it reaches the bottom edge, and the negative bottom inset cancels the sheet's safe-area padding, which otherwise holds a sticky bar that far above the edge. */}
      {sheet && (
        <div className="sticky bottom-[calc(-1*env(safe-area-inset-bottom))] z-10 -mx-3 -mb-[calc(0.75rem+env(safe-area-inset-bottom))] flex justify-end border-t bg-card px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {submitButton}
        </div>
      )}
    </CollapsibleForm>
  );
}
