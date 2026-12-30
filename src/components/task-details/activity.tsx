import { fill, useI18n, useMessages } from "@/lib/i18n";
import { Suspense, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { NoteKind, Task, TaskNote, Timestamp } from "@/lib/bindings";
import { useCloseNote } from "@/lib/queries";
import { Button } from "@/components/button";
import { CloseNoteForm, type ClosableKind } from "@/components/task-details/close-note-form";
import { When } from "@/components/when";
import { markdownPreview } from "@/lib/markdown";
import { restatesStatusReason, serverText } from "@/lib/server-text";
import { Badge, type BadgeProps } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { DetailFold, Markdown, toneBadges } from "@/components/task-common";
import { breakAtHyphens } from "@/components/break-at-hyphens";

const noteKindVariants: Record<NoteKind, BadgeProps["variant"]> = {
  progress: toneBadges.neutral,
  blocker: toneBadges.attention,
  decision: toneBadges.info,
};

/** A note's kind as a badge, neutral once the note no longer stands. */
function NoteKindBadge({ kind, ended }: { kind: NoteKind; ended: boolean }) {
  const m = useMessages();
  return (
    // On a phone it reads at the 14px its time beside it grows to.
    <Badge
      data-note-kind={kind}
      className="shrink-0 max-md:text-sm"
      variant={ended ? toneBadges.neutral : noteKindVariants[kind]}
      label={m.details.noteKinds[kind]}
    />
  );
}

/** When a note stopped standing: its blocker was resolved, or its decision replaced or withdrawn; null while it stands. */
function endOf(note: TaskNote): Timestamp | null {
  return note.closedAt ?? null;
}

/** An open blocker or a decision in force; a server too old to tell when notes ended cannot close one either. */
function isClosable(note: TaskNote): note is TaskNote & { id: number; kind: ClosableKind } {
  return note.id !== undefined && note.closedAt === null && note.kind !== "progress";
}

/** Whether a note shows as one: what the server wrote only to repeat a status change's reason is in the history. */
function isShown(note: TaskNote, task: Task): boolean {
  return !restatesStatusReason(note, task.timeline);
}

/**
 * Closing notes of a task, one at a time: what `closing` offers beside each note, and the `notice` that the one being
 * closed ended some other way before that was saved. `focusAfter` is where the focus goes when the form it was in
 * leaves with its note.
 */
function useNoteClosing(task: Task, focusAfter: RefObject<HTMLElement | null>) {
  const closeNote = useCloseNote();
  // The note being closed, with what is written about it so far.
  const [draft, setDraft] = useState<{ id: number; text: string } | null>(null);
  // The note whose form was cancelled, whose button takes the focus back.
  const [cancelled, setCancelled] = useState<number | null>(null);
  const drafted = draft === null ? undefined : task.notes.find((note) => note.id === draft.id);
  const draftedEnded = drafted !== undefined && endOf(drafted) !== null;
  useEffect(() => {
    if (draftedEnded && document.activeElement === document.body) focusAfter.current?.focus();
  }, [draftedEnded, focusAfter]);

  function closing(note: TaskNote): NoteClosing | null {
    if (!isClosable(note)) return null;
    const { id, kind } = note;
    if (draft?.id !== id) {
      const open = () => {
        closeNote.reset();
        setDraft({ id, text: "" });
      };
      const busy = drafted !== undefined && !draftedEnded;
      return { button: <CloseNoteButton note={note} autoFocus={cancelled === id} isDisabled={busy} onClick={open} /> };
    }
    return {
      form: (
        <CloseNoteForm
          kind={kind}
          text={draft.text}
          onTextChange={(text) => setDraft({ id, text })}
          isPending={closeNote.isPending}
          error={closeNote.error}
          onSubmit={() =>
            closeNote.mutate(
              { taskId: task.id, noteId: id, note: draft.text.trim() || null },
              { onSuccess: () => setDraft(null) },
            )}
          onCancel={() => {
            setDraft(null);
            setCancelled(id);
          }}
        />
      ),
    };
  }

  const notice = draft !== null && drafted !== undefined && draftedEnded && !closeNote.isPending && (
    <EndedMeanwhile note={drafted} written={draft.text.trim()} onDismiss={() => setDraft(null)} />
  );
  return { closing, notice };
}

/**
 * The task's open `blockers` in full, which show above everything the details fold. Each can be resolved here and then
 * moves into the notes, whose line `notesFold` takes the focus.
 */
export function TaskBlockers({
  task,
  blockers,
  notesFold,
}: {
  task: Task;
  blockers: TaskNote[];
  notesFold: RefObject<HTMLElement | null>;
}) {
  const m = useMessages();
  const { closing, notice } = useNoteClosing(task, notesFold);
  const open = blockers.filter((note) => isShown(note, task));
  if (open.length === 0) return notice || null;
  return (
    <>
      <ol aria-label={m.details.notes.blockersOf(task.id)} className="flex flex-col gap-3 text-sm">
        {open.map((note, index) => (
          <NoteItem key={note.id ?? index} note={note} task={task} closing={closing(note)} />
        ))}
      </ol>
      {notice}
    </>
  );
}

/**
 * The notes agents and the server left on the task (`isShown`), folded to how many of each kind there are; its open
 * `blockers` show above instead (`TaskBlockers`). Decisions in force stand with the progress notes; resolved blockers
 * and decisions replaced or withdrawn fold away below them, if any stand, each saying what ended it. From a server too
 * old to tell when a note ended (`closedAt`), every note stands. One decision in force at a time can be closed here.
 */
export function TaskNotes({
  task,
  blockers,
  fold,
}: {
  task: Task;
  blockers: TaskNote[];
  fold: RefObject<HTMLElement | null>;
}) {
  const m = useMessages();
  const shown = task.notes.filter((note) => isShown(note, task) && !blockers.includes(note));
  const standing = shown.filter((note) => endOf(note) === null);
  const ended = shown.filter((note) => endOf(note) !== null);
  const folded = useRef<HTMLElement>(null);
  const { closing, notice } = useNoteClosing(task, standing.length > 0 ? folded : fold);
  if (shown.length === 0) {
    return null;
  }
  const resolved = ended.filter((note) => note.kind === "blocker").length;
  const counts = (["decision", "progress", "blocker"] as const).flatMap((kind) => {
    const count = standing.filter((note) => note.kind === kind).length;
    return count === 0 ? [] : [m.details.notes.kindCount(m.details.noteKinds[kind], count)];
  });
  if (ended.length > 0) counts.push(m.details.notes.ended(resolved, ended.length - resolved));

  const endedList = (
    <ol aria-label={m.details.notes.endedOf(task.id)} className="flex flex-col gap-3">
      {ended.map((note) => (
        <NoteItem key={note.id} note={note} task={task} />
      ))}
    </ol>
  );

  return (
    <DetailFold ref={fold} label={m.details.notes.title} name={m.details.notes.count(shown.length)} summary={counts.join(" \u00b7 ")}>
      {standing.length > 0 && (
        <ol aria-label={m.details.notes.ofTask(task.id)} className="flex flex-col gap-3">
          {standing.map((note, index) => (
            <NoteItem key={note.id ?? index} note={note} task={task} closing={closing(note)} />
          ))}
        </ol>
      )}
      {notice}
      {standing.length === 0 && endedList}
      {standing.length > 0 && ended.length > 0 && (
        <details>
          <summary ref={folded} className="cursor-pointer rounded-sm py-1 text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11 max-md:py-3">
            {m.details.notes.ended(resolved, ended.length - resolved)}
          </summary>
          <div className="mt-1">{endedList}</div>
        </details>
      )}
    </DetailFold>
  );
}

/** What a standing note offers to close it: the button that opens the form, or the open form. */
type NoteClosing = { button?: ReactNode; form?: ReactNode };

function CloseNoteButton({
  note,
  autoFocus,
  isDisabled,
  onClick,
}: {
  note: TaskNote & { kind: ClosableKind };
  autoFocus: boolean;
  isDisabled: boolean;
  onClick: () => void;
}) {
  const { locale, m } = useI18n();
  const copy = m.details.notes.close[note.kind];
  return (
    <Button
      changesData
      type="button"
      size="sm"
      variant="ghost"
      // The taller touch target on a phone keeps the line as close to the note's text as on the others.
      className="ml-auto shrink-0 max-md:-my-2 max-md:min-h-11"
      label={copy.action}
      aria-label={copy.actionOf(markdownPreview(serverText(note.body, m, locale)))}
      autoFocus={autoFocus}
      isDisabled={isDisabled}
      onClick={onClick}
    />
  );
}

/** Says that the note being closed here ended some other way first, and whether that left `written` unsaved. */
function EndedMeanwhile({ note, written, onDismiss }: { note: TaskNote; written: string; onDismiss: () => void }) {
  const m = useMessages();
  const copy = m.details.notes.close;
  return (
    <div className="my-2 break-words-keep max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11">
      <Banner
        status="info"
        title={note.kind === "blocker" ? copy.blocker.endedMeanwhile : copy.decision.endedMeanwhile}
        description={written !== "" && written !== note.closedNote ? copy.notSaved : copy.seeLatest}
        isDismissable
        dismissLabel={m.common.close}
        onDismiss={onDismiss}
      />
    </div>
  );
}

function NoteItem({ note, task, closing }: { note: TaskNote; task: Task; closing?: NoteClosing | null }) {
  const { locale, m } = useI18n();
  const body = serverText(note.body, m, locale);
  const endedAt = endOf(note);
  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex items-center gap-1.5">
        <NoteKindBadge kind={note.kind} ended={endedAt !== null} />
        <When className="text-xs text-muted-foreground" at={note.at} />
        {closing?.button}
      </div>
      {/* A note that no longer stands reads muted, above what ended it and why. */}
      <Suspense fallback={<p className="whitespace-pre-line break-words-keep">{breakAtHyphens(body)}</p>}>
        <Markdown source={body} className={endedAt === null ? "text-foreground" : undefined} />
      </Suspense>
      {endedAt !== null && <NoteEnd note={note} at={endedAt} task={task} />}
      {endedAt !== null && note.closedNote && (
        <Suspense fallback={<p className="whitespace-pre-line break-words-keep">{breakAtHyphens(note.closedNote)}</p>}>
          <Markdown source={note.closedNote} className="text-foreground" />
        </Suspense>
      )}
      {closing?.form}
    </li>
  );
}

/**
 * What ended a note, at `at`: its blocker was resolved, or its decision withdrawn or replaced, the new decision named by
 * the start of its text.
 */
function NoteEnd({ note, at, task }: { note: TaskNote; at: Timestamp; task: Task }) {
  const { locale, m } = useI18n();
  const copy = m.details.notes;
  const when = <When className="whitespace-nowrap" at={at} />;
  const replacement = note.closedBy == null ? undefined : task.notes.find((other) => other.id === note.closedBy);
  const decision = replacement === undefined ? null : markdownPreview(serverText(replacement.body, m, locale));
  return (
    <p title={decision ?? undefined} className="line-clamp-2 break-words-keep text-xs font-medium text-foreground">
      {note.kind === "blocker"
        ? fill(copy.resolved, { when })
        : decision !== null
          ? fill(copy.supersededBy, { when, decision: <span className="font-normal">{breakAtHyphens(decision)}</span> })
          : fill(note.closedBy == null ? copy.withdrawn : copy.superseded, { when })}
    </p>
  );
}
