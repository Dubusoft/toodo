import {
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type Ref,
  type RefObject,
} from "react";
import { MessageCircleQuestionMark, Pencil, Reply, StickyNote as StickyNoteIcon, Trash2, X } from "lucide-react";
import { Badge, type BadgeVariant } from "@astryxdesign/core/Badge";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { Spinner } from "@astryxdesign/core/Spinner";
import { TextArea } from "@astryxdesign/core/TextArea";
import { breakAtHyphens } from "@/components/break-at-hyphens";
import { Button, IconButton } from "@/components/button";
import { DiscardConfirm, useDiscardGuard } from "@/components/discard-guard";
import { Markdown, toneBadges } from "@/components/task-common";
import { escapeCloses } from "@/components/workspace-list";
import type { ChatThread, StickyNote, StickyNoteId, TaskId, Workspace, WorkspaceId } from "@/lib/bindings";
import { useCloseOnBack } from "@/lib/close-on-back";
import { errorMessage } from "@/lib/error-messages";
import { useI18n, useMessages } from "@/lib/i18n";
import { useNarrow } from "@/lib/narrow";
import {
  isPostingStickyNote,
  useAnswerStickyNote,
  useChatThreads,
  useClosedStickyNotes,
  useCreateStickyNote,
  useHoldStickyNote,
  useRemoveStickyNote,
  useStickyNotes,
  useUpdateStickyNote,
  useWorkspaces,
} from "@/lib/queries";
import { randomId } from "@/lib/random-id";
import { toneText } from "@/lib/status-styles";
import { formatWhen } from "@/lib/timeline";
import { cn } from "@/lib/utils";

/** The most characters the server keeps in a note, after trimming. */
const bodyLimit = 4000;

// These system reasons mirror the server's REMOVED_BY_OWNER and replacedBy strings.
function closeNoteText(closeNote: string, t: ReturnType<typeof useMessages>["sticky"]): string {
  if (closeNote === "removed by owner") return t.removedByOwner;
  const replaced = /^replaced by sticky note #(\d+)$/.exec(closeNote);
  return replaced ? t.replacedBy(Number(replaced[1])) : closeNote;
}

/** How often an open edit holds its posted note again, within the server's two-minute hold. */
const editHoldRefreshMs = 60_000;

/**
 * The sticky notes button, beside the chat's and placed by the app the same way: from `md` up a row of the sidebar
 * with the board's name, and on a phone (`placement="header"`) an icon in the header. It counts the open notes, in
 * red while a note waits undelivered for over 10 minutes. While the board is open the count gives way, the row shows
 * as pressed, and the button closes the board.
 */
export function StickyNotesButton({
  open,
  onOpenChange,
  placement,
  ref,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  placement: "sidebar" | "header";
  ref?: Ref<HTMLButtonElement>;
}) {
  const t = useMessages().sticky;
  const openNotes = useStickyNotes().data ?? [];
  const overdue = openNotes.filter((note) => note.overdue).length;
  const label = open
    ? t.close
    : [
        t.open,
        ...(openNotes.length > 0 ? [t.openCount(openNotes.length)] : []),
        ...(overdue > 0 ? [t.overdueCount(overdue)] : []),
      ].join(", ");
  const header = placement === "header";
  const count = !open && openNotes.length > 0 && (
    <span
      aria-hidden
      className={cn(
        "flex h-5 min-w-5 items-center justify-center rounded-full text-xs font-semibold tabular-nums",
        overdue > 0 ? "bg-destructive text-white dark:bg-red-700" : "bg-primary text-primary-foreground",
        // On a phone it sits on the icon's corner, ringed in the header's background.
        header ? "absolute -right-2 -top-2 border-2 border-background px-1" : "px-1.5",
      )}
    >
      {openNotes.length > 99 ? "99+" : openNotes.length}
    </span>
  );
  const toggle = () => onOpenChange(!open);

  if (header) {
    return (
      <IconButton
        ref={ref}
        variant="ghost"
        size="sm"
        className="min-h-11 min-w-11"
        label={label}
        icon={
          <span className="relative">
            <StickyNoteIcon />
            {count}
          </span>
        }
        aria-expanded={open}
        onClick={toggle}
      />
    );
  }
  return (
    <Button
      ref={ref}
      variant={open ? "secondary" : "ghost"}
      className="justify-start"
      label={label}
      icon={<StickyNoteIcon />}
      aria-expanded={open}
      // At the row's end, where the sidebar's other counts sit (`src/index.css`).
      endContent={count ? <span data-counts="">{count}</span> : undefined}
      onClick={toggle}
    >
      {t.title}
    </Button>
  );
}

/**
 * The sticky notes board its button (`StickyNotesButton`) opens: post a note for the lead, see where each open one
 * stands, answer what the lead asks about one, and change or remove one until the lead closes it. The app keeps
 * `open`, so the board and the chat never show at once. On a phone the board fills the screen.
 */
export function StickyNotes({
  open,
  onOpenChange,
  returnFocus = () => null,
  onShowThread,
  onShowTask,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the focus goes once the board closed itself: its button. */
  returnFocus?: () => HTMLElement | null;
  onShowThread: (thread: ChatThread) => void;
  onShowTask: (id: TaskId) => void;
}) {
  // Closing itself (its close button, Escape, or back on a phone), the board gives the focus back to its button; one
  // the app closes for another reason, such as the chat opening, leaves it.
  const refocus = useRef(false);
  const close = () => {
    refocus.current = true;
    onOpenChange(false);
  };
  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    returnFocus()?.focus();
  }, [open]);

  return open ? <Board onClose={close} onShowThread={onShowThread} onShowTask={onShowTask} /> : null;
}

/** The board: a form that posts a note, the open notes, and below them the past ones, loaded as they scroll near. */
function Board({
  onClose,
  onShowThread,
  onShowTask,
}: {
  onClose: () => void;
  onShowThread: (thread: ChatThread) => void;
  onShowTask: (id: TaskId) => void;
}) {
  const narrow = useNarrow();
  // On a phone, where the board fills the screen, back closes it as it does the chat.
  useCloseOnBack(narrow, onClose);
  const m = useMessages();
  const t = m.sticky;
  const notes = useStickyNotes();
  const workspaces = (useWorkspaces().data ?? []).filter((workspace) => workspace.archivedAt === null);
  const threads = useChatThreads({});
  const scroller = useRef<HTMLDivElement>(null);
  const title = useId();
  const openNotes = notes.data ?? [];

  return (
    <section
      role="dialog"
      aria-labelledby={title}
      data-sticky-notes=""
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          onClose();
        }
      }}
      className={cn(
        "fixed z-50 flex flex-col overflow-hidden bg-background shadow-xl print:hidden break-words-keep",
        "inset-0 md:inset-auto md:bottom-4 md:right-4 md:z-40 md:h-[min(40rem,calc(100dvh-2rem))] md:w-[26rem] md:max-w-[calc(100vw-2rem)] md:rounded-xl md:border",
        // Filling a phone's screen, it keeps clear of the status bar, the notch and the home indicator.
        "max-md:pt-[env(safe-area-inset-top)] max-md:pr-[env(safe-area-inset-right)] max-md:pb-[env(safe-area-inset-bottom)] max-md:pl-[env(safe-area-inset-left)]",
      )}
    >
      <header className="flex h-11 shrink-0 items-center gap-1 border-b pl-3 pr-2">
        <h2 id={title} className="text-sm font-semibold">
          {t.title}
        </h2>
        <IconButton
          variant="ghost"
          size="sm"
          className="ml-auto max-md:min-h-11 max-md:min-w-11 max-md:[--focus-outline-offset:-3px]"
          label={t.close}
          icon={<X />}
          onClick={onClose}
        />
      </header>
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-3">
        <p className="text-xs text-muted-foreground">{t.intro}</p>
        <NoteForm label={t.post} workspaces={workspaces} />
        {notes.isError && (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <p className="text-xs text-destructive">{t.loadFailed(errorMessage(notes.error, m))}</p>
            <Button size="sm" variant="secondary" label={m.app.retryNow} onClick={() => void notes.refetch()} />
          </div>
        )}
        {notes.isPending && <p className="text-xs text-muted-foreground">{t.loading}</p>}
        {notes.isSuccess && openNotes.length === 0 && <p className="text-xs text-muted-foreground">{t.empty}</p>}
        {openNotes.length > 0 && (
          <ul aria-label={t.notes} className="flex flex-col gap-2">
            {openNotes.map((note) => (
              <OpenNote
                key={note.id}
                note={note}
                workspaces={workspaces}
                thread={threads.data?.find((thread) => thread.id === note.threadId)}
                onShowThread={onShowThread}
                onShowTask={onShowTask}
              />
            ))}
          </ul>
        )}
        <PastNotes workspaces={workspaces} scroller={scroller} onShowTask={onShowTask} />
      </div>
    </section>
  );
}

/** Tinted palette variants through `toneBadges`, like every other status chip. */
const statusVariant: Record<StickyNote["status"], BadgeVariant> = {
  posted: toneBadges.neutral,
  taken: toneBadges.info,
  asking: toneBadges.attention,
  registered: toneBadges.success,
  dismissed: toneBadges.neutral,
};

/** A note's status badge, workspace, and when it was posted, above its Markdown, whose task numbers link to their tasks. */
function NoteBody({
  note,
  workspaces,
  onShowTask,
}: {
  note: StickyNote;
  workspaces: Workspace[];
  onShowTask: (id: TaskId) => void;
}) {
  const m = useMessages();
  const { locale } = useI18n();
  const t = m.sticky;
  const workspace = workspaces.find((candidate) => candidate.id === note.workspaceId);
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {isPostingStickyNote(note) ? (
          <Badge variant={toneBadges.neutral} label={t.posting} />
        ) : (
          <Badge
            variant={note.overdue ? toneBadges.danger : statusVariant[note.status]}
            label={note.overdue ? t.status.overdue : t.status[note.status]}
          />
        )}
        {workspace && <Badge variant="purple" label={workspace.name} />}
        {!note.autopilot && <Badge variant={toneBadges.neutral} label={t.autopilotOff} />}
        <time dateTime={new Date(note.createdAt * 1000).toISOString()}>
          {formatWhen(note.createdAt, Date.now() / 1000, locale, m)}
        </time>
      </div>
      <NoteMarkdown source={note.body} onShowTask={onShowTask} />
    </>
  );
}

/** Markdown on a note, whose task numbers link to their tasks; it shows as written while the renderer loads. */
function NoteMarkdown({ source, onShowTask }: { source: string; onShowTask: (id: TaskId) => void }) {
  return (
    <Suspense fallback={<p className="whitespace-pre-wrap break-words-keep text-sm">{breakAtHyphens(source)}</p>}>
      <Markdown source={source} className="text-foreground" onShowTask={onShowTask} />
    </Suspense>
  );
}

/**
 * What the lead asked about `note` and, once given, the owner's answer, set apart on the note as
 * an exchange. While the lead asks, a form for the answer follows the question instead.
 */
function NoteQuestion({
  note,
  question,
  name,
  onShowTask,
}: {
  note: StickyNote;
  question: string;
  name: string;
  onShowTask: (id: TaskId) => void;
}) {
  const m = useMessages();
  const { locale } = useI18n();
  const t = m.sticky;
  const asking = note.status === "asking";
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-background p-2">
      <dl className="flex flex-col gap-1">
        <dt className={cn("flex items-center gap-1 text-xs font-medium", asking ? toneText.attention : "text-muted-foreground")}>
          <MessageCircleQuestionMark aria-hidden className="size-3.5 shrink-0" />
          {t.question}
        </dt>
        <dd>
          <NoteMarkdown source={question} onShowTask={onShowTask} />
        </dd>
        {note.answer !== null && (
          <>
            <dt className="mt-1 flex items-center gap-1 border-t pt-2 text-xs font-medium text-muted-foreground">
              <Reply aria-hidden className="size-3.5 shrink-0" />
              {t.answer}
              {note.answeredAt !== null && (
                <time className="ml-auto font-normal" dateTime={new Date(note.answeredAt * 1000).toISOString()}>
                  {formatWhen(note.answeredAt, Date.now() / 1000, locale, m)}
                </time>
              )}
            </dt>
            <dd>
              <NoteMarkdown source={note.answer} onShowTask={onShowTask} />
            </dd>
          </>
        )}
      </dl>
      {asking && <AnswerForm id={note.id} name={name} />}
    </div>
  );
}

/**
 * The owner's answer to what the lead asks about note `id`, sent with the button or with Ctrl+Enter
 * or Cmd+Enter. Answering hands the note back to the lead at once, and the note then shows the
 * answer below the question.
 */
function AnswerForm({ id, name }: { id: StickyNoteId; name: string }) {
  const m = useMessages();
  const t = m.sticky;
  const answerNote = useAnswerStickyNote();
  const [answer, setAnswer] = useState("");
  const hint = useId();
  const pending = answerNote.isPending;
  const empty = answer.trim() === "";

  function send() {
    if (pending || empty) return;
    answerNote.mutate({ id, answer: answer.trim() });
  }

  return (
    <form
      aria-label={t.answerForm(name)}
      className="flex flex-col gap-1.5 max-md:gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        send();
      }}
    >
      <TextArea
        size="sm"
        label={t.answer}
        isLabelHidden
        placeholder={t.answerPlaceholder}
        aria-describedby={hint}
        rows={2}
        value={answer}
        htmlMaxLength={bodyLimit}
        onChange={setAnswer}
      />
      <div className="flex items-center gap-2">
        <span id={hint} className="min-w-0 flex-1 text-xs text-muted-foreground max-md:hidden">
          {t.answerHint}
        </span>
        <Button
          type="submit"
          size="sm"
          variant="primary"
          className="ml-auto shrink-0 max-md:min-h-11"
          label={t.sendAnswer}
          isDisabled={pending || empty}
        >
          {pending ? t.answering : t.sendAnswer}
        </Button>
      </div>
      {answerNote.isError && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(answerNote.error, m)}
        </p>
      )}
    </form>
  );
}

/**
 * An open note, with buttons that edit it and remove it once confirmed. A posted note is edited
 * in place; one the lead has already is replaced by a new note with the edit, and the form and
 * the confirmation say so. Below it shows what the lead asks about it, with a form for the answer
 * while the lead asks; a note asked about in a chat thread before questions moved to the board has
 * a button that opens the thread instead. A note still being posted shows as such, with neither
 * button.
 */
function OpenNote({
  note,
  workspaces,
  thread,
  onShowThread,
  onShowTask,
}: {
  note: StickyNote;
  workspaces: Workspace[];
  thread: ChatThread | undefined;
  onShowThread: (thread: ChatThread) => void;
  onShowTask: (id: TaskId) => void;
}) {
  const m = useMessages();
  const t = m.sticky;
  const removeNote = useRemoveStickyNote();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [refocus, setRefocus] = useState<"edit" | "remove" | null>(null);
  const posting = isPostingStickyNote(note);
  const name = posting ? t.postingItem : t.item(note.id);
  const delivered = note.status !== "posted";

  function stopEditing() {
    setEditing(false);
    setRefocus("edit");
  }

  function stopConfirming() {
    setConfirming(false);
    setRefocus("remove");
  }

  if (editing) {
    return (
      <li aria-label={name} className="rounded-xl border bg-card p-2.5">
        <NoteForm label={t.edit(name)} workspaces={workspaces} note={note} onClose={stopEditing} />
      </li>
    );
  }

  return (
    <li aria-label={name} className="flex flex-col gap-1.5 rounded-xl border bg-amber-50 p-2.5 dark:bg-amber-950/30">
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <NoteBody note={note} workspaces={workspaces} onShowTask={onShowTask} />
        </div>
        {!confirming && !posting && (
          <div className="flex shrink-0 items-center gap-0.5 max-md:gap-2">
            <IconButton
              size="sm"
              variant="ghost"
              label={t.edit(name)}
              tooltip={m.common.edit}
              icon={<Pencil />}
              autoFocus={refocus === "edit"}
              onClick={() => setEditing(true)}
            />
            <IconButton
              size="sm"
              variant="ghost"
              label={t.remove(name)}
              tooltip={m.common.delete}
              icon={<Trash2 />}
              autoFocus={refocus === "remove"}
              onClick={() => {
                removeNote.reset();
                setConfirming(true);
              }}
            />
          </div>
        )}
      </div>
      {note.question !== null && <NoteQuestion note={note} question={note.question} name={name} onShowTask={onShowTask} />}
      {note.status === "asking" && note.question === null && thread !== undefined && (
        <Button size="sm" variant="secondary" className="self-start" label={t.viewQuestion} onClick={() => onShowThread(thread)} />
      )}
      {confirming && (
        <div
          role="group"
          aria-label={t.removeLabel(name)}
          className="flex flex-wrap items-center gap-1 text-xs max-md:gap-2"
          onKeyDown={escapeCloses(stopConfirming, removeNote.isPending)}
        >
          <span className="mr-1">{delivered ? t.removeDeliveredQuestion : t.removeQuestion}</span>
          <Button
            changesData
            size="sm"
            variant="destructive"
            className="max-md:min-h-11"
            label={m.common.delete}
            icon={<Trash2 />}
            isDisabled={removeNote.isPending}
            onClick={() => removeNote.mutate(note.id)}
          >
            {removeNote.isPending ? t.removing : m.common.delete}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            label={m.app.back}
            autoFocus
            onClick={stopConfirming}
          />
        </div>
      )}
      {removeNote.isError && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(removeNote.error, m)}
        </p>
      )}
    </li>
  );
}

/**
 * The workspace, Markdown, and autopilot choice of a new note, or of `note` while it is edited:
 * the lead creates the note's tasks with autopilot on when it is checked, as it is by default. Ctrl+Enter or
 * Cmd+Enter submits. A new note shows on the board and the form clears at once, so the next note
 * can be written while it is posted; a refused post puts its text back, under the same client id,
 * when nothing new was typed meanwhile, so a retry stores it once. Closing an edit with typed changes asks first, and so does Escape. While a posted note is
 * edited the server holds it from the lead, who takes the saved text once the edit closes.
 */
function NoteForm({
  label,
  workspaces,
  note,
  onClose,
}: {
  label: string;
  workspaces: Workspace[];
  note?: StickyNote;
  onClose?: () => void;
}) {
  const m = useMessages();
  const t = m.sticky;
  const createNote = useCreateStickyNote();
  const updateNote = useUpdateStickyNote();
  const holdNote = useHoldStickyNote();
  const { mutate: hold } = holdNote;
  const heldId = note?.status === "posted" ? note.id : null;
  const initialWorkspace = note?.workspaceId ?? null;
  const initialBody = note?.body ?? "";
  const [workspaceId, setWorkspaceId] = useState<WorkspaceId | null>(initialWorkspace);
  const [body, setBody] = useState(initialBody);
  // The body as typed, read where the rendered one may be stale: by a second press in the same
  // tick, and by a refused post deciding whether to put its text back.
  const typed = useRef(initialBody);
  const [postError, setPostError] = useState<Error | null>(null);
  const initialAutopilot = note?.autopilot ?? true;
  const [autopilot, setAutopilot] = useState(initialAutopilot);
  const [clientId, setClientId] = useState(randomId);
  const hint = useId();
  const changed = workspaceId !== initialWorkspace || body !== initialBody || autopilot !== initialAutopilot;
  const pending = updateNote.isPending;
  const guard = useDiscardGuard(changed, onClose ?? (() => {}), pending);
  const asking = note !== undefined && guard.asking;
  const empty = body.trim() === "";
  const error = updateNote.error ?? holdNote.error;

  useEffect(() => {
    if (heldId === null) return;
    hold({ id: heldId, held: true });
    const refresh = setInterval(() => hold({ id: heldId, held: true }), editHoldRefreshMs);
    return () => {
      clearInterval(refresh);
      hold({ id: heldId, held: false });
    };
  }, [heldId, hold]);

  function edit(value: string) {
    typed.current = value;
    setBody(value);
  }

  function save() {
    if (note) {
      if (pending || empty) return;
      updateNote.mutate({ id: note.id, edit: { workspaceId, body: body.trim(), autopilot } }, { onSuccess: onClose });
      return;
    }
    const posted = { workspaceId, body: typed.current, clientId, autopilot };
    if (posted.body.trim() === "") return;
    edit("");
    setClientId(randomId());
    setPostError(null);
    // Per post, not `mutate`'s callbacks, which only the latest of overlapping posts gets.
    createNote.mutateAsync({ ...posted, body: posted.body.trim() }).catch((failure: Error) => {
      setPostError(failure);
      if (typed.current !== "") return;
      edit(posted.body);
      setClientId(posted.clientId);
      setWorkspaceId(posted.workspaceId);
      setAutopilot(posted.autopilot);
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save();
  }

  function onKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      save();
      return;
    }
    if (note) guard.onKeyDown(event);
  }

  return (
    <form aria-label={label} className="flex flex-col gap-1.5 max-md:gap-3" onSubmit={submit} onKeyDown={onKeyDown}>
      <TextArea
        size="sm"
        label={t.note}
        isLabelHidden
        placeholder={t.placeholder}
        aria-describedby={hint}
        rows={3}
        value={body}
        htmlMaxLength={bodyLimit}
        hasAutoFocus
        onChange={edit}
      />
      {note && note.status !== "posted" && <p className="text-xs text-muted-foreground">{t.editDelivered}</p>}
      {/*
        One line at every width: the workspace takes the room the checkbox and the buttons leave and cuts a long name
        short. On a phone the selector and the buttons are 44px tall, and the form's wider gap leaves the checkbox's
        touch band room to grow to 44px as well, since it stops halfway to the note above.
      */}
      <div className="flex items-center gap-2">
        <Selector
          size="sm"
          label={t.workspace}
          isLabelHidden
          containerClassName="min-w-0 flex-1"
          controlClassName="max-md:min-h-11"
          options={[
            { value: "", label: t.noWorkspace },
            ...workspaces.map((workspace) => ({ value: String(workspace.id), label: workspace.name })),
          ]}
          value={workspaceId === null ? "" : String(workspaceId)}
          onChange={(value) => setWorkspaceId(value === null || value === "" ? null : Number(value))}
        />
        <CheckboxInput
          size="sm"
          className="shrink-0"
          label={t.autopilot}
          aria-label={t.autopilotField}
          value={autopilot}
          onChange={setAutopilot}
        />
        {!asking && (
          <Button
            type="submit"
            size="sm"
            className="shrink-0 max-md:min-h-11"
            variant={note ? "secondary" : "primary"}
            label={note ? m.common.save : t.post}
            isDisabled={pending || empty}
          />
        )}
        {note && !asking && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="shrink-0 max-md:min-h-11"
            label={m.app.discard}
            onClick={guard.request}
          />
        )}
      </div>
      {asking ? (
        <DiscardConfirm
          label={t.discardEditLabel}
          question={t.discardEditQuestion}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <span id={hint} className="self-end text-xs text-muted-foreground max-md:hidden">
          {t.postHint}
        </span>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(error, m)}
        </p>
      )}
      {postError && (
        <p role="alert" className="text-xs text-destructive">
          {t.postFailed(errorMessage(postError, m))}
        </p>
      )}
    </form>
  );
}

/** How far below the board's visible end the next page of past notes starts loading. */
const pastPrefetchMargin = "0px 0px 400px 0px";

/**
 * The registered and dismissed notes, the latest first, with the tasks each became, set apart
 * below the open ones. The next page loads once the end of the list comes within
 * `pastPrefetchMargin` of the board's visible end (`scroller`), before the owner reaches it.
 */
function PastNotes({
  workspaces,
  scroller,
  onShowTask,
}: {
  workspaces: Workspace[];
  scroller: RefObject<HTMLDivElement | null>;
  onShowTask: (id: TaskId) => void;
}) {
  const m = useMessages();
  const t = m.sticky;
  const closed = useClosedStickyNotes(true);
  const notes = closed.data?.pages.flat() ?? [];
  const pages = closed.data?.pages.length ?? 0;
  const end = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = closed;
  const watching = hasNextPage && !isFetchingNextPage && !isFetchNextPageError;

  // Watched again after each page, so an end still within reach loads the next one too.
  useEffect(() => {
    const element = end.current;
    if (!watching || element === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage();
      },
      { root: scroller.current, rootMargin: pastPrefetchMargin },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [watching, pages, fetchNextPage, scroller]);

  return (
    <section aria-label={t.past} className="mt-2 flex flex-col gap-2 border-t pt-4">
      <h3 className="text-xs font-medium text-muted-foreground">{t.past}</h3>
      {closed.isError && (
        <p role="alert" className="text-xs text-destructive">
          {t.loadFailed(errorMessage(closed.error, m))}
        </p>
      )}
      {closed.isPending && <p className="text-xs text-muted-foreground">{t.loading}</p>}
      {closed.isSuccess && notes.length === 0 && <p className="text-xs text-muted-foreground">{t.pastEmpty}</p>}
      {notes.length > 0 && (
        <ul aria-label={t.past} className="flex flex-col divide-y rounded-xl border bg-card">
          {notes.map((note) => (
            <li key={note.id} aria-label={t.item(note.id)} className="flex flex-col gap-1.5 px-2.5 py-2">
              <NoteBody note={note} workspaces={workspaces} onShowTask={onShowTask} />
              {note.question !== null && (
                <NoteQuestion note={note} question={note.question} name={t.item(note.id)} onShowTask={onShowTask} />
              )}
              {note.closeNote && <p className="text-xs text-muted-foreground">{closeNoteText(note.closeNote, t)}</p>}
              {note.taskIds.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {note.taskIds.map((id) => (
                    <Button key={id} size="sm" variant="ghost" label={t.task(id)} onClick={() => onShowTask(id)} />
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {watching && <div ref={end} aria-hidden className="h-px" />}
      {isFetchingNextPage && (
        <p role="status" className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner size="sm" aria-hidden className="shrink-0" />
          {t.loadingEarlier}
        </p>
      )}
      {isFetchNextPageError && (
        <div role="alert" className="flex flex-wrap items-center justify-center gap-2 text-xs text-destructive">
          <p className="text-xs text-destructive">{t.loadFailed(errorMessage(closed.error, m))}</p>
          <Button size="sm" variant="secondary" label={m.app.retryNow} onClick={() => void fetchNextPage()} />
        </div>
      )}
    </section>
  );
}
