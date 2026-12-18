import { Suspense, useId, useState, type FormEvent } from "react";
import { ChevronDown, Pencil, Plus, Trash2 } from "lucide-react";
import { Badge, type BadgeVariant } from "@astryxdesign/core/Badge";
import { Selector } from "@astryxdesign/core/Selector";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Button, IconButton } from "@/components/button";
import { escapeCloses } from "@/components/workspace-list";
import { DiscardConfirm, useDiscardGuard } from "@/components/discard-guard";
import { Markdown, toneBadges } from "@/components/task-common";
import type { Guideline, GuidelineEffect, GuidelineKind, Workspace, WorkspaceId } from "@/lib/bindings";
import { errorMessage } from "@/lib/error-messages";
import { useMessages } from "@/lib/i18n";
import { useAddGuideline, useDeleteGuideline, useGuidelines, useUpdateGuideline } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { breakAtHyphens } from "@/components/break-at-hyphens";

/** The most characters the server keeps in a guideline body, after trimming. */
const bodyLimit = 4000;

const kinds = ["rule", "memory"] as const;

/** The badge colour of each effect agents rate a memory with. */
const effectVariants: Record<Exclude<GuidelineEffect, "unrated">, BadgeVariant> = {
  helped: toneBadges.success,
  no_effect: toneBadges.neutral,
  harmful: toneBadges.danger,
};

/** Whose guidelines an editor changes: the global ones, which every workspace follows, or a workspace's own. */
export type GuidelineScope = "global" | Workspace;

/**
 * Guidelines agents read before working on a task: rules the owner sets for them, then memory,
 * the lessons and facts worth keeping.
 *
 * For a workspace, its own guidelines, each kind after the global ones its tasks follow too,
 * which only Settings changes and so are read-only here. Folded to their counts while there are
 * any, so the tasks stay in view, and unfolded while there are none, to say what they are for.
 * Folding only hides them: open forms keep their text.
 *
 * For "global", the global guidelines, as the AI guidelines section of Settings that changes them.
 */
export function Guidelines({ scope }: { scope: GuidelineScope }) {
  const m = useMessages();
  const copy = m.app.guidelines;
  const global = scope === "global";
  const workspaceId = global ? null : scope.id;
  const guidelines = useGuidelines(workspaceId);
  const addGuideline = useAddGuideline();
  // Null until the user folds or unfolds the guidelines.
  const [shown, setShown] = useState<boolean | null>(null);
  const [adding, setAdding] = useState(false);
  // The Add button takes the focus back once the form it opened closes.
  const [refocusAdd, setRefocusAdd] = useState(false);
  const panel = useId();
  const entries = guidelines.data ?? [];
  const rules = entries.filter((entry) => entry.kind === "rule");
  const memory = entries.filter((entry) => entry.kind === "memory");
  // Settings always show the global guidelines.
  const expanded = global || (shown ?? guidelines.data?.length === 0);
  const summary = [
    rules.length > 0 && copy.count.rule(rules.length),
    memory.length > 0 && copy.count.memory(memory.length),
  ]
    .filter(Boolean)
    .join(", ");

  function openAdd() {
    addGuideline.reset();
    setShown(true);
    setAdding(true);
  }

  function closeAdd() {
    setAdding(false);
    setRefocusAdd(true);
  }

  const add = !adding && (
    <Button
      size="sm"
      className="max-md:min-h-11"
      variant="secondary"
      label={copy.add}
      tooltip={copy.addTooltip}
      icon={<Plus />}
      autoFocus={refocusAdd}
      onClick={openAdd}
    >
      {m.app.add}
    </Button>
  );

  return (
    <section
      aria-label={global ? m.settings.sections.guidelines : copy.title}
      className={cn("flex flex-col break-words-keep", global ? "gap-3" : "gap-2")}
    >
      {global ? (
        <div className="flex flex-wrap items-start gap-2">
          <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">{m.settings.guidelinesPanel.intro}</p>
          {add}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 text-sm font-medium text-muted-foreground">
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={panel}
              className="flex items-center gap-1.5 rounded-sm text-left outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring max-md:min-h-11"
              onClick={() => setShown(!expanded)}
            >
              <ChevronDown aria-hidden className={cn("size-4 shrink-0 transition-transform", !expanded && "-rotate-90")} />
              {copy.title}{" "}{summary && <span className="font-normal tabular-nums">{summary}</span>}
            </button>
          </h3>
          {add}
        </div>
      )}
      {guidelines.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
          <p className="text-xs text-destructive">{breakAtHyphens(copy.loadFailed(errorMessage(guidelines.error, m)))}</p>
          <Button size="sm" className="max-md:min-h-11" variant="secondary" label={m.app.retryNow} onClick={() => void guidelines.refetch()} />
        </div>
      )}
      <div id={panel} hidden={!expanded} className="flex flex-col gap-2">
        {guidelines.isPending && <p className="text-xs text-muted-foreground break-words-keep">{copy.loading}</p>}
        {guidelines.data?.length === 0 && (
          <p className="text-xs text-muted-foreground break-words-keep">
            {global ? copy.emptyGlobal : copy.empty}
          </p>
        )}
        <GuidelineGroup kind="rule" entries={rules} workspaceId={workspaceId} />
        <GuidelineGroup kind="memory" entries={memory} workspaceId={workspaceId} />
        {entries.some((entry) => entry.workspaceId !== workspaceId) && (
          <p className="text-xs text-muted-foreground">{copy.globalNote}</p>
        )}
        {adding && (
          <GuidelineForm
            label={copy.add}
            global={global}
            className="rounded-xl border bg-card p-2.5"
            pending={addGuideline.isPending}
            error={addGuideline.error}
            onSave={(kind, body) => addGuideline.mutate({ workspaceId, kind, body }, { onSuccess: closeAdd })}
            onClose={closeAdd}
          />
        )}
      </div>
    </section>
  );
}

/**
 * The guidelines of one kind in the scope of `workspaceId`, in the order they were added, those it
 * inherits first: in a workspace, the global ones, which only Settings changes. Nothing while
 * there are none.
 */
function GuidelineGroup({
  kind,
  entries,
  workspaceId,
}: {
  kind: GuidelineKind;
  entries: Guideline[];
  workspaceId: WorkspaceId | null;
}) {
  const name = useMessages().app.guidelines.groups[kind];
  if (entries.length === 0) return null;
  const inherited = entries.filter((entry) => entry.workspaceId !== workspaceId);
  const own = entries.filter((entry) => entry.workspaceId === workspaceId);
  return (
    <div className="flex flex-col gap-1">
      <h4 className="text-xs font-medium text-muted-foreground">{name}</h4>
      <ul aria-label={name} className="flex flex-col divide-y rounded-xl border bg-card">
        {inherited.map((entry, index) => (
          <InheritedGuideline key={entry.id} guideline={entry} position={index + 1} />
        ))}
        {own.map((entry, index) => (
          <GuidelineItem key={entry.id} guideline={entry} position={index + 1} />
        ))}
      </ul>
    </div>
  );
}

/** The Markdown of a guideline, as plain text until the Markdown renderer has loaded. */
function GuidelineBody({ body }: { body: string }) {
  return (
    <Suspense fallback={<p className="min-w-0 flex-1 whitespace-pre-wrap break-words-keep text-sm">{breakAtHyphens(body)}</p>}>
      <Markdown source={body} className="flex-1 text-foreground" />
    </Suspense>
  );
}

/**
 * How agents rated a memory, once they have: a badge naming the effect, and for one that did not
 * help, that agents no longer get it with their tasks. Nothing while it is unrated, as a rule
 * always is, nor from a server older than effects, which sends none.
 */
function GuidelineEffectNote({ effect }: { effect?: GuidelineEffect }) {
  const copy = useMessages().app.guidelines;
  if (effect === undefined || effect === "unrated") return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <Badge className="shrink-0" variant={effectVariants[effect]} label={copy.effects[effect]} />
      {effect !== "helped" && <span className="text-xs text-muted-foreground">{copy.pruned}</span>}
    </div>
  );
}

/** A global guideline among a workspace's, marked as such and read-only: only Settings changes it. */
function InheritedGuideline({ guideline, position }: { guideline: Guideline; position: number }) {
  const copy = useMessages().app.guidelines;
  return (
    <li
      aria-label={copy.globalItem(copy.inlineKinds[guideline.kind], position)}
      className="flex flex-col gap-1.5 px-2.5 py-1.5"
    >
      <div className="flex items-start gap-2">
        <Badge className="shrink-0" label={copy.global} />
        <GuidelineBody body={guideline.body} />
      </div>
      <GuidelineEffectNote effect={guideline.effect} />
    </li>
  );
}

/**
 * A guideline as Markdown, with how agents rated it once they have, and buttons that edit it in
 * place and delete it once confirmed.
 * The button that opened a form or question takes the focus back when it closes.
 */
function GuidelineItem({ guideline, position }: { guideline: Guideline; position: number }) {
  const m = useMessages();
  const copy = m.app.guidelines;
  const updateGuideline = useUpdateGuideline();
  const deleteGuideline = useDeleteGuideline();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [refocus, setRefocus] = useState<"edit" | "delete" | null>(null);
  // "rule 2" in the names of its buttons, "Rule 2" as its own.
  const name = copy.item(copy.inlineKinds[guideline.kind], position);
  const label = copy.item(copy.kinds[guideline.kind], position);

  function stopEditing() {
    setEditing(false);
    setRefocus("edit");
  }

  function stopConfirming() {
    setConfirming(false);
    deleteGuideline.reset();
    setRefocus("delete");
  }

  if (editing) {
    return (
      <li aria-label={label} className="px-2.5 py-2">
        <GuidelineForm
          label={copy.edit(name)}
          global={guideline.workspaceId === null}
          guideline={guideline}
          pending={updateGuideline.isPending}
          error={updateGuideline.error}
          onSave={(kind, body) =>
            updateGuideline.mutate({ id: guideline.id, kind, body }, { onSuccess: stopEditing })
          }
          onClose={stopEditing}
        />
      </li>
    );
  }

  return (
    <li aria-label={label} className="group/guideline flex flex-col gap-1.5 px-2.5 py-1.5">
      <div className="flex items-start gap-2">
        <GuidelineBody body={guideline.body} />
        {!confirming && (
          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within/guideline:opacity-100 group-hover/guideline:opacity-100 max-md:gap-2 [@media(hover:none)]:opacity-100">
            <IconButton
              size="sm"
              variant="ghost"
              label={copy.edit(name)}
              tooltip={m.common.edit}
              icon={<Pencil />}
              autoFocus={refocus === "edit"}
              onClick={() => {
                updateGuideline.reset();
                setEditing(true);
              }}
            />
            <IconButton
              size="sm"
              variant="ghost"
              label={copy.delete(name)}
              tooltip={m.common.delete}
              icon={<Trash2 />}
              autoFocus={refocus === "delete"}
              onClick={() => {
                deleteGuideline.reset();
                setConfirming(true);
              }}
            />
          </div>
        )}
      </div>
      <GuidelineEffectNote effect={guideline.effect} />
      {confirming && (
        <div
          role="group"
          aria-label={copy.deleteLabel(name)}
          className="flex flex-wrap items-center gap-1 text-xs max-md:gap-2"
          onKeyDown={escapeCloses(stopConfirming, deleteGuideline.isPending)}
        >
          <span className="mr-1">{copy.deleteQuestion(copy.inlineKinds[guideline.kind])}</span>
          <span className="flex gap-1 max-md:gap-2">
            <Button
              changesData
              size="sm"
              className="max-md:min-h-11"
              variant="destructive"
              label={copy.confirmDelete(name)}
              icon={<Trash2 />}
              isDisabled={deleteGuideline.isPending}
              onClick={() => deleteGuideline.mutate(guideline.id)}
            >
              {deleteGuideline.isPending ? copy.deleting : m.common.delete}
            </Button>
            <Button
              size="sm"
              className="max-md:min-h-11"
              variant="ghost"
              label={m.app.back}
              autoFocus
              onClick={stopConfirming}
            />
          </span>
        </div>
      )}
      {deleteGuideline.isError && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(deleteGuideline.error, m)}
        </p>
      )}
    </li>
  );
}

/**
 * The kind and Markdown body of a new guideline, or of `guideline` while it is edited, `global`
 * or of a workspace. The body is saved trimmed; closing the form with typed changes asks first,
 * and so does Escape.
 */
function GuidelineForm({
  label,
  global,
  guideline,
  className,
  pending,
  error,
  onSave,
  onClose,
}: {
  label: string;
  global: boolean;
  guideline?: Guideline;
  className?: string;
  pending: boolean;
  error: Error | null;
  onSave: (kind: GuidelineKind, body: string) => void;
  onClose: () => void;
}) {
  const m = useMessages();
  const copy = m.app.guidelines;
  const initialKind = guideline?.kind ?? "rule";
  const initialBody = guideline?.body ?? "";
  const [kind, setKind] = useState<GuidelineKind>(initialKind);
  const [body, setBody] = useState(initialBody);
  const hint = useId();
  const guard = useDiscardGuard(kind !== initialKind || body !== initialBody, onClose, pending);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSave(kind, body.trim());
  }

  return (
    <form
      aria-label={label}
      className={cn("flex flex-col gap-1.5", className)}
      onSubmit={submit}
      onKeyDown={guard.onKeyDown}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Selector
          size="sm"
          label={copy.kind}
          isLabelHidden
          aria-describedby={hint}
          options={kinds.map((value) => ({ value, label: copy.kinds[value] }))}
          value={kind}
          onChange={(value) => {
            if (value === "rule" || value === "memory") setKind(value);
          }}
        />
        <span id={hint} className="text-xs text-muted-foreground">
          {(global ? copy.globalHints : copy.hints)[kind]}
        </span>
      </div>
      <TextArea
        size="sm"
        label={copy.guideline}
        isLabelHidden
        placeholder={copy.placeholder}
        rows={4}
        value={body}
        htmlMaxLength={bodyLimit}
        hasAutoFocus
        onChange={setBody}
      />
      {guard.asking ? (
        <DiscardConfirm
          label={guideline ? copy.discardEditLabel : copy.discardNewLabel}
          question={guideline ? copy.discardEditQuestion : copy.discardNewQuestion}
          onKeep={guard.keep}
          onDiscard={guard.discard}
        />
      ) : (
        <div className="flex items-center gap-2">
          <Button
            type="submit"
            size="sm"
            className="max-md:min-h-11"
            variant="secondary"
            label={guideline ? m.common.save : m.app.add}
            isDisabled={pending || body.trim() === ""}
          />
          <Button
            type="button"
            size="sm"
            className="max-md:min-h-11"
            variant="ghost"
            label={guideline ? m.app.discard : m.common.cancel}
            onClick={guard.request}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(error, m)}
        </p>
      )}
    </form>
  );
}
