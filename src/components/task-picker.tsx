import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useAnnounce } from "@astryxdesign/core/hooks";
import { usePopover } from "@astryxdesign/core/Popover";
import { useCombobox } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { TaskContext } from "@/components/task-common";
import { suggestedTasks, TaskSuggestion, unloadedNumber } from "@/components/task-suggestions";
import type { Task, WorkspaceId } from "@/lib/bindings";
import { useMessages } from "@/lib/i18n";
import { useNumberedTask } from "@/lib/queries";
import { cn } from "@/lib/utils";

/**
 * A field that finds a task by its number or a part of its title, as the chat's `#` menu does, and
 * hands the picked one to `onPick`, which empties it. The matches show above it. A whole number that
 * is not loaded is looked up on the server; nothing can be picked meanwhile, so Enter never takes a
 * longer number for it.
 */
export function TaskPicker({
  label,
  placeholder,
  tasks,
  of,
  context,
  accepts,
  onPick,
  checksPrerequisites = false,
  isDisabled = false,
  isReadOnly = false,
  hasAutoFocus = false,
}: {
  label: string;
  placeholder: string;
  tasks: readonly Task[];
  /** The workspace of the task shown; a match of another workspace names its own. */
  of: WorkspaceId;
  context: TaskContext;
  /** Whether `task` can be picked, among `known`, the loaded tasks and those the server found. */
  accepts: (task: Task, known: Task[]) => boolean;
  /** Whether `accepts` follows prerequisites, so those of a task the server finds are among `known` too. */
  checksPrerequisites?: boolean;
  onPick: (task: Task) => void;
  isDisabled?: boolean;
  /** Keeps the field, and the focus in it, while what was picked is being saved. */
  isReadOnly?: boolean;
  hasAutoFocus?: boolean;
}) {
  const m = useMessages();
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const typed = text.trim();
  // A leading # is how the chat names a task; here it adds nothing.
  const query = typed.replace(/^#\s*/, "");
  const shown = open && typed !== "";
  const { found, searching } = useNumberedTask(typed === "" ? null : unloadedNumber(query, tasks), checksPrerequisites);
  const byId = useMemo(() => new Map([...found, ...tasks].map((task) => [task.id, task])), [found, tasks]);
  const known = useMemo(() => [...byId.values()], [byId]);
  // Known while the list is closed too, so the arrow keys can open it again.
  const matches = typed !== "" && !searching ? suggestedTasks(known, query, (task) => accepts(task, known)) : [];

  const listboxId = useId();
  const combobox = useCombobox({
    selectableItems: matches.map((task) => ({ value: String(task.id) })),
    isOpen: shown,
    onOpen: () => {
      if (typed === "") return false;
      setOpen(true);
    },
    onClose: () => setOpen(false),
    listboxId,
    onSelect: (value) => {
      const picked = matches.find((task) => String(task.id) === value);
      if (picked === undefined) return;
      setText("");
      onPick(picked);
    },
  });

  const box = useRef<HTMLDivElement>(null);
  const popover = usePopover({
    anchorRef: box,
    role: "none",
    hasAutoFocus: false,
    hasCloseButton: false,
    // The field closes the list itself: on Escape, a pick, or losing the focus.
    hasLightDismiss: false,
    hasEscapeDismiss: false,
  });
  const { show, hide } = popover;
  useEffect(() => (shown ? show() : hide()), [shown, show, hide]);

  const announce = useAnnounce({ hasReplace: true });
  const result = !shown || searching ? "" : matches.length === 0 ? m.chat.noMatchingTasks : m.tasks.matchingTasks(matches.length);
  useEffect(() => {
    if (result !== "") announce(result);
  }, [result, query, announce]);

  return (
    <div ref={box} className="mt-1 w-full max-w-md">
      <TextInput
        {...combobox.getFieldProps()}
        label={label}
        isLabelHidden
        size="sm"
        width="100%"
        controlClassName="max-md:min-h-11"
        startIcon="search"
        placeholder={placeholder}
        autoComplete="off"
        value={text}
        isDisabled={isDisabled}
        isReadOnly={isReadOnly}
        hasAutoFocus={hasAutoFocus}
        onChange={(value) => {
          setText(value);
          setOpen(true);
          // Enter takes the first match of what is typed now.
          combobox.setHighlightedIndex(0);
        }}
        onBlur={() => setOpen(false)}
      />
      {popover.render(
        shown && (
          <div className="max-h-60 overflow-y-auto overscroll-contain p-1 text-sm">
            {matches.length > 0 ? (
              <div {...combobox.getListboxProps()} aria-label={m.chat.taskMenu}>
                {matches.map((task, index) => (
                  <div
                    key={task.id}
                    {...combobox.getOptionProps(index)}
                    className={cn(
                      "flex cursor-pointer items-center rounded-md p-2 max-md:min-h-11",
                      index === combobox.highlightedIndex && "bg-(--color-overlay-hover)",
                    )}
                  >
                    <TaskSuggestion
                      task={task}
                      byId={byId}
                      workspace={task.workspaceId === of ? undefined : context.workspaceName(task.workspaceId)}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <p className="p-2 text-center text-xs text-muted-foreground">{searching ? m.chat.searching : m.chat.noMatchingTasks}</p>
            )}
          </div>
        ),
        { placement: "above", alignment: "start", offset: 4, style: { width: "anchor-size(width)" } },
      )}
    </div>
  );
}
