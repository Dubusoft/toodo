import { en, type Messages } from "@/locales/en";
import { useMessages } from "@/lib/i18n";
import { useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Button, IconButton } from "@/components/button";
import type { CheckKind, Criterion, CriterionId, CriterionInput, TaskId } from "@/lib/bindings";


/** Kinds checked against a target their author gives: the URL to fetch. */
export function takesTarget(kind: CheckKind): boolean {
  return kind === "url";
}

/** A row of the criteria editor; `id` is set for an existing criterion of the edited task. */
export type CriterionDraft = { key: number; id: CriterionId | null; text: string; kind: CheckKind; target: string };

/** Tells editor rows apart, so removing one keeps the values and focus of the others. */
let lastCriterionKey = 0;

/** A new, empty row, or a row holding the existing `criterion`. */
export function criterionDraft(criterion?: Criterion): CriterionDraft {
  lastCriterionKey += 1;
  if (criterion === undefined) {
    return { key: lastCriterionKey, id: null, text: "", kind: "manual", target: "" };
  }
  const target = takesTarget(criterion.kind) ? (criterion.target ?? "") : "";
  return { key: lastCriterionKey, id: criterion.id, text: criterion.text, kind: criterion.kind, target };
}

/** The rows with a text, in order, as the backend takes them; blank rows are left out. */
export function criterionInputs(drafts: CriterionDraft[]): CriterionInput[] {
  return drafts
    .filter((draft) => draft.text.trim() !== "")
    .map((draft) => ({
      ...(draft.id === null ? {} : { id: draft.id }),
      text: draft.text.trim(),
      kind: draft.kind,
      target: takesTarget(draft.kind) ? draft.target.trim() : null,
    }));
}

/** Why the backend would reject the target of a row, or null when it takes it. */
export function targetProblem(draft: CriterionDraft, m: Messages = en): string | null {
  if (draft.text.trim() === "") return null;
  const target = draft.target.trim();
  if (draft.kind === "url" && !/^https?:\/\/\S*$/.test(target)) return m.details.criteria.invalidUrl;
  return null;
}

/**
 * The completion criteria of a new or an edited task: a checklist with one row per criterion
 * holding what has to hold. "Add automatic check" adds a row that also takes a web address
 * Toodo checks by itself. In the edit form of a task, `taskId` ends the labels with ` of #id`.
 */
export function CriteriaEditor({
  criteria,
  onChange,
  taskId,
}: {
  criteria: CriterionDraft[];
  onChange: (criteria: CriterionDraft[]) => void;
  taskId?: TaskId;
}) {
  const m = useMessages();
  // The row just added gets the focus.
  const [addedKey, setAddedKey] = useState<number | null>(null);
  // Where the focus goes when a row is removed: each row's text field by its key, and "Add criterion".
  const fields = useRef(new Map<number, HTMLInputElement>());
  const addButton = useRef<HTMLButtonElement>(null);
  const update = (key: number, change: Partial<CriterionDraft>) =>
    onChange(criteria.map((draft) => (draft.key === key ? { ...draft, ...change } : draft)));

  function add(kind: CheckKind = "manual") {
    const draft = { ...criterionDraft(), kind };
    setAddedKey(draft.key);
    onChange([...criteria, draft]);
  }

  // The remove button goes with its row, so the next row's text field takes the focus, or "Add criterion" when the
  // last row goes.
  function remove(index: number) {
    const next = criteria[index + 1];
    (next === undefined ? addButton.current : fields.current.get(next.key))?.focus();
    onChange(criteria.filter((_, other) => other !== index));
  }

  return (
    <div className="flex flex-col gap-1 max-md:gap-2">
      {criteria.length > 0 && (
        <ol className="flex flex-col gap-1 max-md:gap-2">
          {criteria.map((draft, index) => {
            const n = index + 1;
            const problem = targetProblem(draft, m);
            return (
              // Below md each criterion is a block: its text on the first line, web address label and field on the next, and remove beside the text.
              <li
                key={draft.key}
                className="flex items-start gap-1 max-md:grid max-md:grid-cols-[1rem_1fr_auto] max-md:items-center max-md:gap-2 max-md:rounded-lg max-md:border max-md:p-2"
              >
                <span aria-hidden className="w-4 shrink-0 text-right text-xs leading-6 tabular-nums text-muted-foreground">
                  {n}
                </span>
                {/* From md on, a wrapped URL field stays in line with the text; below md its fields join the grid.
                    Aligned to the top, the text stays put when a message shows under an invalid web address. */}
                <div className="flex min-w-0 flex-1 flex-wrap items-start gap-1 max-md:contents">
                  <TextInput
                    ref={(element) => {
                      if (element === null) fields.current.delete(draft.key);
                      else fields.current.set(draft.key, element);
                    }}
                    size="sm"
                    containerClassName="flex-1 basis-48"
                    label={m.details.criteria.text(n, taskId)}
                    isLabelHidden
                    placeholder={m.details.criteria.textPlaceholder}
                    value={draft.text}
                    onChange={(text) => update(draft.key, { text })}
                    hasAutoFocus={draft.key === addedKey}
                  />
                  {takesTarget(draft.kind) && (
                    <Badge
                      // 2px down from the row's top: centered on the 24px text field beside it.
                      className="shrink-0 md:mt-0.5 max-md:col-span-2 max-md:col-start-2 max-md:row-start-2 max-md:justify-self-start"
                      label={m.details.criterionKind[draft.kind]}
                    />
                  )}
                  {takesTarget(draft.kind) && (
                    <span
                      className="flex-1 basis-40 max-md:col-span-2 max-md:col-start-2 max-md:row-start-3"
                      title={problem ?? m.details.criteria.urlHint}
                    >
                      <TextInput
                        size="sm"
                        controlClassName="font-mono"
                        inputMode="url"
                        label={m.details.criteria.target(n, taskId)}
                        isLabelHidden
                        // Shown under the field: why the form cannot be saved, with no hover needed.
                        status={problem === null ? undefined : { type: "error", message: problem }}
                        placeholder={m.details.criteria.urlPlaceholder}
                        value={draft.target}
                        onChange={(target) => update(draft.key, { target })}
                      />
                    </span>
                  )}
                </div>
                <IconButton
                  size="sm"
                  variant="ghost"
                  label={m.details.criteria.remove(n, taskId)}
                  tooltip={m.details.criteria.removeTooltip}
                  icon={<X />}
                  className="max-md:col-start-3 max-md:row-start-1"
                  onClick={() => remove(index)}
                />
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex flex-wrap gap-1">
        <Button
          ref={addButton}
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          label={m.details.criteria.add}
          icon={<Plus />}
          aria-label={taskId === undefined ? undefined : m.details.criteria.addTo(taskId)}
          onClick={() => add()}
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="text-muted-foreground max-md:min-h-11"
          label={m.details.criteria.addAutoCheck}
          aria-label={taskId === undefined ? undefined : m.details.criteria.addAutoCheckTo(taskId)}
          onClick={() => add("url")}
        />
      </div>
    </div>
  );
}
