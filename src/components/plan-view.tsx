import { fill, useI18n } from "@/lib/i18n";
import { useState } from "react";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { Button } from "@/components/button";
import { Collapse, CollapseChevron } from "@/components/collapse";
import type { EstimateUnit, Task, TaskId } from "@/lib/bindings";
import {
  formatWork,
  loadCapacity,
  planLoad,
  saveCapacity,
  type Capacity,
  type PeriodLoad,
  type PlanScale,
} from "@/lib/capacity";
import { formatDueDate, formatEstimate, parseEstimateAmount } from "@/lib/plan";
import { formatDate } from "@/lib/timeline";
import { cn } from "@/lib/utils";

/**
 * The estimates of `tasks` summed per quarter or year of their due dates, against a capacity
 * per quarter, so a plan that does not fit shows before it slips. The capacity's fields stay
 * folded until asked for; once a capacity is set, whether every period fits it shows folded too.
 * It is saved in this browser only, so each device keeps its own.
 */
export function PlanView({
  tasks,
  shownId,
  onShowTask,
}: {
  tasks: Task[];
  /** The task whose details are open, marked where it is listed. */
  shownId: TaskId | null;
  onShowTask: (id: TaskId) => void;
}) {
  const { m, locale } = useI18n();
  const [scale, setScale] = useState<PlanScale>("quarter");
  const [capacity, setCapacity] = useState<Capacity | null>(loadCapacity);
  const [capacityOpen, setCapacityOpen] = useState(false);
  const [amountText, setAmountText] = useState(capacity === null ? "" : String(capacity.amount));
  const [unit, setUnit] = useState<EstimateUnit>(capacity?.unit ?? "weeks");
  const amount = parseEstimateAmount(amountText);
  const changeCapacity = (text: string, nextUnit: EstimateUnit) => {
    setAmountText(text);
    setUnit(nextUnit);
    const parsed = parseEstimateAmount(text);
    if (Number.isNaN(parsed)) return;
    const next = parsed === null ? null : { unit: nextUnit, amount: parsed };
    saveCapacity(next);
    setCapacity(next);
  };
  const shownUnit = capacity?.unit ?? unit;
  const { periods, unscheduled, unscheduledEstimated } = planLoad(tasks, scale, capacity, formatDate(Date.now() / 1000), { m, locale });
  const overloaded = periods.filter((period) => period.overloaded).length;
  // Whether every period fits the capacity; null while none is set.
  const verdict = capacity === null ? null : overloaded > 0 ? m.tasks.overloadedPeriods(overloaded) : m.tasks.capacityFits;

  return (
    // The bottom padding lets the last row scroll clear of the floating chat button.
    <div role="region" aria-label={m.tasks.plan} className="flex flex-col gap-4 pb-14 break-words-keep">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <ToggleButtonGroup
          label={m.tasks.planPeriod}
          size="sm"
          value={scale}
          onChange={(next) => typeof next === "string" && setScale(next as PlanScale)}
        >
          {(["quarter", "year"] as const).map((option) => (
            <ToggleButton key={option} value={option} label={m.tasks.planScales[option]} className="max-md:min-h-11" />
          ))}
        </ToggleButtonGroup>
        <Button
          variant="ghost"
          size="sm"
          className="max-md:min-h-11"
          label={capacity === null ? m.tasks.setQuarterCapacity : m.tasks.quarterCapacityValue(formatEstimate(capacity, m))}
          icon={<CollapseChevron open={capacityOpen} />}
          aria-expanded={capacityOpen}
          aria-controls="plan-capacity"
          onClick={() => setCapacityOpen(!capacityOpen)}
        />
      </div>
      {/* Folded, only the line saying whether every period fits shows, and only once a capacity is set. */}
      <Collapse open={capacityOpen} closed={verdict !== null && <p className="text-xs text-muted-foreground">{verdict}</p>}>
        <div id="plan-capacity" className="flex flex-col gap-2">
          {/* The amount and its unit wrap together, and the label sizes the field rather than wrapping in it. */}
          <div className="flex items-end gap-2">
            <TextInput
              label={m.tasks.quarterCapacity}
              size="sm"
              controlStyle={{ minWidth: 128, width: "100%", contain: "inline-size" }}
              controlClassName="max-md:min-h-11 max-md:[&_input]:text-base"
              inputMode="decimal"
              status={Number.isNaN(amount) ? { type: "error", message: m.tasks.invalidCapacity } : undefined}
              statusVariant="tooltip"
              aria-describedby={Number.isNaN(amount) ? undefined : "capacity-hint"}
              placeholder={m.tasks.noCapacity}
              value={amountText}
              onChange={(value) => changeCapacity(value, unit)}
            />
            <Selector
              label={m.tasks.capacityUnit}
              isLabelHidden
              size="sm"
              controlClassName="max-md:min-h-11"
              options={(Object.keys(m.tasks.estimateUnits) as EstimateUnit[]).map((option) => ({ value: option, label: m.tasks.estimateUnits[option] }))}
              value={unit}
              onChange={(value) => changeCapacity(amountText, value as EstimateUnit)}
            />
          </div>
          <p id="capacity-hint" className={cn("text-xs", Number.isNaN(amount) ? "text-destructive" : "text-muted-foreground")}>
            {Number.isNaN(amount) ? m.tasks.invalidCapacity : (verdict ?? m.tasks.capacityHint)}
          </p>
          <p className="text-xs text-muted-foreground">{m.tasks.capacityStorage}</p>
        </div>
      </Collapse>
      <ol aria-label={m.tasks.periods} className="flex flex-col gap-3">
        {periods.map((load) => (
          <PeriodCard key={load.period.from} load={load} unit={shownUnit} shownId={shownId} onShowTask={onShowTask} />
        ))}
      </ol>
      {unscheduled.length > 0 && (
        <section aria-label={m.tasks.missingPlan.dueDate} className="flex flex-col gap-2 rounded-xl border border-dashed p-3">
          <h3 className="flex items-baseline gap-2 text-sm font-medium">
            {m.tasks.missingPlan.dueDate}
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {m.tasks.unscheduledEstimate(m.tasks.taskCount(unscheduled.length), formatWork(unscheduledEstimated, shownUnit, m))}
            </span>
          </h3>
          <p className="text-xs text-muted-foreground">{m.tasks.unscheduledHint}</p>
          <TaskLines tasks={unscheduled} shownId={shownId} onShowTask={onShowTask} />
        </section>
      )}
    </div>
  );
}

function PeriodCard({
  load,
  unit,
  shownId,
  onShowTask,
}: {
  load: PeriodLoad;
  unit: EstimateUnit;
  shownId: TaskId | null;
  onShowTask: (id: TaskId) => void;
}) {
  const { m } = useI18n();
  const { capacity, estimated, overloaded } = load;
  const share = capacity === null || capacity === 0 ? null : estimated / capacity;
  return (
    <li
      aria-label={load.label}
      data-overloaded={overloaded || undefined}
      className={cn(
        "flex flex-col gap-2 rounded-xl border bg-card p-3 shadow-xs",
        overloaded && "border-destructive/60 bg-destructive-surface",
      )}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-sm font-medium">{load.label}</h3>
        <span className="text-sm tabular-nums">
          {fill(m.tasks.estimatedOfCapacity, {
            estimated: formatWork(estimated, unit, m),
            capacity: capacity !== null && <span className="text-muted-foreground">{m.tasks.capacityOf(formatWork(capacity, unit, m))}</span>,
            share: share !== null && <span className="text-muted-foreground">{m.tasks.capacityShare(Math.round(share * 100))}</span>,
          })}
        </span>
        {overloaded && capacity !== null && (
          <span className="text-xs font-medium text-destructive">{m.tasks.overCapacity(formatWork(estimated - capacity, unit, m))}</span>
        )}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
          {m.tasks.periodTaskCount(m.tasks.taskCount(load.tasks.length), load.done > 0 ? formatWork(load.done, unit, m) : undefined)}
        </span>
      </div>
      {share !== null && (
        <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div
            className={cn("h-full rounded-full", overloaded ? "bg-destructive" : "bg-primary")}
            style={{ width: `${Math.min(share, 1) * 100}%` }}
          />
        </div>
      )}
      {load.unestimated > 0 && (
        <p className="text-xs text-muted-foreground">
          {m.tasks.unestimatedTasks(load.unestimated)}
        </p>
      )}
      {load.tasks.length > 0 && <TaskLines tasks={load.tasks} shownId={shownId} onShowTask={onShowTask} />}
    </li>
  );
}

function TaskLines({
  tasks,
  shownId,
  onShowTask,
}: {
  tasks: Task[];
  shownId: TaskId | null;
  onShowTask: (id: TaskId) => void;
}) {
  const { m, locale } = useI18n();
  return (
    <ul className="flex flex-col text-sm">
      {tasks.map((task) => (
        // A title too long to share its line with the estimate keeps the line, and the estimate moves below it.
        // On a phone the button's tap area and focus ring cover the whole row, the estimate line included.
        <li key={task.id} className="relative flex flex-wrap items-baseline gap-x-2 py-0.5 max-md:gap-y-1 max-md:py-3">
          <button
            type="button"
            aria-current={task.id === shownId ? "true" : undefined}
            className={cn(
              "min-w-0 truncate rounded-md text-left outline-none md:-ml-1.5 md:grow md:px-1.5 md:py-1 md:focus-visible:ring-2 md:focus-visible:ring-ring",
              "max-md:after:absolute max-md:after:inset-y-0 max-md:after:-inset-x-1.5 max-md:after:rounded-md max-md:after:content-[''] max-md:focus-visible:after:ring-2 max-md:focus-visible:after:ring-ring",
              // The task whose details are open stays marked, as the current item of the app's other lists is.
              task.id === shownId ? "bg-primary/10 md:hover:bg-primary/15" : "md:hover:bg-muted",
              task.status === "done" ? "text-muted-foreground line-through hover:[text-decoration-line:line-through_underline]" : "hover:underline",
            )}
            onClick={() => onShowTask(task.id)}
          >
            <span className="tabular-nums text-muted-foreground">#{task.id}</span> {task.title}
          </button>
          <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
            {task.estimate === null ? m.tasks.missingPlan.estimate : formatEstimate(task.estimate, m)}
            {task.dueDate !== null && m.tasks.planDueDate(formatDueDate(task.dueDate, locale))}
          </span>
        </li>
      ))}
    </ul>
  );
}
