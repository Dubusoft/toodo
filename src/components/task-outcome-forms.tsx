import { useMessages } from "@/lib/i18n";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { CircleSlash, Flag, GitMerge, Pencil, RotateCcw, StickyNote, X } from "lucide-react";
import { Selector } from "@astryxdesign/core/Selector";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Button, IconButton } from "@/components/button";
import { DiscardConfirm, useDiscardGuard } from "@/components/discard-guard";
import type { Task, TaskResolution } from "@/lib/bindings";
import {
  useConcludeTask,
  useReopenTask,
  useSetCompletionNote,
  useSetTaskOutcome,
} from "@/lib/queries";
import { isNotAdopted } from "@/lib/task-graph";
import { type TaskContext, Markdown, taskRef } from "@/components/task-common";
import { TaskPicker } from "@/components/task-picker";
import { cn } from "@/lib/utils";


/**
 * Concludes an active or planned task without completing it: the conclusion, why the work is not
 * adopted, is required and becomes its completion note.
 */
export function ConcludeForm({
  task,
  onDone,
  onShipped,
}: {
  task: Task;
  onDone: () => void;
  onShipped: () => void;
}) {
  const m = useMessages();
  const concludeTask = useConcludeTask();
  const [note, setNote] = useState("");
  // Where the form goes once a discard is confirmed: both exits share the discard question.
  const next = useRef(onDone);
  const guard = useDiscardGuard(note.trim() !== "", () => next.current(), concludeTask.isPending);

  function leave(to: () => void) {
    next.current = to;
    guard.request();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    concludeTask.mutate({ id: task.id, note: note.trim() }, { onSuccess: onDone });
  }

  return (
    <form
      onSubmit={submit}
      aria-label={m.details.outcome.conclude(task.id)}
      className="flex flex-col gap-1 break-words-keep"
      onKeyDown={(event) => {
        if (!guard.asking) next.current = onDone;
        guard.onKeyDown(event);
      }}
    >
      <p className="text-xs text-muted-foreground">
        {m.details.outcome.concludeDescription(task.id)}
      </p>
      <TextArea
        rows={3}
        label={m.details.outcome.conclusion(task.id)}
        isLabelHidden
        placeholder={m.details.outcome.conclusionHint}
        value={note}
        onChange={setNote}
        hasAutoFocus
      />
      {guard.asking ? (
        <DiscardConfirm
          label={m.details.outcome.discardConclusion(task.id)}
          question={m.details.outcome.discardConclusionQuestion(task.id)}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <div className="flex flex-wrap gap-1 max-md:gap-2">
          <Button
            type="submit"
            size="sm"
            variant="destructive"
            className="max-md:min-h-11"
            icon={<CircleSlash />}
            label={m.details.outcome.concludeNotAdopted}
            isDisabled={note.trim() === ""}
            isLoading={concludeTask.isPending}
          />
          {/* Work that shipped through another task is done, not concluded. */}
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="max-md:min-h-11"
            icon={<GitMerge />}
            label={m.details.outcome.pickShipped}
            aria-label={m.details.outcome.shippedByOther(task.id)}
            tooltip={m.details.outcome.pickShippedHint}
            isDisabled={concludeTask.isPending}
            onClick={() => leave(onShipped)}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={m.details.actions.back}
            onClick={() => leave(onDone)}
          />
        </div>
      )}
      {concludeTask.isError && (
        <p role="alert" className="text-xs text-destructive">
          {concludeTask.error.message}
        </p>
      )}
    </form>
  );
}

/**
 * Reopens a done task completed or concluded by mistake. The reason is required and kept as
 * a progress note with the earlier outcome.
 */
export function ReopenForm({
  task,
  onDone,
}: {
  task: Task;
  onDone: () => void;
}) {
  const m = useMessages();
  const reopenTask = useReopenTask();
  const [reason, setReason] = useState("");
  const guard = useDiscardGuard(reason.trim() !== "", onDone, reopenTask.isPending);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    reopenTask.mutate({ id: task.id, reason: reason.trim() }, { onSuccess: onDone });
  }

  return (
    <form onSubmit={submit} aria-label={m.details.outcome.reopen(task.id)} className="flex flex-col gap-1 break-words-keep" onKeyDown={guard.onKeyDown}>
      <p className="text-xs text-muted-foreground">
        {m.details.outcome.reopenDescription(task.id)}
      </p>
      <TextArea
        rows={3}
        label={m.details.outcome.reopenReason(task.id)}
        isLabelHidden
        placeholder={m.details.outcome.reopenHint}
        value={reason}
        onChange={setReason}
        hasAutoFocus
      />
      {guard.asking ? (
        <DiscardConfirm
          label={m.details.outcome.discardReopen(task.id)}
          question={m.details.outcome.discardReopenQuestion(task.id)}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <div className="flex flex-wrap gap-1 max-md:gap-2">
          <Button
            changesData
            type="submit"
            size="sm"
            variant="primary"
            className="max-md:min-h-11"
            icon={<RotateCcw />}
            label={m.details.outcome.reopenSubmit}
            isDisabled={reason.trim() === ""}
            isLoading={reopenTask.isPending}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={m.details.actions.back}
            onClick={guard.request}
          />
        </div>
      )}
      {reopenTask.isError && (
        <p role="alert" className="text-xs text-destructive">
          {reopenTask.error.message}
        </p>
      )}
    </form>
  );
}

/**
 * Corrects how a done task ended without reopening it. The note is required and becomes its
 * completion note; the earlier outcome is kept as a progress note.
 */
export function OutcomeForm({ task, onDone }: { task: Task; onDone: () => void }) {
  const m = useMessages();
  const setOutcome = useSetTaskOutcome();
  const choices = (Object.keys(m.details.resolution) as TaskResolution[]).filter((resolution) => resolution !== task.resolution);
  const [resolution, setResolution] = useState<TaskResolution>(choices[0]);
  const [note, setNote] = useState("");
  const guard = useDiscardGuard(note.trim() !== "", onDone, setOutcome.isPending);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setOutcome.mutate({ id: task.id, resolution, note: note.trim() }, { onSuccess: onDone });
  }

  return (
    <form
      onSubmit={submit}
      aria-label={m.details.outcome.outcome(task.id)}
      className="flex flex-col gap-1 break-words-keep"
      onKeyDown={guard.onKeyDown}
    >
      <p className="text-xs text-muted-foreground">
        {m.details.outcome.outcomeDescription(task.id, (task.resolution === null ? m.tasks.statuses.done : m.details.resolution[task.resolution]).toLowerCase())}
      </p>
      <Selector
        label={m.details.outcome.newOutcome(task.id)}
        isLabelHidden
        // As tall as the form's buttons, on a phone too.
        size="sm"
        controlClassName="max-md:min-h-11"
        width={160}
        value={resolution}
        options={choices.map((choice) => ({ value: choice, label: m.details.resolution[choice] }))}
        onChange={(choice) => setResolution(choice as TaskResolution)}
      />
      <TextArea
        rows={3}
        label={m.details.outcome.outcomeNote(task.id)}
        isLabelHidden
        placeholder={m.details.outcome.outcomeHint}
        value={note}
        onChange={setNote}
        hasAutoFocus
      />
      {guard.asking ? (
        <DiscardConfirm
          label={m.details.outcome.discardOutcome(task.id)}
          question={m.details.outcome.discardOutcomeQuestion(task.id)}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <div className="flex flex-wrap gap-1 max-md:gap-2">
          <Button
            changesData
            type="submit"
            size="sm"
            variant="primary"
            className="max-md:min-h-11"
            icon={<Flag />}
            label={m.details.outcome.changeOutcome}
            isDisabled={note.trim() === ""}
            isLoading={setOutcome.isPending}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={m.details.actions.back}
            onClick={guard.request}
          />
        </div>
      )}
      {setOutcome.isError && (
        <p role="alert" className="text-xs text-destructive">
          {setOutcome.error.message}
        </p>
      )}
    </form>
  );
}

/**
 * Completes a task whose work shipped through another task, one done as merged or completed:
 * an active task, or one concluded as not adopted, becomes done and its dependents can start.
 * The note is required and becomes its completion note.
 */
export function ShippedByForm({
  task,
  tasks,
  context,
  onDone,
}: {
  task: Task;
  tasks: Task[];
  context: TaskContext;
  onDone: () => void;
}) {
  const m = useMessages();
  const concludeTask = useConcludeTask();
  const [shipper, setShipper] = useState<Task | null>(null);
  const noteField = useRef<HTMLTextAreaElement>(null);
  const [note, setNote] = useState("");
  const ready = shipper !== null && note.trim() !== "";
  const guard = useDiscardGuard(shipper !== null || note.trim() !== "", onDone, concludeTask.isPending);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (shipper === null) return;
    concludeTask.mutate({ id: task.id, note: note.trim(), shippedWith: shipper.id }, { onSuccess: onDone });
  }

  return (
    <form
      onSubmit={submit}
      aria-label={m.details.outcome.shippedForm(task.id)}
      className="flex flex-col gap-1 break-words-keep"
      onKeyDown={guard.onKeyDown}
    >
      <p className="text-xs text-muted-foreground">
        {m.details.outcome.shippedDescription(task.id)}
      </p>
      {shipper === null ? (
        <TaskPicker
          label={m.details.outcome.shippedTask(task.id)}
          placeholder={m.details.outcome.chooseTask}
          tasks={tasks}
          of={task.workspaceId}
          context={context}
          hasAutoFocus
          // Only work that shipped can carry this task's work with it.
          accepts={(other) =>
            other.id !== task.id && other.status === "done" && (other.resolution === "merged" || other.resolution === "completed")
          }
          onPick={(other) => {
            setShipper(other);
            noteField.current?.focus();
          }}
        />
      ) : (
        <div role="group" aria-label={m.details.outcome.shippedTask(task.id)} className="flex min-w-0 items-center gap-1 text-sm">
          {/* The server may have found it, so it is named from the task itself, not from the loaded ones. */}
          <span className="min-w-0 truncate" title={shipper.title}>
            {taskRef(shipper.id, task.workspaceId, { ...context, byId: new Map([[shipper.id, shipper]]) })} {shipper.title}
          </span>
          <IconButton
            size="sm"
            variant="ghost"
            label={m.details.outcome.chooseAnotherTask}
            tooltip={m.details.outcome.chooseAnotherTask}
            icon={<X />}
            className="max-md:min-h-11 max-md:min-w-11"
            isDisabled={concludeTask.isPending}
            onClick={() => setShipper(null)}
          />
        </div>
      )}
      <TextArea
        ref={noteField}
        rows={3}
        label={m.details.outcome.shippedNote(task.id)}
        isLabelHidden
        placeholder={m.details.outcome.shippedHint}
        value={note}
        onChange={setNote}
      />
      {guard.asking ? (
        <DiscardConfirm
          label={m.details.outcome.discardShipped(task.id)}
          question={m.details.outcome.discardShippedQuestion(task.id)}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <div className="flex flex-wrap gap-1 max-md:gap-2">
          <Button
            changesData
            type="submit"
            size="sm"
            variant="primary"
            className="max-md:min-h-11"
            icon={<GitMerge />}
            label={m.details.outcome.submitShipped}
            isDisabled={!ready}
            isLoading={concludeTask.isPending}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={m.details.actions.back}
            onClick={guard.request}
          />
        </div>
      )}
      {concludeTask.isError && (
        <p role="alert" className="text-xs text-destructive">
          {concludeTask.error.message}
        </p>
      )}
    </form>
  );
}

/** The most of a conclusion shown at first, in pixels: past it, what the work produced would start below the screen. */
const CONCLUSION_PX = 240;

/** A conclusion, cut at `CONCLUSION_PX` with a button that shows the rest when it is longer. */
function ClampedConclusion({ source }: { source: string }) {
  const m = useMessages();
  const text = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [whole, setWhole] = useState(false);
  // The Markdown view loads after the first render, and the panel's width changes how many lines the text takes.
  useEffect(() => {
    const element = text.current;
    if (element === null) return;
    const observer = new ResizeObserver(() => setLong(element.offsetHeight > CONCLUSION_PX));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const cut = long && !whole;
  return (
    <>
      <div
        className={cn(cut && "overflow-hidden mask-b-from-80%")}
        style={cut ? { maxHeight: CONCLUSION_PX } : undefined}
        // A link past the cut that takes the keyboard's focus is shown.
        onFocus={() => setWhole(true)}
      >
        <div ref={text}>
          <Markdown source={source} className="text-foreground" />
        </div>
      </div>
      {long && (
        <Button
          size="sm"
          variant="ghost"
          className="-ml-3 max-md:min-h-11"
          label={whole ? m.details.outcome.showLess : m.details.outcome.showWhole}
          aria-expanded={whole}
          onClick={() => setWhole(!whole)}
        />
      )}
    </>
  );
}

/**
 * The completion note of a done task, with a pencil to edit it. Without a note it shows
 * nothing until `adding`, set from the task's "Add note" action.
 */
export function CompletionNote({ task, adding, onAdded }: { task: Task; adding: boolean; onAdded: () => void }) {
  const m = useMessages();
  const setNote = useSetCompletionNote();
  const [editingNote, setEditing] = useState(false);
  const [note, setNoteText] = useState("");
  const saved = task.completionNote ?? "";
  const editing = editingNote || adding;
  const field = useRef<HTMLTextAreaElement>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  // Set when the form closes, so the pencil that comes back takes the focus once.
  const refocus = useRef(false);

  // The form opens with the caret after the note, so typing adds to it.
  useEffect(() => {
    const element = field.current;
    if (editing && element) element.setSelectionRange(element.value.length, element.value.length);
  }, [editing]);

  // The form's buttons go with it; the pencil keeps the keyboard's place.
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    pencil.current?.focus();
  }, [editing]);

  function close() {
    refocus.current = true;
    setEditing(false);
    onAdded();
  }
  const guard = useDiscardGuard(
    note.trim() !== saved.trim(),
    () => {
      setNoteText(saved);
      close();
    },
    setNote.isPending,
  );

  function edit() {
    setNoteText(saved);
    setEditing(true);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNote.mutate({ id: task.id, note }, { onSuccess: close });
  }

  if (!editing) {
    return task.completionNote === null ? null : (
      <div className="flex items-start gap-1 rounded-md bg-muted/60 px-2 py-1">
        <StickyNote aria-hidden className="mt-1 size-3 shrink-0 text-muted-foreground" />
        <div aria-label={m.details.outcome.note(task.id)} className="min-w-0 flex-1">
          <ClampedConclusion source={task.completionNote} />
        </div>
        <IconButton
          ref={pencil}
          size="sm"
          variant="ghost"
          // 44px on a phone, pulled in so it stays centered on the first line and the note keeps its height.
          className="-my-0.5 max-md:-my-3 max-md:min-h-11 max-md:min-w-11"
          label={m.details.outcome.editNote(task.id)}
          tooltip={m.details.outcome.editNoteTooltip}
          icon={<Pencil />}
          onClick={edit}
        />
      </div>
    );
  }
  return (
    <form
      onSubmit={submit}
      aria-label={m.details.outcome.noteForm(task.id)}
      className="flex flex-col gap-1 break-words-keep"
      onKeyDown={guard.onKeyDown}
    >
      <TextArea
        // About as tall as the note being edited, at some 70 characters a line: 3 rows, up to 8.
        rows={Math.min(8, Math.max(3, saved.split("\n").length + Math.floor(saved.length / 70)))}
        label={m.details.outcome.noteField(task.id)}
        isLabelHidden
        placeholder={m.details.outcome.noteHint}
        ref={field}
        value={note}
        onChange={setNoteText}
        hasAutoFocus
      />
      {guard.asking ? (
        <DiscardConfirm
          label={m.details.outcome.discardNote(task.id)}
          question={m.details.outcome.discardNoteQuestion(task.id)}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <div className="flex flex-wrap gap-1 max-md:gap-2">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="max-md:min-h-11"
            label={m.details.outcome.saveNote}
            // The conclusion of work that was not adopted cannot be cleared.
            isDisabled={note.trim() === saved || (isNotAdopted(task) && note.trim() === "")}
            isLoading={setNote.isPending}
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
      {setNote.isError && (
        <p role="alert" className="text-xs text-destructive">
          {setNote.error.message}
        </p>
      )}
    </form>
  );
}
