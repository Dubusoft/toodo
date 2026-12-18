import { useI18n, useMessages } from "@/lib/i18n";
import { Suspense } from "react";
import type { NoteKind, Task } from "@/lib/bindings";
import { formatFull } from "@/lib/timeline";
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

function NoteKindBadge({ kind }: { kind: NoteKind }) {
  const m = useMessages();
  return (
    // On a phone it reads at the 14px its time beside it grows to.
    <Badge data-note-kind={kind} className="shrink-0 max-md:text-sm" variant={noteKindVariants[kind]} label={m.details.noteKinds[kind]} />
  );
}

/**
 * Notes agents left on the task through the MCP server: in the details sheet all of them but
 * those the server wrote only to repeat a status change reason the Timeline field already shows,
 * in a list row the latest one.
 */
export function TaskNotes({ task, detailed }: { task: Task; detailed: boolean }) {
  const { locale, m } = useI18n();
  const notes = task.notes;
  if (notes.length === 0) {
    return null;
  }
  if (!detailed) {
    const latest = notes[notes.length - 1];
    return (
      <p
        aria-label={m.details.notes.latest(task.id)}
        className="flex min-w-0 items-center gap-1.5 text-xs"
        title={formatFull(latest.at, locale)}
      >
        <NoteKindBadge kind={latest.kind} />
        <span className="min-w-0 truncate text-muted-foreground">{markdownPreview(serverText(latest.body, m, locale))}</span>
        {notes.length > 1 && (
          <span className="shrink-0 text-muted-foreground">{m.details.notes.more(notes.length - 1)}</span>
        )}
      </p>
    );
  }
  const shown = notes.filter((note) => !restatesStatusReason(note, task.timeline));
  if (shown.length === 0) {
    return null;
  }
  return (
    <DetailField label={m.details.notes.count(shown.length)}>
      <ol aria-label={m.details.notes.ofTask(task.id)} className="flex flex-col gap-3">
        {shown.map((note, index) => (
          <li key={index} className="flex flex-col gap-0.5">
            <div className="flex items-center gap-1.5">
              <NoteKindBadge kind={note.kind} />
              <When className="text-muted-foreground" at={note.at} />
            </div>
            <Suspense fallback={<p className="whitespace-pre-line break-words-keep">{breakAtHyphens(serverText(note.body, m, locale))}</p>}>
              <Markdown source={serverText(note.body, m, locale)} className="text-foreground" />
            </Suspense>
          </li>
        ))}
      </ol>
    </DetailField>
  );
}
