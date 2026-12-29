import { fill, useI18n, useMessages } from "@/lib/i18n";
import { Suspense } from "react";
import type { NoteKind, Task, TaskNote, Timestamp } from "@/lib/bindings";
import { When } from "@/components/when";
import { markdownPreview } from "@/lib/markdown";
import { restatesStatusReason, serverText } from "@/lib/server-text";
import { Badge, type BadgeProps } from "@astryxdesign/core/Badge";
import { DetailField, Markdown, toneBadges } from "@/components/task-common";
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

/**
 * The notes agents and the server left on the task, as its details show them: all but those the server wrote only to
 * repeat a status change reason the Timeline field already shows. Decisions in force and open blockers stand with the
 * progress notes; resolved blockers and decisions replaced or withdrawn fold away below them, each saying what ended
 * it. From a server too old to tell when a note ended (`closedAt`), every note stands.
 */
export function TaskNotes({ task }: { task: Task }) {
  const m = useMessages();
  const shown = task.notes.filter((note) => !restatesStatusReason(note, task.timeline));
  if (shown.length === 0) {
    return null;
  }
  const standing = shown.filter((note) => endOf(note) === null);
  const ended = shown.filter((note) => endOf(note) !== null);
  const resolved = ended.filter((note) => note.kind === "blocker").length;
  return (
    <DetailField label={m.details.notes.count(shown.length)}>
      {standing.length > 0 && (
        <ol aria-label={m.details.notes.ofTask(task.id)} className="flex flex-col gap-3">
          {standing.map((note, index) => (
            <NoteItem key={note.id ?? index} note={note} task={task} />
          ))}
        </ol>
      )}
      {ended.length > 0 && (
        <details>
          <summary className="cursor-pointer rounded-sm py-1 text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-11 max-md:py-3">
            {m.details.notes.ended(resolved, ended.length - resolved)}
          </summary>
          <ol aria-label={m.details.notes.endedOf(task.id)} className="mt-1 flex flex-col gap-3">
            {ended.map((note) => (
              <NoteItem key={note.id} note={note} task={task} />
            ))}
          </ol>
        </details>
      )}
    </DetailField>
  );
}

function NoteItem({ note, task }: { note: TaskNote; task: Task }) {
  const { locale, m } = useI18n();
  const body = serverText(note.body, m, locale);
  const endedAt = endOf(note);
  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex items-center gap-1.5">
        <NoteKindBadge kind={note.kind} ended={endedAt !== null} />
        <When className="text-muted-foreground" at={note.at} />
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
